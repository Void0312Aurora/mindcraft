// Plan invariants with a deterministic clock. No Minecraft or model is involved.
import assert from 'node:assert/strict';
import { PlanBook, PLAN_VOTE_KIND, describePlan, describePlanningState } from '../../src/mindcraft/plans.js';
import { VoteBook } from '../../src/mindcraft/votes.js';

let count = 0;
const check = (name, fn) => { fn(); count++; console.log('PASS', name); };
const names = ['A', 'B', 'C'];
function emptyFixture() {
    let clock = 1000;
    const required = [];
    let plans;
    const votes = new VoteBook({ now: () => clock, tickMs: 0, onResolved: v => plans.onVoteResolved(v) });
    plans = new PlanBook({ votes, now: () => clock, tickMs: 0, onPlanningRequired: s => required.push(s) });
    for (const name of names) plans.registerMember(name);
    const nullSpec = { creator: 'A', kind: 'no_plan', objective: 'Assess the new task before deciding on shared work', tasks: [], meeting: '', meet_after_seconds: 120, members: names };
    return { plans, votes, required, nullSpec,
        advance: ms => { clock += ms; plans.tick(); },
        agree: vote => { for (const voter of names) votes.cast({ id: vote.id, voter, choice: 'yes' }); },
        act: (id, operation) => plans.act({ id, revision: plans.get(id).revision, actor: 'A', operation, reason: 'Reassess together' }),
    };
}

check('typed meeting targets validate horizontal versus 3D semantics without reading world state', () => {
    const f = emptyFixture();
    const spec = { ...f.nullSpec, kind: 'work', tasks: ['Travel'] };
    const p = f.plans.create({ ...spec, meeting: 'area(-800,32,12)' }).plan;
    assert.deepEqual(p.meeting_target, { mode: 'area', x: -800, y: null, z: 32, radius: 12 });
    assert.match(describePlan(p), /height unconstrained/);
    const revised = f.plans.revise({ ...spec, id: p.id, revision: p.revision, actor: 'A', reason: 'Use a known platform', meeting: 'position(-800,100,32,3)' }).plan;
    assert.equal(revised.meeting_target.y, 100);
    assert.match(describePlan(revised), /height required/);
    for (const meeting of ['area(1,2,-1)', 'area(1,,3)', 'position(1,999,2,3)'])
        assert.ok(f.plans.create({ ...spec, meeting }).error);
    const landmark = f.plans.create({ ...spec, meeting: 'oak clearing' }).plan;
    assert.equal(landmark.meeting_target.mode, 'landmark');
    assert.match(describePlan(landmark), /Free-text landmark/);
});

check('before any create command every registered member has an explicit pending planning decision', () => {
    const f = emptyFixture();
    assert.equal(f.plans.find().length, 0);
    for (const name of names) {
        const state = f.plans.state(name);
        assert.equal(state.status, 'unassessed');
        assert.equal(state.plan, null);
        assert.equal(state.decision_required, true);
        assert.equal(state.review_due_at, 1000);
        assert.match(describePlanningState(state), /REQUIRED NOW/);
    }
    f.advance(3600000);
    f.plans.registerMember('A');
    assert.equal(f.plans.state('A').review_due_at, 1000, 'reads/relogin never postpone the outstanding decision');
    assert.equal(f.required.length, 3, 'no recurring inbox spam');
});

check('explicit null requires a reason, bounded time, no work fields and no conflicting live decision', () => {
    const f = emptyFixture();
    for (const bad of [{ objective: '' }, { meet_after_seconds: 0 }, { meet_after_seconds: 301 }, { meet_after_seconds: 1.5 }, { tasks: ['Food'] }, { meeting: 'camp' }])
        assert.ok(f.plans.create({ ...f.nullSpec, ...bad }).error);
    const p = f.plans.create(f.nullSpec).plan;
    assert.equal(p.kind, 'no_plan');
    assert.equal(p.status, 'draft');
    assert.equal(p.meeting_due_at, null);
    assert.equal(f.plans.state('B').decision_required, false);
    assert.match(describePlan(p), /plan: null/);
    assert.ok(f.plans.create(f.nullSpec).error);
    assert.ok(f.plans.create({ ...f.nullSpec, kind: 'work', tasks: ['Travel'], meeting: 'goal' }).error);
    assert.match(f.act(p.id, 'complete').error, /explicit null/);
    f.act(p.id, 'cancel');
    const work = f.plans.create({ ...f.nullSpec, kind: 'work', tasks: ['Travel'], meeting: 'goal' }).plan;
    assert.ok(f.plans.create(f.nullSpec).error);
    assert.ok(work);
});

