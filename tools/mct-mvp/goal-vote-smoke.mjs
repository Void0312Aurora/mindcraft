// Ending a checked goal: !proposeEndGoal opens a vote, every agent votes yes,
// no or abstain, and once it passes each agent calls !endGoal. Three agent
// processes and a real MindServer (votes live there). No Minecraft, no model: each agent runs
// the real goal check over a world this test lays out.
//   node tools/mct-mvp/goal-vote-smoke.mjs
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const { createMindServer, registerAgent, getVoteBook } = await import('../../src/mindcraft/mindserver.js');
const PORT = 18141;
const server = createMindServer(false, PORT);
await new Promise(r => server.once('listening', r));
const names = ['MCT_A', 'MCT_B', 'MCT_C'];
for (const name of names) registerAgent({ profile: { name } }, 0);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const kids = {};
const notices = [];
const waiters = new Map();
let ref = 0;
for (const name of names) {
    const kid = fork(fileURLToPath(new URL('./goal-vote-agent.mjs', import.meta.url)), [name, String(PORT)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    kids[name] = kid;
    kid.on('message', m => {
        if (m.type === 'notice') notices.push({ ...m, at: Date.now() });
        if (m.ref !== undefined && waiters.has(m.ref)) { waiters.get(m.ref)(m); waiters.delete(m.ref); }
    });
    await new Promise((resolve, reject) => {
        kid.on('message', m => m.type === 'ready' && resolve());
        kid.once('exit', code => reject(new Error(`${name} exited with code ${code} before it was ready`)));
    });
}
await sleep(800);
const ask = (name, msg) => new Promise(r => { const id = ++ref; waiters.set(id, r); kids[name].send({ ...msg, ref: id }); });
const run = async (name, command, ...args) => (await ask(name, { type: 'run', command, args })).out;
const state = name => ask(name, { type: 'state' });
const lay = async w => { for (const n of names) kids[n].send({ type: 'world', world: w }); await sleep(100); };
const goalAll = async prompt => { for (const n of names) kids[n].send({ type: 'goal', prompt }); await sleep(200); };
const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };

const WRONG = { blocks: { '17,99,32': 'crafting_table', '18,99,31': 'furnace', '18,99,32': 'chest' }, sticks: { '18,99,32': 4 } };
const RIGHT = { blocks: { '17,99,32': 'crafting_table', '18,99,32': 'furnace', '19,99,32': 'chest' }, sticks: { '19,99,32': 4 } };
const GOAL = 'Build the workshop. [check: workshop@18,99,32]';

try {
    await check('!proposeEndGoal with a failing check opens no vote and keeps the goal', async () => {
        await goalAll(GOAL);
        await lay(WRONG);
        const out = await run('MCT_C', '!proposeEndGoal');
        assert.match(out, /NOT DONE[\s\S]*FAIL furnace at \(18, 99, 31\)/);
        assert.match(out, /No vote opened/);
        assert.equal(getVoteBook().find({ kind: 'end_goal' }).length, 0);
        assert.equal((await state('MCT_C')).check, 'workshop@18,99,32');
    });

    await check('!endGoal is refused with an error before any vote', async () => {
        const out = await run('MCT_A', '!endGoal');
        assert.match(out, /^The goal is NOT ended: no end-goal vote has passed for workshop@18,99,32/);
        assert.equal((await state('MCT_A')).check, 'workshop@18,99,32');
    });

    await check('a passing check opens a vote for everyone with the proposer\'s yes; nobody\'s goal ends yet', async () => {
        await lay(RIGHT);
        const t = Date.now();
        const out = await run('MCT_C', '!proposeEndGoal');
        assert.match(out, /Opened vote (vote-\d+) \(voters: MCT_A, MCT_B, MCT_C\)\. Your yes is in\. Keep working; when it passes, call !endGoal\./);
        const vote = getVoteBook().find({ kind: 'end_goal', open: true })[0];
        assert.deepEqual(Object.keys(vote.ballots), ['MCT_C']);
        await sleep(400);
        for (const n of ['MCT_A', 'MCT_B'])
            assert.ok(notices.some(x => x.name === n && x.at >= t && new RegExp(`MCT_C opened ${vote.id}[\\s\\S]*yes / no / abstain[\\s\\S]*use "abstain" if you cannot judge`).test(x.message)), `${n} heard about the vote, with abstain offered`);
        for (const n of names) assert.equal((await state(n)).check, 'workshop@18,99,32', `${n}'s goal is still running`);
    });

    await check('!endGoal while the vote is open is refused and shows the ballots', async () => {
        const out = await run('MCT_C', '!endGoal');
        assert.match(out, /^The goal is NOT ended: end-goal vote vote-\d+ is still open \(MCT_A: not voted, MCT_B: not voted, MCT_C: yes\)/);
    });

    await check('a yes only counts if the voter\'s own check passes; the refusal offers abstain', async () => {
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        kids.MCT_A.send({ type: 'world', world: WRONG }); await sleep(100);
        const out = await run('MCT_A', '!vote', id, 'yes', 'looks good');
        assert.match(out, /Your yes was NOT cast: the check fails from where you stand\. Vote no if something is wrong, or abstain if you cannot judge from here/);
        assert.equal(getVoteBook().get(id).ballots.MCT_A, undefined);
        kids.MCT_A.send({ type: 'world', world: RIGHT }); await sleep(100);
    });

    // async run 13: MCT_A, 21 blocks off, could not open the chest; its check
    // said FAIL and it voted no on a finished goal
    await check('a yes from where the check is UNKNOWN is not cast; the reply says why and offers abstain, not no', async () => {
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        kids.MCT_A.send({ type: 'world', world: { ...RIGHT, position: [18.5, 99, 53.5] } }); await sleep(100);
        const out = await run('MCT_A', '!vote', id, 'yes', 'looks good');
        assert.match(out, /CHECK workshop@18,99,32: UNKNOWN/);
        assert.match(out, /chest at \(19, 99, 32\): too far to open/);
        assert.doesNotMatch(out, /FAIL/);
        assert.match(out, /Your yes was NOT cast: you cannot tell from where you stand\. Go to the site and vote again, or abstain/);
        assert.equal(getVoteBook().get(id).ballots.MCT_A, undefined);
        kids.MCT_A.send({ type: 'world', world: { ...RIGHT, loaded: false, position: [18.5, 99, 300.5] } }); await sleep(100);
        assert.match(await run('MCT_A', '!vote', id, 'yes', 'looks good'), /UNKNOWN[\s\S]*not loaded for you[\s\S]*Your yes was NOT cast: you cannot tell/);
        kids.MCT_A.send({ type: 'world', world: RIGHT }); await sleep(100);
    });

    await check('!proposeEndGoal from where the check is UNKNOWN opens no vote', async () => {
        const before = getVoteBook().find({ kind: 'end_goal' }).length;
        kids.MCT_B.send({ type: 'world', world: { ...RIGHT, position: [18.5, 99, 53.5] } }); await sleep(100);
        const out = await run('MCT_B', '!proposeEndGoal');
        assert.match(out, /CHECK workshop@18,99,32: UNKNOWN[\s\S]*No vote opened: you cannot tell from where you are\. Go to the site, check again, then propose\./);
        assert.equal(getVoteBook().find({ kind: 'end_goal' }).length, before);
        kids.MCT_B.send({ type: 'world', world: RIGHT }); await sleep(100);
    });

    // async run 12: MCT_B, in a cave 12 blocks off, could not see the blocks
    await check('an agent that cannot judge abstains; the others\' yes passes the vote', async () => {
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        assert.equal(await run('MCT_B', '!vote', id, 'abstain', 'too far away to see the site'), `Voted abstain on ${id}.`);
        assert.equal(getVoteBook().get(id).status, 'open', 'A has not voted');
        const out = await run('MCT_A', '!vote', id, 'yes', 'checked');
        assert.equal(out, `Voted yes on ${id}. The vote has passed: call !endGoal to end the goal.`);
        assert.equal(getVoteBook().get(id).status, 'passed');
        assert.match(getVoteBook().get(id).summary, /2 voted yes, 1 abstained/);
    });

    await check('the vote passing ends nobody\'s goal; each is told to call !endGoal', async () => {
        const id = getVoteBook().find({ kind: 'end_goal' })[0].id;
        await sleep(500);
        for (const n of names) {
            assert.equal((await state(n)).check, 'workshop@18,99,32', `${n}'s goal is still running`);
            assert.ok(notices.some(x => x.name === n && new RegExp(`End-goal vote ${id} passed \\(2 voted yes, 1 abstained\\)\\. Call !endGoal to end the goal\\.`).test(x.message)), `${n} was told to call !endGoal`);
        }
    });

    await check('after the vote has passed, each agent\'s !endGoal ends its own goal, wherever it stands', async () => {
        kids.MCT_B.send({ type: 'world', world: WRONG }); await sleep(100); // B still cannot see the site
        for (const n of names) {
            const out = await run(n, '!endGoal');
            assert.match(out, /^End-goal vote vote-\d+ passed \(2 voted yes, 1 abstained\)\.\nGoal done and verified\. Your new goal: The team goal is done and verified\. Keep working/);
            const s = await state(n);
            assert.equal(s.check, null, `${n}'s check is cleared`);
            assert.match(s.prompt, /^The team goal is done and verified\. Keep working/);
        }
        kids.MCT_B.send({ type: 'world', world: RIGHT });
    });

    await check('a no fails the vote, names who and why; !endGoal stays locked', async () => {
        await goalAll(GOAL);
        await lay(RIGHT);
        await run('MCT_C', '!proposeEndGoal');
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        const t = Date.now();
        assert.equal(await run('MCT_B', '!vote', id, 'no', 'the chest should be by the door'), `Voted no on ${id}.`);
        await sleep(500);
        assert.equal(getVoteBook().get(id).status, 'failed');
        for (const n of names)
            assert.ok(notices.some(x => x.name === n && x.at >= t && /did not pass \(MCT_B voted no\)/.test(x.message)), `${n} was told why`);
        assert.match(await run('MCT_A', '!endGoal'), /^The goal is NOT ended: end-goal vote vote-\d+ did not pass \(MCT_B voted no\)\. Sort out what the others found, then propose again with !proposeEndGoal\./);
        assert.equal((await state('MCT_A')).check, 'workshop@18,99,32');
    });

    await check('a vote from an earlier goal does not unlock !endGoal for a new one', async () => {
        const passed = getVoteBook().find({ kind: 'end_goal' }).find(v => v.status === 'passed');
        assert.ok(passed, 'an earlier vote passed');
        await sleep(20);
        await goalAll(GOAL);
        assert.match(await run('MCT_A', '!endGoal'), /^The goal is NOT ended: no end-goal vote has passed/);
    });

    // async run 12: MCT_A's talk-only turn and main turn both read the vote
    // notice and voted yes; a reminder made it a third.
    await check('voting the same way twice, even at the same moment, is cast once', async () => {
        await lay(RIGHT);
        await run('MCT_C', '!proposeEndGoal');
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        const casts = () => getVoteBook()._casts?.filter(c => c.id === id && c.voter === 'MCT_A').length;
        const book = getVoteBook();
        const real = book.cast.bind(book);
        book._casts = [];
        book.cast = spec => { book._casts.push(spec); return real(spec); };
        const [a, b] = await Promise.all([run('MCT_A', '!vote', id, 'abstain', 'one'), run('MCT_A', '!vote', id, 'abstain', 'two')]);
        const third = await run('MCT_A', '!vote', id, 'abstain', 'three');
        book.cast = real;
        assert.equal(casts(), 1, `cast ${casts()} times`);
        assert.deepEqual([a, b].sort(), [`Voted abstain on ${id}.`, `You already voted abstain on ${id}; nothing changed. Votes so far: MCT_A: abstain, MCT_B: not voted, MCT_C: yes.`].sort());
        assert.match(third, /You already voted abstain/);
        assert.equal(await run('MCT_A', '!vote', id, 'yes', 'checked now'), `Voted yes on ${id}.`, 'changing the ballot still works');
        await run('MCT_B', '!vote', id, 'yes', 'ok');
        await sleep(400);
    });

    await check('a second !proposeEndGoal while a vote is open joins it with its own yes', async () => {
        await goalAll(GOAL);
        await lay(RIGHT);
        await run('MCT_C', '!proposeEndGoal');
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        const out = await run('MCT_A', '!proposeEndGoal');
        assert.match(out, new RegExp(`Vote ${id} was already open[\\s\\S]*Your yes is in`));
        assert.equal(getVoteBook().get(id).ballots.MCT_A?.choice, 'yes');
        await run('MCT_B', '!vote', id, 'yes', 'ok');
        await sleep(400);
    });

    await check('the proposer\'s yes not being recorded is reported, not hidden', async () => {
        await goalAll(GOAL);
        await lay(RIGHT);
        const book = getVoteBook();
        const real = book.cast.bind(book);
        book.cast = () => ({ error: 'the server lost it' });
        const out = await run('MCT_C', '!proposeEndGoal');
        book.cast = real;
        assert.match(out, /your yes was not recorded: the server lost it/);
        const id = book.find({ kind: 'end_goal', open: true })[0].id;
        await run('MCT_C', '!vote', id, 'yes', 'check passed');
        await run('MCT_A', '!vote', id, 'yes', 'ok'); await run('MCT_B', '!vote', id, 'yes', 'ok');
        await sleep(400);
    });

    await check('a voter who leaves stops blocking the vote', async () => {
        await goalAll(GOAL);
        await lay(RIGHT);
        await run('MCT_C', '!proposeEndGoal');
        const id = getVoteBook().find({ kind: 'end_goal', open: true })[0].id;
        await run('MCT_A', '!vote', id, 'yes', 'ok');
        getVoteBook().dropVoter('MCT_B'); // B has been gone past the grace period
        await sleep(400);
        assert.equal(getVoteBook().get(id).status, 'passed', 'the two still present decide');
    });

    await check('!createVote is a general tool: a plurality vote among all agents', async () => {
        const out = await run('MCT_A', '!createVote', 'Where do we build next?', 'north|south', 'plurality');
        const id = out.match(/Opened (vote-\d+)/)[1];
        await run('MCT_A', '!vote', id, 'north', 'closer to wood');
        await run('MCT_B', '!vote', id, 'abstain', 'no opinion');
        await run('MCT_C', '!vote', id, 'north', 'agree with A');
        await sleep(400);
        const v = getVoteBook().get(id);
        assert.equal(v.status, 'closed'); assert.equal(v.outcome, 'north');
        assert.ok(notices.some(x => x.name === 'MCT_B' && /Vote resolved: vote-\d+ \[CLOSED \(north\)/.test(x.message)), 'everyone hears the result');
    });

    console.log(JSON.stringify({ ok: true, checks: results.length }));
} finally {
    for (const k of Object.values(kids)) k.kill();
    server.close();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
}
