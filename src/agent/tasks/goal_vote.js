import { createVote, castVote, listVotes, closeVote } from '../mindserver_proxy.js';
import { ABSTAIN } from '../../mindcraft/votes.js';
import { runCheck, STATUS } from './goal_checks.js';
import convoManager from '../conversation.js';

// Ending a team goal: vote first, then end. A goal with a completion check
// (goal_checks.js) ends in two steps:
//   1. !proposeEndGoal: the proposer's own check must pass; it then opens an
//      "end_goal" vote on that check among every agent in game and casts its
//      yes. Each agent votes yes (only after its own check passes), no (with
//      the reason), or abstain when it cannot judge from where it is. The vote
//      passes when every voter has voted, nobody said no and at least one said
//      yes; an abstention counts neither way.
//   2. !endGoal: refused with an error until an end_goal vote on this goal's
//      check has passed; then it ends the goal and the agent moves on to
//      AFTER_GOAL_PROMPT. Each agent ends its own goal; the vote's result is
//      what lets it. (A vote passing used to end every voter's goal at once,
//      and !endGoal opened the vote; the user asked for "vote first, then
//      !endGoal is unlocked", 2026-10-30.)
// No check runs again at !endGoal: agents in different places reach different
// verdicts, and every yes was already checked.

export const END_GOAL_KIND = 'end_goal';
// A vote that someone never answers would block the goal for good.
const END_GOAL_VOTE_MS = 3 * 60000;

// The goal an agent takes on once a checked goal has ended: it keeps working
// and stays safe rather than standing idle with no goal (async runs 06 and 10:
// an agent with no goal after !endGoal stood until a mob killed it).
export const AFTER_GOAL_PROMPT = 'The team goal is done and verified. Keep working on your own: stay safe (shelter or light up at night, eat when hungry), gather useful resources, and help the others if they ask. Do not undo the finished work.';

// The newest end_goal vote on this agent's current goal, opened after the goal began.
async function endGoalVote(agent, filter = {}) {
    const check = agent.self_prompter.check;
    const res = await listVotes({ kind: END_GOAL_KIND, subject: check.spec, ...filter });
    if (res.error) return { error: res.error };
    return { vote: (res.votes || []).find(v => v.created_at >= agent.self_prompter.started_at) || null };
}

// !proposeEndGoal
export async function proposeEndGoal(agent) {
    const check = agent.self_prompter.check;
    if (!check) return 'The current goal has no completion check, so there is nothing to vote on: use !endGoal.';
    const result = await runCheck(agent.bot, check);
    agent.telemetry?.goalCheck(check.spec, result.passed, result.text, 'propose', result.status);
    if (result.status === STATUS.unknown)
        return `${result.text}\nNo vote opened: you cannot tell from where you are. Go to the site, check again, then propose.`;
    if (!result.passed)
        return `${result.text}\nNo vote opened: fix what failed, then propose again.`;
    const others = convoManager.getInGameAgents().filter(n => n !== agent.name);
    const res = await createVote({
        question: `End the goal? Check ${check.spec} passes for ${agent.name}. Run !checkGoal yourself, then vote yes, no (with the reason), or abstain if you cannot judge from where you are.`,
        kind: END_GOAL_KIND, subject: check.spec, rule: 'unanimous', deadlineMs: END_GOAL_VOTE_MS,
    });
    // someone else opened it first: this agent's check has passed, so it votes yes there
    const vote = res.vote || res.existing;
    if (!vote) return `${result.text}\nCould not open the end-goal vote: ${res.error}`;
    const cast = await castVote({ id: vote.id, choice: 'yes', reason: 'check passed' });
    if (cast.error)
        return `${result.text}\n${res.vote ? 'Opened' : 'Found'} end-goal vote ${vote.id}, but your yes was not recorded: ${cast.error}. Try !vote("${vote.id}", "yes", "check passed").`;
    const how = res.vote ? `Opened vote ${vote.id}` : `Vote ${vote.id} was already open`;
    if (cast.vote?.status === 'passed')
        return `${result.text}\n${how}, and it has passed (${cast.vote.summary}). Call !endGoal to end the goal.`;
    const wait = others.length ? ` Keep working; when it passes, call !endGoal.` : '';
    return `${result.text}\n${how} (voters: ${vote.voters.join(', ')}). Your yes is in.${wait}`;
}