check('a null proposal has no auto-consent and cannot become approved by abstention', () => {
    const f = emptyFixture();
    const p = f.plans.create(f.nullSpec).plan;
    const v = f.act(p.id, 'submit').vote;
    assert.deepEqual(v.ballots, {});
    f.votes.cast({ id: v.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: v.id, voter: 'B', choice: 'yes' });
    assert.equal(f.plans.get(p.id).status, 'voting');
    f.votes.cast({ id: v.id, voter: 'C', choice: 'abstain' });
    assert.equal(f.plans.get(p.id).status, 'needs_revision');
    assert.equal(f.plans.get(p.id).meeting_due_at, null);
});

check('null expires into review; keep and revision each require fresh unanimous votes, then null can become work', () => {
    const f = emptyFixture();
    const p = f.plans.create(f.nullSpec).plan;
    f.agree(f.act(p.id, 'submit').vote);
    assert.equal(f.plans.get(p.id).meeting_due_at, 121000);
    f.advance(119999);
    assert.equal(f.plans.get(p.id).status, 'approved');
    f.advance(1);
    assert.equal(f.plans.get(p.id).status, 'review');
    assert.equal(f.plans.state('B').records[0], p.id);
    const keep = f.act(p.id, 'keep').vote;
    assert.equal(f.plans.get(p.id).status, 'review_voting');
    assert.equal(f.plans.get(p.id).meeting_due_at, 121000, 'opening a vote never renews the null');
    f.agree(keep);
    assert.equal(f.plans.get(p.id).meeting_due_at, 241000);
    f.act(p.id, 'expire');
    f.agree(f.act(p.id, 'revision').vote);
    const revision = f.plans.get(p.id).revision;
    const work = f.plans.revise({ id: p.id, revision, actor: 'A', kind: 'work', objective: 'Travel', tasks: ['Travel west'], meeting: 'destination', meet_after_seconds: 900, members: names, reason: 'Task is now understood' });
    assert.equal(work.plan.kind, 'work');
    assert.equal(work.plan.status, 'draft');
    assert.deepEqual(f.plans.state('C').plan, [p.id]);
    assert.match(f.act(p.id, 'submit').error, /uncovered/);
});

check('cancellation, completion and removal from a roster lead straight to a new pending decision', () => {
    const f = emptyFixture();
    const p = f.plans.create(f.nullSpec).plan;
    f.advance(5000);
    f.act(p.id, 'cancel');
    for (const n of names) {
        assert.equal(f.plans.state(n).decision_required, true);
        assert.equal(f.plans.state(n).review_due_at, 6000);
    }
    assert.equal(f.required.length, 6);
    const work = f.plans.create({ ...f.nullSpec, kind: 'work', tasks: ['Travel'], meeting: 'goal' }).plan;
    f.advance(7000);
    const revised = f.plans.revise({ ...f.nullSpec, kind: 'work', tasks: ['Travel'], meeting: 'goal', members: ['A', 'B'], id: work.id, revision: work.revision, actor: 'A', reason: 'Different participating team' });
    assert.ok(revised.plan);
    assert.equal(f.plans.state('C').decision_required, true);
    assert.equal(f.plans.state('C').review_due_at, 13000);
    assert.equal(f.plans.state('A').decision_required, false);
    assert.equal(f.required.at(-1).member, 'C');
    f.plans.act({ id: work.id, revision: revised.plan.revision, actor: 'A', operation: 'claim', task_id: 'task-1' });
    const vote = f.act(work.id, 'submit').vote;
    for (const voter of ['A', 'B']) f.votes.cast({ id: vote.id, voter, choice: 'yes' });
    f.plans.act({ id: work.id, revision: f.plans.get(work.id).revision, actor: 'A', operation: 'done', task_id: 'task-1', reason: 'I finished' });
    for (const actor of ['A', 'B']) f.plans.act({ id: work.id, revision: f.plans.get(work.id).revision, actor, operation: 'arrived', reason: 'I am here' });
    assert.equal(f.act(work.id, 'complete').plan.status, 'completed');
    assert.equal(f.plans.state('A').decision_required, true);
    assert.equal(f.plans.state('B').decision_required, true);
});

