// VoteBook rules (src/mindcraft/votes.js), without sockets or agents.
//   node tools/mct-mvp/votes-smoke.mjs
import assert from 'node:assert/strict';
import { VoteBook, describeVote } from '../../src/mindcraft/votes.js';

let clock = 1000;
const resolved = [];
const book = () => new VoteBook({ now: () => clock, tickMs: 0, onResolved: v => resolved.push({ id: v.id, status: v.status, outcome: v.outcome }) });
const results = [];
const check = (label, fn) => { fn(); results.push(label); console.log('PASS', label); };
const voters = ['MCT_A', 'MCT_B', 'MCT_C'];

check('unanimous passes only when everyone says yes', () => {
    const b = book(); resolved.length = 0;
    const { vote } = b.create({ creator: 'MCT_C', question: 'End the goal?', voters, kind: 'end_goal', subject: 'workshop@18,99,32' });
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'yes' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'yes' });
    assert.equal(b.get(vote.id).status, 'open', 'two of three is not enough');
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'YES', reason: 'checked it' });
    assert.equal(b.get(vote.id).status, 'passed');
    assert.deepEqual(resolved, [{ id: vote.id, status: 'passed', outcome: 'yes' }], 'resolution is announced once');
});

check('unanimous fails at the first no, and names who', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_C', question: 'End?', voters });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'no', reason: 'furnace is diagonal' });
    assert.equal(b.get(vote.id).status, 'failed');
    assert.match(b.get(vote.id).summary, /MCT_B voted no/);
    assert.match(describeVote(b.get(vote.id), 'MCT_A'), /MCT_B: no \("furnace is diagonal"\)/);
});

check('a closed vote takes no more ballots; a non-voter cannot vote; bad choices are refused', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_A', question: 'q', voters: ['MCT_A', 'MCT_B'] });
    assert.match(b.cast({ id: vote.id, voter: 'MCT_C', choice: 'yes' }).error, /not a voter/);
    assert.match(b.cast({ id: vote.id, voter: 'MCT_A', choice: 'maybe' }).error, /takes yes, no, abstain/);
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'no' });
    assert.match(b.cast({ id: vote.id, voter: 'MCT_B', choice: 'yes' }).error, /already failed/);
});

check('a voter can change an open ballot', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_A', question: 'q', voters, rule: 'majority' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'no' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'yes' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'yes' });
    assert.equal(b.get(vote.id).status, 'passed', 'two yes of three is a majority');
});

check('majority fails once a yes majority is out of reach', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_A', question: 'q', voters, rule: 'majority' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'no' });
    assert.equal(b.get(vote.id).status, 'open');
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'no' });
    assert.equal(b.get(vote.id).status, 'failed');
});

check('plurality picks the most chosen option once everyone has voted; a tie has no winner', () => {
    const b = book();
    let { vote } = b.create({ creator: 'MCT_A', question: 'Which way?', voters, options: ['North', 'South'], rule: 'plurality' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'north' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'south' });
    assert.equal(b.get(vote.id).status, 'open');
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'north' });
    assert.equal(b.get(vote.id).outcome, 'North');
    ({ vote } = b.create({ creator: 'MCT_A', question: 'Again?', voters: ['MCT_A', 'MCT_B'], options: ['x', 'y'], rule: 'plurality' }));
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'x' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'y' });
    assert.equal(b.get(vote.id).status, 'closed'); assert.equal(b.get(vote.id).outcome, null);
});

check('one open vote per kind and subject', () => {
    const b = book();
    const first = b.create({ creator: 'MCT_C', question: 'End?', voters, kind: 'end_goal', subject: 's' });
    const again = b.create({ creator: 'MCT_A', question: 'End?', voters, kind: 'end_goal', subject: 's' });
    assert.match(again.error, /already exists/); assert.equal(again.existing.id, first.vote.id);
    assert.ok(b.create({ creator: 'MCT_A', question: 'End?', voters, kind: 'end_goal', subject: 'other' }).vote, 'another subject is fine');
});

check('a deadline closes an open vote, and a ballot after it is refused', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_A', question: 'q', voters, deadlineMs: 5000 });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'yes' });
    clock += 6000;
    assert.match(b.cast({ id: vote.id, voter: 'MCT_B', choice: 'yes' }).error, /already failed/, 'a late ballot does not count');
    assert.match(b.get(vote.id).summary, /deadline passed/);
});

await (async () => {
    // a real timer: the deadline resolves the vote without anyone looking at it
    const fired = [];
    const b = new VoteBook({ tickMs: 20, onResolved: v => fired.push(v.status) });
    b.create({ creator: 'MCT_A', question: 'q', voters, deadlineMs: 50 });
    await new Promise(r => setTimeout(r, 200));
    b.stop();
    assert.deepEqual(fired, ['failed']);
    results.push('the deadline timer resolves a vote on its own'); console.log('PASS the deadline timer resolves a vote on its own');
})();

