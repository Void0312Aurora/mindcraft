// Votes among agents: shared, server-side state that every agent sees the same.
// MindServer owns one VoteBook; agents reach it over their socket (create-vote,
// cast-vote, list-votes) and are told when a vote resolves.
//
// A vote asks a question of a fixed set of voters. Each voter casts one ballot,
// "yes" or "no" or one of the vote's options, or "abstain" when it cannot
// judge, and may change it while the vote is open. Abstaining counts neither
// way: the vote is decided by those who did judge. A vote resolves when its
// rule is met:
//   - unanimous: passes when every voter has voted, nobody said no and at least
//                one said yes; fails at the first no, or if everyone abstains
//   - majority:  passes when more than half of the non-abstaining voters say
//                yes; fails once that is out of reach
//   - plurality: with options, closes when everyone has voted; the option with
//                the most votes wins (ties: no winner)
// An open vote also closes at its deadline, if it has one. A vote with a `kind`
// (for example "end_goal") is found by kind: at most one open vote per kind and
// subject.

const RULES = ['unanimous', 'majority', 'plurality'];
export const ABSTAIN = 'abstain';

export class VoteBook {
    constructor({ now = () => Date.now(), onResolved = () => {}, tickMs = 1000 } = {}) {
        this.votes = new Map();
        this.seq = 0;
        this.now = now;
        this.onResolved = onResolved;
        // a deadline is enforced by a timer, not only when someone next looks
        this.timer = tickMs > 0 ? setInterval(() => this._expire(), tickMs) : null;
        this.timer?.unref?.();
    }

    stop() {
        clearInterval(this.timer);
    }

    create({ creator, question, voters, rule = 'unanimous', options = null, kind = null, subject = null, deadlineMs = null }) {
        question = String(question || '').trim();
        if (!question) return { error: 'A vote needs a question.' };
        if (!RULES.includes(rule)) return { error: `Unknown rule "${rule}". Use one of: ${RULES.join(', ')}.` };
        voters = [...new Set((voters || []).filter(Boolean))];
        if (voters.length === 0) return { error: 'A vote needs at least one voter.' };
        if (rule === 'plurality' && (!options || options.length < 2)) return { error: 'A plurality vote needs at least two options.' };
        // unanimous and majority count yes and no; with options nobody can vote yes
        if (rule !== 'plurality' && options?.length) return { error: `A ${rule} vote is yes/no; for a choice between options use the plurality rule.` };
        if (kind) {
            const open = this.find({ kind, subject, open: true });
            if (open.length > 0) return { error: `An open ${kind} vote already exists: ${open[0].id}.`, existing: open[0] };
        }
        const id = `vote-${++this.seq}`;
        const vote = {
            id, creator, question, voters, rule, kind, subject,
            options: options ? [...options] : null,
            ballots: {}, // voter -> { choice, reason, at }
            status: 'open', // open | passed | failed | closed
            outcome: null,  // passed/failed: 'yes'/'no'; plurality: winning option or null
            created_at: this.now(),
            deadline_at: deadlineMs ? this.now() + deadlineMs : null,
            resolved_at: null,
        };
        this.votes.set(id, vote);
        this._settle(vote);
        return { vote };
    }

    cast({ id, voter, choice, reason = '' }) {
        this._expire();
        const vote = this.votes.get(id);
        if (!vote) return { error: `No vote ${id}.` };
        if (!vote.voters.includes(voter)) return { error: `${voter} is not a voter in ${id} (voters: ${vote.voters.join(', ')}).` };
        if (vote.status !== 'open') return { error: `${id} is already ${vote.status}.`, vote };
        choice = String(choice || '').trim().toLowerCase();
        const allowed = [...(vote.options ? vote.options.map(o => o.toLowerCase()) : ['yes', 'no']), ABSTAIN];
        if (!allowed.includes(choice)) return { error: `Vote ${id} takes ${allowed.join(', ')}; not "${choice}".` };
        vote.ballots[voter] = { choice, reason: String(reason || '').slice(0, 300), at: this.now() };
        this._settle(vote);
        return { vote };
    }

    get(id) {
        this._expire();
        return this.votes.get(id) || null;
    }

    // Votes matching a filter, newest first.
    find({ id = undefined, kind = undefined, subject = undefined, open = undefined, voter = undefined } = {}) {
        this._expire();
        return [...this.votes.values()].filter(v =>
            (id === undefined || v.id === id) &&
            (kind === undefined || v.kind === kind) &&
            (subject === undefined || v.subject === subject) &&
            (open === undefined || (v.status === 'open') === open) &&
            (voter === undefined || v.voters.includes(voter))
        ).reverse();
    }