function fixture() {
    let clock = 1000;
    const events = [];
    let plans;
    const votes = new VoteBook({ now: () => clock, tickMs: 0, onResolved: v => plans.onVoteResolved(v) });
    plans = new PlanBook({ votes, now: () => clock, tickMs: 0, onChanged: (p, e) => events.push({ plan: p, ...e }) });
    const spec = { creator: 'A', objective: 'Gather and return', tasks: ['Food', 'Light'], meeting: 'camp at 1,64,3', meet_after_seconds: 300, members: names };
    const created = plans.create(spec);
    assert.equal(created.error, undefined);
    const id = created.plan.id;
    const current = () => plans.get(id);
    const act = (actor, operation, task_id = '', reason = 'first-person test report') => plans.act({ id, revision: current().revision, actor, operation, task_id, reason });
    const covered = () => { act('B', 'claim', 'task-1'); act('C', 'claim', 'task-2'); };
    const approve = () => {
        const out = act('A', 'submit');
        assert.ok(out.vote, out.error);
        for (const voter of names) votes.cast({ id: out.vote.id, voter, choice: 'yes' });
        assert.equal(current().status, 'approved');
        return out.vote.id;
    };
    return { plans, votes, events, spec, id, current, act, covered, approve, advance: ms => { clock += ms; plans.tick(); } };
}

check('death revokes approval, clears dead-member reports, and keep needs recovery plus unanimous consent', () => {
    const f = fixture(); f.covered(); f.approve();
    f.act('B', 'done', 'task-1', 'food collected');
    f.act('B', 'arrived', '', 'at camp');
    f.act('C', 'done', 'task-2', 'torches ready');
    const revision = f.current().revision;
    f.plans.memberDied('B');
    assert.equal(f.current().status, 'review');
    assert.equal(f.current().approved_at, null);
    assert.equal(f.current().revision, revision);
    assert.equal(f.current().expiration.kind, 'death');
    assert.equal(f.current().arrivals.B, undefined);
    assert.equal(f.current().reports['task-1'].B, undefined);
    assert.equal(f.current().reports['task-2'].C.note, 'torches ready');
    const seq = f.current().event_seq;
    f.plans.memberDied('B');
    assert.equal(f.current().event_seq, seq);
    assert.match(f.act('A', 'keep').error, /not respawned/);
    assert.match(f.plans.revise({ ...f.spec, id: f.id, revision, actor: 'A', reason: 'bypass review' }).error, /choose revision/);
    f.plans.memberRecovered('B');
    assert.equal(f.current().status, 'review');
    const v = f.act('A', 'keep').vote;
    f.votes.cast({ id: v.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: v.id, voter: 'B', choice: 'yes' });
    assert.equal(f.current().status, 'review_voting');
    f.votes.cast({ id: v.id, voter: 'C', choice: 'yes' });
    assert.equal(f.current().status, 'approved');
    assert.deepEqual(f.current().tasks.map(t => t.claims), [['B'], ['C']]);
});

check('a death during review cancels pending consent and revision still needs all participants', () => {
    const f = fixture(); f.covered(); f.approve();
    f.act('A', 'expire', '', 'terrain changed');
    const old = f.act('A', 'keep').vote;
    f.votes.cast({ id: old.id, voter: 'A', choice: 'yes' });
    f.plans.memberDied('C');
    assert.equal(f.current().status, 'review');
    assert.notEqual(f.votes.get(old.id).status, 'open');
    const choice = f.act('B', 'revision').vote;
    for (const voter of names) f.votes.cast({ id: choice.id, voter, choice: 'yes' });
    assert.equal(f.current().status, 'draft');
    assert.deepEqual(f.current().tasks.map(t => t.claims), [[], []]);
    f.plans.memberRecovered('C');
    assert.equal(f.current().status, 'draft');
});

check('unassigned draft cannot open a vote or report execution', () => {
    const f = fixture();
    assert.deepEqual(f.current().tasks.map(t => t.claims), [[], []]);
    assert.match(f.act('A', 'submit').error, /uncovered required tasks task-1, task-2/);
    assert.equal(f.votes.find({ kind: PLAN_VOTE_KIND }).length, 0);
    assert.match(f.act('A', 'done', 'task-1').error, /not approved/);
    assert.match(f.act('A', 'arrived').error, /approved/);
});