check('a voter who leaves no longer blocks a vote; with nobody left it closes', () => {
    const b = book();
    let { vote } = b.create({ creator: 'MCT_C', question: 'End?', voters });
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'yes' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'yes' });
    b.dropVoter('MCT_B');
    assert.equal(b.get(vote.id).status, 'passed');
    ({ vote } = b.create({ creator: 'MCT_A', question: 'q', voters: ['MCT_A'] }));
    b.dropVoter('MCT_A');
    assert.equal(b.get(vote.id).status, 'closed');
});

check('a yes/no rule with options is refused', () => {
    const b = book();
    assert.match(b.create({ creator: 'MCT_A', question: 'q', voters, options: ['a', 'b'], rule: 'unanimous' }).error, /use the plurality rule/);
});

// async run 12: MCT_B, 12 blocks away in a cave, could not see the blocks and
// could only fail its check; an abstention lets it stay out of the decision.
check('unanimous: an abstention counts neither way; the yes votes decide', () => {
    const b = book();
    const { vote } = b.create({ creator: 'MCT_C', question: 'End?', voters });
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'yes' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'abstain', reason: 'too far to see' });
    assert.equal(b.get(vote.id).status, 'open', 'A has not voted yet');
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'yes' });
    assert.equal(b.get(vote.id).status, 'passed');
    assert.match(b.get(vote.id).summary, /2 voted yes, 1 abstained/);
    assert.match(describeVote(b.get(vote.id)), /MCT_B: abstain \("too far to see"\)/);
});

check('unanimous: everyone abstaining fails; a no still fails it', () => {
    let b = book();
    let { vote } = b.create({ creator: 'MCT_A', question: 'q', voters: ['MCT_A', 'MCT_B'] });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'abstain' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'abstain' });
    assert.equal(b.get(vote.id).status, 'failed'); assert.match(b.get(vote.id).summary, /everyone abstained/);
    b = book();
    ({ vote } = b.create({ creator: 'MCT_A', question: 'q', voters }));
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'abstain' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'no', reason: 'chest is empty' });
    assert.equal(b.get(vote.id).status, 'failed');
});

check('majority and plurality count only the voters who did not abstain', () => {
    let b = book();
    let { vote } = b.create({ creator: 'MCT_A', question: 'q', voters, rule: 'majority' });
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'abstain' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'yes' });
    assert.equal(b.get(vote.id).status, 'open', '1 yes of 2 judging is not a majority yet');
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'yes' });
    assert.equal(b.get(vote.id).status, 'passed'); assert.match(b.get(vote.id).summary, /2 of 2 voted yes, 1 abstained/);
    b = book();
    ({ vote } = b.create({ creator: 'MCT_A', question: 'Which?', voters, options: ['x', 'y'], rule: 'plurality' }));
    b.cast({ id: vote.id, voter: 'MCT_A', choice: 'x' });
    b.cast({ id: vote.id, voter: 'MCT_B', choice: 'abstain' });
    b.cast({ id: vote.id, voter: 'MCT_C', choice: 'abstain' });
    assert.equal(b.get(vote.id).outcome, 'x', 'abstentions are not an option that can win');
});

check('only the creator can close a vote, unless the creator has left', () => {
    const b = book();
    let { vote } = b.create({ creator: 'MCT_A', question: 'q', voters });
    assert.match(b.close({ id: vote.id, by: 'MCT_B', present: voters }).error, /Only MCT_A/);
    assert.equal(b.close({ id: vote.id, by: 'MCT_A', reason: 'no longer needed' }).vote.status, 'closed');
    ({ vote } = b.create({ creator: 'MCT_A', question: 'q2', voters }));
    assert.equal(b.close({ id: vote.id, by: 'MCT_B', present: ['MCT_B', 'MCT_C'] }).vote.status, 'closed', 'A is gone, so a voter may close it');
});

check('find filters by kind, subject, open and voter', () => {
    const b = book();
    b.create({ creator: 'MCT_A', question: 'q1', voters: ['MCT_A', 'MCT_B'] });
    b.create({ creator: 'MCT_C', question: 'q2', voters, kind: 'end_goal', subject: 's' });
    assert.equal(b.find({ voter: 'MCT_C' }).length, 1);
    assert.equal(b.find({ kind: 'end_goal', subject: 's', open: true }).length, 1);
    assert.equal(b.find({}).length, 2);
});

console.log(JSON.stringify({ ok: true, checks: results.length }));