    // Withdraw an open vote. Only its creator may, so a voter cannot cancel a
    // vote it disagrees with; it votes no instead. If the creator has left the
    // game (`present` says who is in), any voter may, so the vote cannot be
    // stuck open for good.
    close({ id, by, reason = '', present = null }) {
        const vote = this.votes.get(id);
        if (!vote) return { error: `No vote ${id}.` };
        if (vote.status !== 'open') return { error: `${id} is already ${vote.status}.`, vote };
        const creatorGone = present && !present.includes(vote.creator);
        if (by !== vote.creator && !(creatorGone && vote.voters.includes(by)))
            return { error: `Only ${vote.creator}, who opened ${id}, can close it. Vote no instead.` };
        this._resolve(vote, 'closed', null, reason || `closed by ${by}`);
        return { vote };
    }

    // A voter has left the game: it no longer blocks a vote that waits on it.
    // Its ballot is dropped and the vote resolves among those still present;
    // with nobody left the vote is closed.
    dropVoter(name) {
        for (const vote of this.votes.values()) {
            if (vote.status !== 'open' || !vote.voters.includes(name)) continue;
            vote.voters = vote.voters.filter(v => v !== name);
            delete vote.ballots[name];
            if (vote.voters.length === 0) this._resolve(vote, 'closed', null, `${name} left; no voters remain`);
            else this._settle(vote);
        }
    }

    _expire() {
        for (const vote of this.votes.values())
            if (vote.status === 'open' && vote.deadline_at && this.now() >= vote.deadline_at)
                this._settle(vote, true);
    }

    _settle(vote, atDeadline = false) {
        if (vote.status !== 'open') return;
        const choices = vote.voters.map(v => vote.ballots[v]?.choice);
        const yes = choices.filter(c => c === 'yes').length;
        const no = choices.filter(c => c === 'no').length;
        const abstain = choices.filter(c => c === ABSTAIN).length;
        const missing = choices.filter(c => c === undefined).length;
        const n = vote.voters.length;
        const judging = n - abstain; // voters who did not abstain
        const abstained = abstain ? `, ${abstain} abstained` : '';
        if (vote.rule === 'unanimous') {
            if (no > 0) return this._resolve(vote, 'failed', 'no', `${this._who(vote, 'no')} voted no`);
            if (missing === 0 && yes > 0) return this._resolve(vote, 'passed', 'yes', `${yes} voted yes${abstained}`);
            if (missing === 0) return this._resolve(vote, 'failed', null, 'everyone abstained');
            if (atDeadline) return this._resolve(vote, 'failed', null, `deadline passed with ${missing} vote(s) missing`);
        }
        else if (vote.rule === 'majority') {
            // decided among the voters who did not abstain (missing ones may still vote)
            if (judging === 0) return this._resolve(vote, 'failed', null, 'everyone abstained');
            if (yes * 2 > judging) return this._resolve(vote, 'passed', 'yes', `${yes} of ${judging} voted yes${abstained}`);
            // even if every missing voter says yes, yes cannot be more than half
            if ((yes + missing) * 2 <= judging) return this._resolve(vote, 'failed', 'no', `${no} of ${judging} voted no${abstained}`);
            if (atDeadline) return this._resolve(vote, 'failed', null, `deadline passed with ${yes} of ${judging} yes${abstained}`);
        }
        else if (vote.rule === 'plurality') {
            if (missing === 0 || atDeadline) {
                const tally = {};
                for (const c of choices) if (c && c !== ABSTAIN) tally[c] = (tally[c] || 0) + 1;
                const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]);
                const tie = ranked.length > 1 && ranked[0][1] === ranked[1][1];
                const winner = ranked.length && !tie ? vote.options.find(o => o.toLowerCase() === ranked[0][0]) : null;
                return this._resolve(vote, 'closed', winner, winner ? `"${winner}" won ${ranked[0][1]} of ${judging}${abstained}` : `no single option won${abstained}`);
            }
        }
    }

    _who(vote, choice) {
        return vote.voters.filter(v => vote.ballots[v]?.choice === choice).join(', ');
    }

    _resolve(vote, status, outcome, summary) {
        vote.status = status;
        vote.outcome = outcome;
        vote.summary = summary;
        vote.resolved_at = this.now();
        this.onResolved(vote);
    }
}

// One line per vote for the model: id, question, status and every ballot.
export function describeVote(vote, viewer = null) {
    const ballots = vote.voters.map(v => {
        const b = vote.ballots[v];
        const who = v === viewer ? `${v} (you)` : v;
        return b ? `${who}: ${b.choice}${b.reason ? ` ("${b.reason}")` : ''}` : `${who}: not voted`;
    }).join('; ');
    const choices = vote.options ? `options ${vote.options.join(' / ')}, or ${ABSTAIN}` : `yes / no / ${ABSTAIN}`;
    const state = vote.status === 'open' ? `open, ${vote.rule}` : `${vote.status.toUpperCase()}${vote.outcome ? ` (${vote.outcome})` : ''}: ${vote.summary}`;
    return `${vote.id} [${state}] by ${vote.creator}: "${vote.question}" (${choices}). Ballots: ${ballots}.`;
}