check('validates meeting, time, tasks, membership and minimum coverage', () => {
    const f = fixture();
    for (const bad of [{ meeting: '' }, { objective: '' }, { meet_after_seconds: 0 }, { meet_after_seconds: 1.5 }, { tasks: [] }, { tasks: [''] }, { members: [] }, { members: ['B'] }, { tasks: [{ description: 'Food', min_agents: 4 }] }])
        assert.ok(f.plans.create({ ...f.spec, ...bad }).error, JSON.stringify(bad));
    assert.ok(f.plans.act({ id: f.id, revision: 1, actor: 'outsider', operation: 'claim', task_id: 'task-1' }).error);
});

check('multiple agents may claim one task; no-op claims do not revise', () => {
    const f = fixture();
    f.act('A', 'claim', 'task-1');
    const r = f.current().revision;
    assert.equal(f.act('A', 'claim', 'task-1').unchanged, true);
    assert.equal(f.current().revision, r);
    f.act('B', 'claim', 'task-1');
    assert.deepEqual(f.current().tasks[0].claims, ['A', 'B']);
    assert.match(f.act('A', 'submit').error, /task-2/);
});

check('one agent may take multiple tasks; min_agents is enforced', () => {
    const f = fixture();
    const p = f.plans.create({ ...f.spec, tasks: [{ description: 'Carry', min_agents: 2 }] }).plan;
    const claim = who => f.plans.act({ id: p.id, revision: f.plans.get(p.id).revision, actor: who, operation: 'claim', task_id: 'task-1' });
    claim('A');
    assert.match(f.plans.act({ id: p.id, revision: f.plans.get(p.id).revision, actor: 'A', operation: 'submit' }).error, /task-1/);
    claim('B');
    assert.ok(f.plans.act({ id: p.id, revision: f.plans.get(p.id).revision, actor: 'A', operation: 'submit' }).vote);
    f.act('A', 'claim', 'task-1'); f.act('A', 'claim', 'task-2');
    assert.ok(f.act('A', 'submit').vote);
});

check('stale turns cannot change a newer commitment', () => {
    const f = fixture();
    const revision = f.current().revision;
    f.act('B', 'claim', 'task-1');
    const out = f.plans.act({ id: f.id, revision, actor: 'C', operation: 'claim', task_id: 'task-2' });
    assert.match(out.error, /Stale revision/);
    assert.deepEqual(out.plan.tasks[1].claims, []);
    assert.equal(out.plan.revision, revision + 1);
});

check('submission never votes automatically; only explicit yes from everyone approves', () => {
    const f = fixture(); f.covered();
    const { vote } = f.act('A', 'submit');
    assert.deepEqual(vote.ballots, {});
    assert.equal(vote.subject, `${f.id}@${f.current().revision}`);
    f.votes.cast({ id: vote.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: vote.id, voter: 'B', choice: 'yes' });
    assert.equal(f.current().status, 'voting');
    f.votes.cast({ id: vote.id, voter: 'C', choice: 'abstain' });
    assert.equal(f.current().status, 'needs_revision');
    assert.equal(f.current().meeting_due_at, null);
});

check('approval fixes the meeting time but performs no actions', () => {
    const f = fixture(); f.covered(); f.approve();
    assert.equal(f.current().meeting_due_at, 301000);
    assert.deepEqual(f.current().reports, {});
    assert.deepEqual(f.current().arrivals, {});
    assert.match(describePlan(f.current(), 'B'), /YOU claimed/);
});

check('a new claimant during voting invalidates old ballots and preserves other claims', () => {
    const f = fixture(); f.covered();
    const old = f.act('A', 'submit').vote;
    f.votes.cast({ id: old.id, voter: 'A', choice: 'yes' });
    f.act('A', 'claim', 'task-1');
    assert.equal(f.votes.get(old.id).status, 'closed');
    assert.deepEqual(f.current().tasks[0].claims, ['B', 'A']);
    assert.deepEqual(f.current().tasks[1].claims, ['C']);
    assert.equal(f.current().vote_id, null);
    assert.equal(f.act('B', 'submit').vote.ballots.B, undefined);
    f.plans.onVoteResolved({ ...old, status: 'passed' });
    assert.equal(f.current().status, 'voting', 'a delayed old result cannot approve a new revision');
});

