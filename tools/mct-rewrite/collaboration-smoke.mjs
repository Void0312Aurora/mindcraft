import assert from 'node:assert/strict';
import {
    CollaborationError,
    CollaborationRuntime,
} from '../../src/mct/collaboration/index.js';

let now = 1_000_000;
const runtime = new CollaborationRuntime({
    now: () => now,
    members: [
        { id: 'A', roles: ['admin'] },
        'B',
        'C',
    ],
    defaultTaskLeaseMs: 100,
    defaultResourceLeaseMs: 100,
});
let checks = 0;
const check = (name, fn) => {
    fn();
    checks++;
    console.log(`PASS ${name}`);
};
const expectCode = (code, fn) => {
    assert.throws(fn, error => error instanceof CollaborationError && error.code === code);
};

check('permission boundary rejects unregistered actors', () => {
    expectCode('FORBIDDEN', () => runtime.sendMessage({ from: 'unknown', body: 'x' }));
});

check('messages use one shared state and are queryable', () => {
    const message = runtime.sendMessage({ from: 'A', to: 'B', channel: 'ops', body: 'ready' });
    assert.equal(message.id, 'message-1');
    assert.equal(runtime.listMessages({ channel: 'ops' })[0].body, 'ready');
    assert.equal(runtime.getMessage(message.id).to, 'B');
});

check('unanimous proposal resolves after every yes vote', () => {
    const proposal = runtime.createProposal({
        id: 'p1', creator: 'A', question: 'Proceed?', voters: ['A', 'B'], rule: 'unanimous',
    });
    assert.equal(proposal.status, 'open');
    runtime.castVote({ proposalId: 'p1', voter: 'A', choice: 'yes' });
    const resolved = runtime.castVote({ proposalId: 'p1', voter: 'B', choice: 'yes' });
    assert.equal(resolved.status, 'passed');
    assert.equal(resolved.outcome, 'yes');
});

check('plan and task commitments become durable shared records', () => {
    const draft = runtime.createPlan({
        id: 'plan-1', creator: 'A', objective: 'Build shelter', members: ['A', 'B'],
        tasks: [{ id: 'walls', description: 'Build walls', assignee: 'A' }, 'Gather wood'],
    });
    assert.equal(draft.status, 'draft');
    runtime.commitPlan({ planId: 'plan-1', actor: 'A' });
    const committed = runtime.commitPlan({ planId: 'plan-1', actor: 'B' });
    assert.equal(committed.status, 'committed');
    const task = runtime.commitTask({ planId: 'plan-1', taskId: 'walls', actor: 'A', note: 'I own walls' });
    assert.equal(task.status, 'ready');
    assert.equal(runtime.getPlan('plan-1').tasks.length, 2);
});

check('task leases are exclusive, renewable, and owner-bound', () => {
    const lease = runtime.acquireTaskLease({ planId: 'plan-1', taskId: 'walls', owner: 'A' });
    expectCode('FORBIDDEN', () => runtime.acquireTaskLease({ planId: 'plan-1', taskId: 'walls', owner: 'B' }));
    expectCode('FORBIDDEN', () => runtime.renewTaskLease({ planId: 'plan-1', taskId: 'walls', owner: 'B', leaseId: lease.id, fence: lease.fence }));
    now += 20;
    const renewed = runtime.renewTaskLease({ planId: 'plan-1', taskId: 'walls', owner: 'A', leaseId: lease.id, fence: lease.fence });
    assert.equal(renewed.expiresAt, now + 100);
    runtime.releaseTaskLease({ planId: 'plan-1', taskId: 'walls', owner: 'A', leaseId: lease.id, fence: lease.fence });
});

check('resource leases are exclusive and expire from the shared clock', () => {
    const lease = runtime.acquireResourceLease({ resource: 'overworld:oak:1,2,3', owner: 'B' });
    expectCode('LEASE_CONFLICT', () => runtime.acquireResourceLease({ resource: 'overworld:oak:1,2,3', owner: 'C' }));
    now += 101;
    const next = runtime.acquireResourceLease({ resource: 'overworld:oak:1,2,3', owner: 'C' });
    assert.notEqual(next.id, lease.id);
});

check('barriers release all_of and quorum members', () => {
    const all = runtime.createBarrier({ id: 'all', actor: 'A', type: 'all_of', members: ['A', 'B'] });
    runtime.signalBarrier({ barrierId: all.id, actor: 'A' });
    assert.equal(runtime.getBarrier(all.id).status, 'waiting');
    assert.equal(runtime.signalBarrier({ barrierId: all.id, actor: 'B' }).status, 'released');
    const quorum = runtime.createBarrier({ id: 'quorum', actor: 'A', type: 'quorum', members: ['A', 'B', 'C'], quorum: 2 });
    runtime.signalBarrier({ barrierId: quorum.id, actor: 'A' });
    assert.equal(runtime.signalBarrier({ barrierId: quorum.id, actor: 'C' }).status, 'released');
});

check('event log is ordered and describes every lifecycle', () => {
    const events = runtime.eventLog();
    assert.ok(events.some(event => event.type === 'message.sent'));
    assert.ok(events.some(event => event.type === 'proposal.resolved'));
    assert.ok(events.some(event => event.type === 'plan.committed'));
    assert.ok(events.some(event => event.type === 'task_lease.acquired'));
    assert.ok(events.some(event => event.type === 'resource_lease.expired'));
    assert.ok(events.some(event => event.type === 'barrier.released'));
    for (let i = 1; i < events.length; i++) assert.equal(events[i].sequence, events[i - 1].sequence + 1);
});

console.log(JSON.stringify({ ok: true, checks, events: runtime.eventLog().length }));