// !endGoal on a checked goal: unlocked only by a passed end_goal vote.
export async function endGoalByVote(agent) {
    const check = agent.self_prompter.check;
    const { vote, error } = await endGoalVote(agent);
    if (error) return `Could not look up the end-goal vote: ${error}. The goal is NOT ended.`;
    if (!vote)
        return `The goal is NOT ended: no end-goal vote has passed for ${check.spec}. Check it with !checkGoal, then open one with !proposeEndGoal.`;
    if (vote.status === 'open')
        return `The goal is NOT ended: end-goal vote ${vote.id} is still open (${describeBallots(vote)}). Wait for it to pass, then call !endGoal again.`;
    if (vote.status !== 'passed')
        return `The goal is NOT ended: end-goal vote ${vote.id} did not pass (${vote.summary}). Sort out what the others found, then propose again with !proposeEndGoal.`;
    return finishGoal(agent, `End-goal vote ${vote.id} passed (${vote.summary}).`);
}

function describeBallots(vote) {
    return vote.voters.map(v => `${v}: ${vote.ballots[v]?.choice || 'not voted'}`).join(', ');
}

// !vote: a yes on an end_goal vote counts only after the voter's own check
// passes. A ballot already cast the same way is not cast again. Async run 12:
// MCT_A had a talk-only turn and its main turn running at once; both read the
// vote notice and voted yes, and a later reminder made it a third time.
// Votes on one id are taken one at a time per agent, so the second sees the first.
const voting = new Map(); // vote id -> promise of the cast in progress
export async function voteWithCheck(agent, id, choice, reason) {
    const before = voting.get(id) || Promise.resolve();
    let done;
    voting.set(id, new Promise(r => { done = r; }));
    await before;
    try {
        return await castChecked(agent, id, choice, reason);
    } finally {
        done();
    }
}

async function castChecked(agent, id, choice, reason) {
    choice = String(choice || '').trim().toLowerCase();
    const found = await listVotes({ id });
    if (found.error) return `Could not look up ${id}: ${found.error}`;
    const vote = found.votes?.[0];
    if (!vote) return `No vote ${id}. Use !listVotes to see the open ones.`;
    const mine = vote.ballots?.[agent.name];
    if (vote.status === 'open' && mine?.choice === choice)
        return `You already voted ${choice} on ${id}; nothing changed. Votes so far: ${describeBallots(vote)}.`;
    if (vote.kind === END_GOAL_KIND && choice === 'yes') {
        const check = agent.self_prompter.check;
        if (!check || check.spec !== vote.subject)
            return `${id} is about the check ${vote.subject}, which is not your current goal's check. Vote no with the reason, or ${ABSTAIN}.`;
        const result = await runCheck(agent.bot, check);
        agent.telemetry?.goalCheck(check.spec, result.passed, result.text, 'vote', result.status);
        if (result.status === STATUS.unknown)
            return `${result.text}\nYour yes was NOT cast: you cannot tell from where you stand. Go to the site and vote again, or ${ABSTAIN}.`;
        if (!result.passed)
            return `${result.text}\nYour yes was NOT cast: the check fails from where you stand. Vote no if something is wrong, or ${ABSTAIN} if you cannot judge from here (for example you are too far away to see or open the blocks).`;
        reason = reason || 'check passed';
    }
    const res = await castVote({ id, choice, reason });
    if (res.error) return res.error;
    const after = res.vote?.status === 'passed' && vote.kind === END_GOAL_KIND ? ' The vote has passed: call !endGoal to end the goal.' : '';
    return `Voted ${choice} on ${id}.${after}`;
}

// The end_goal vote resolved. Returns the note for this agent's model; the vote
// itself ends nobody's goal.
export function onEndGoalResolved(agent, vote) {
    const check = agent.self_prompter.check;
    const current = check && check.spec === vote.subject && vote.created_at >= agent.self_prompter.started_at
        && !agent.self_prompter.isStopped();
    if (vote.status === 'passed')
        return current ? `End-goal vote ${vote.id} passed (${vote.summary}). Call !endGoal to end the goal.`
            : `End-goal vote ${vote.id} on ${vote.subject} passed (${vote.summary}).`;
    const why = `End-goal vote ${vote.id} on ${vote.subject} did not pass (${vote.summary}).`;
    return current ? `${why} The goal keeps running: sort out what the others found, then propose again with !proposeEndGoal.` : why;
}

function finishGoal(agent, why) {
    agent.self_prompter.check = null;
    agent.self_prompter.start(AFTER_GOAL_PROMPT);
    // a failed save must not stop the goal from ending (it logs and rethrows)
    agent.history.save().catch(error => console.error(`${agent.name}: saving after the goal ended failed:`, error));
    return `${why}\nGoal done and verified. Your new goal: ${AFTER_GOAL_PROMPT}`;
}

// Withdraw a vote this agent opened (or any vote whose creator has left).
export async function closeOwnVote(agent, id, reason) {
    const res = await closeVote({ id, reason });
    return res.error || `Closed ${id}.`;
}