check('withdrawing a committed task revokes approval and blocks resubmission if uncovered', () => {
    const f = fixture(); f.covered(); f.approve();
    f.act('B', 'done', 'task-1'); f.act('B', 'arrived');
    f.act('C', 'release', 'task-2');
    assert.equal(f.current().status, 'needs_revision');
    assert.equal(f.current().meeting_due_at, null);
    assert.deepEqual(f.current().reports, {});
    assert.deepEqual(f.current().arrivals, {});
    assert.match(f.act('A', 'submit').error, /task-2/);
});

check('approved plans require a voted revision choice before fields can change', () => {
    const f = fixture(); f.covered(); f.approve();
    const prior = f.current();
    assert.match(f.plans.revise({ ...f.spec, id: f.id, revision: prior.revision, actor: 'B', reason: 'return before dark', meeting: 'new camp' }).error, /choose revision/);
    f.advance(300000);
    assert.equal(f.current().status, 'review');
    const review = f.act('A', 'revision');
    assert.equal(review.vote.kind, 'plan_review');
    for (const voter of names) f.votes.cast({ id: review.vote.id, voter, choice: 'yes' });
    assert.equal(f.current().status, 'draft');
    assert.equal(f.current().revision, prior.revision + 1);
    assert.deepEqual(f.current().tasks.map(t => t.claims), [[], []]);
    assert.equal(f.events.find(e => e.event === 'approved').plan.status, 'approved');
    const out = f.plans.revise({ ...f.spec, id: f.id, revision: f.current().revision, actor: 'B', reason: 'return before dark', meeting: 'new camp' });
    assert.equal(out.plan.status, 'draft');
    assert.ok(f.plans.revise({ ...f.spec, id: f.id, revision: prior.revision, actor: 'A', reason: 'stale' }).error);
});

check('member loss cannot shrink a plan into approval', () => {
    const f = fixture(); f.covered();
    const { vote } = f.act('A', 'submit');
    f.votes.cast({ id: vote.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: vote.id, voter: 'B', choice: 'yes' });
    f.plans.memberUnavailable('C'); f.votes.dropVoter('C');
    assert.equal(f.current().status, 'needs_revision');
    assert.deepEqual(f.current().members, names);
    assert.deepEqual(f.current().tasks[1].claims, []);
    assert.match(f.act('A', 'submit').error, /unavailable participants C/);
    f.plans.memberReturned('C');
    assert.deepEqual(f.current().unavailable, []);
    assert.deepEqual(f.current().tasks[1].claims, [], 'return is not a new commitment');
});

check('even an out-of-order dropVoter result cannot approve an incomplete roster', () => {
    const f = fixture(); f.covered();
    const { vote } = f.act('A', 'submit');
    for (const voter of ['A', 'B']) f.votes.cast({ id: vote.id, voter, choice: 'yes' });
    f.votes.dropVoter('C');
    assert.equal(f.current().status, 'needs_revision');
});

check('meeting deadline enters review exactly once without forcing movement or reports', () => {
    const f = fixture(); f.covered(); f.approve();
    f.advance(300000); f.advance(10000);
    assert.equal(f.current().status, 'review');
    assert.equal(f.current().overdue, true);
    assert.deepEqual(f.current().arrivals, {});
    assert.equal(f.current().expiration.kind, 'scheduled');
    assert.equal(f.events.filter(e => e.event === 'expired').length, 1);
});

check('keep is a unanimous review vote that preserves work and extends the deadline', () => {
    const f = fixture(); f.covered(); f.approve();
    f.act('B', 'blocked', 'task-1', 'I found a slower route');
    const before = f.current();
    f.advance(300000);
    const opened = f.act('A', 'keep');
    assert.equal(f.current().status, 'review_voting');
    assert.match(f.act('B', 'claim', 'task-1').error, /expiry review/);
    f.votes.cast({ id: opened.vote.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: opened.vote.id, voter: 'B', choice: 'yes' });
    f.votes.cast({ id: opened.vote.id, voter: 'C', choice: 'yes' });
    assert.equal(f.current().status, 'approved');
    assert.equal(f.current().revision, before.revision);
    assert.deepEqual(f.current().tasks.map(t => t.claims), before.tasks.map(t => t.claims));
    assert.deepEqual(f.current().reports, before.reports);
    assert.equal(f.current().renewal_count, 1);
    assert.equal(f.current().meeting_due_at, 601000);
});

check('approved plans can enter review early and a failed choice leaves review retryable', () => {
    const f = fixture(); f.covered(); f.approve();
    const early = f.act('C', 'expire', '', 'route is unsafe after the bridge collapsed');
    assert.equal(f.current().status, 'review');
    assert.equal(f.current().expiration.kind, 'early');
    assert.equal(f.current().expiration.actor, 'C');
    const opened = f.act('B', 'keep');
    f.votes.cast({ id: opened.vote.id, voter: 'A', choice: 'yes' });
    f.votes.cast({ id: opened.vote.id, voter: 'B', choice: 'no', reason: 'Need a new route' });
    assert.equal(f.current().status, 'review');
    assert.equal(f.current().vote_id, null);
    assert.equal(f.current().last_change.event, 'review_not_approved');
    assert.ok(early.plan.expiration);
});

check('completion requires all claimants and all meeting self-reports; it is explicitly unverified', () => {
    const f = fixture(); f.covered(); f.act('A', 'claim', 'task-1'); f.approve();
    assert.match(f.act('A', 'complete').error, /unfinished tasks/);
    assert.match(f.act('B', 'done', 'task-2').error, /you claimed/);
    f.act('B', 'done', 'task-1'); f.act('C', 'done', 'task-2');
    assert.match(f.act('B', 'complete').error, /task-1/);
    f.act('A', 'done', 'task-1');
    for (const n of names) f.act(n, 'arrived', '', 'I am at the meeting point');
    f.act('C', 'leave', '', 'I left to fetch a dropped tool');
    assert.match(f.act('A', 'complete').error, /missing meeting reports C/);
    f.act('C', 'arrived');
    assert.equal(f.act('A', 'complete').plan.status, 'completed');
    assert.match(f.events.at(-1).reason, /Not world-verified/);
    assert.match(f.act('A', 'claim', 'task-2').error, /already completed/);
});

check('a blocked report stays an agent report, requires explanation and blocks completion', () => {
    const f = fixture(); f.covered(); f.approve();
    assert.ok(f.act('B', 'blocked', 'task-1', '').error);
    f.act('B', 'blocked', 'task-1', 'No food found in explored area');
    assert.equal(f.current().status, 'approved');
    assert.match(describePlan(f.current()), /No food found/);
    assert.match(f.act('A', 'complete').error, /task-1/);
});

check('cancellation is explicit and cannot be done by a present proposer\'s peer', () => {
    const f = fixture();
    assert.match(f.act('B', 'cancel').error, /Only the proposer/);
    assert.equal(f.act('A', 'cancel', '', 'superseded by a different approach').plan.status, 'cancelled');
});

check('identical reports and absent meeting withdrawals do not generate repeated notices', () => {
    const f = fixture(); f.covered(); f.approve();
    f.act('B', 'blocked', 'task-1', 'No food here');
    let before = f.events.length;
    assert.equal(f.act('B', 'blocked', 'task-1', 'No food here').unchanged, true);
    assert.equal(f.events.length, before);
    f.act('B', 'arrived', '', 'I am at camp');
    before = f.events.length;
    assert.equal(f.act('B', 'arrived', '', 'I am at camp').unchanged, true);
    assert.equal(f.events.length, before);
    f.act('B', 'leave', '', 'I left camp');
    before = f.events.length;
    assert.equal(f.act('B', 'leave', '', 'I left camp').unchanged, true);
    assert.equal(f.events.length, before);
});

check('a roster revision explicitly replaces an unavailable member and requires fresh claims', () => {
    const f = fixture(); f.covered();
    f.plans.memberUnavailable('C');
    const out = f.plans.revise({ ...f.spec, id: f.id, revision: f.current().revision, actor: 'B', members: ['A', 'B'], reason: 'C cannot return' });
    assert.deepEqual(out.plan.members, ['A', 'B']);
    assert.deepEqual(out.plan.unavailable, []);
    assert.deepEqual(out.plan.tasks.map(t => t.claims), [[], []]);
    assert.deepEqual(f.events.at(-1).recipients, ['A', 'B', 'C']);
    assert.match(f.act('A', 'submit').error, /uncovered/);
});

check('reads and caller-owned input cannot mutate server commitments', () => {
    const f = fixture();
    const p = f.current(); p.tasks[0].claims.push('B'); p.members.pop();
    assert.deepEqual(f.current().tasks[0].claims, []);
    assert.equal(f.current().members.length, 3);
    assert.equal(f.plans.find('outsider').length, 0);
});

console.log(JSON.stringify({ ok: true, checks: count }));
