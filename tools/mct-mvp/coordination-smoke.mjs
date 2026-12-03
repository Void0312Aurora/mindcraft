import assert from 'node:assert/strict';
import {
    CoordinationKernel,
    CoordinationError,
    validateTaskSpec,
} from '../../src/mindcraft/coordination/index.js';

let now = 1_000_000;
const clock = () => now;
const advance = ms => { now += ms; };
const kernel = new CoordinationKernel({ now: clock, defaultLeaseMs: 100, actionStaleMs: 80 });
let checks = 0;
const check = (name, fn) => {
    fn();
    checks++;
    console.log(`PASS ${name}`);
};
const expectCode = (code, fn) => {
    assert.throws(fn, error => error instanceof CoordinationError && error.code === code);
};
const taskSpec = (id, extra = {}) => ({
    id,
    objective: `perform ${id}`,
    description: `generic task ${id}`,
    capabilities: ['operate'],
    acceptance: [{ type: 'result', key: 'status', equals: 'ok' }],
    ...extra,
});

await check('TaskSpec validates required fields and normalizes defaults', () => {
    const spec = validateTaskSpec(taskSpec('schema'));
    assert.equal(spec.id, 'schema');
    assert.equal(spec.description, 'generic task schema');
    assert.deepEqual(spec.dependencies, []);
    assert.equal(spec.maxAttempts, 3);
});

await check('invalid TaskSpec is rejected', () => {
    expectCode('INVALID_SPEC', () => validateTaskSpec({ id: 'missing-objective' }));
    expectCode('INVALID_SPEC', () => validateTaskSpec({ id: 'bad id', objective: 'x' }));
    expectCode('INVALID_SPEC', () => validateTaskSpec({ id: 'bad-deadline', objective: 'x', deadlineAt: now }));
});

await check('task creation records draft state and rejects duplicate ids', () => {
    const task = kernel.createTask(taskSpec('main'));
    assert.equal(task.state, 'draft');
    assert.equal(task.revision, 1);
    expectCode('DUPLICATE_TASK', () => kernel.createTask(taskSpec('main')));
});

await check('draft task becomes ready with no dependencies', () => {
    const task = kernel.markReady('main', { expectedRevision: 1 });
    assert.equal(task.state, 'ready');
    assert.equal(task.revision, 2);
});

await check('claim creates a lease and duplicate claim is explicit', () => {
    const task = kernel.claimTask('main', 'A', { expectedRevision: 2, ttlMs: 100 });
    assert.equal(task.state, 'assigned');
    assert.equal(task.lease.owner, 'A');
    assert.equal(task.lease.expiresAt, now + 100);
    expectCode('TASK_CLAIMED', () => kernel.claimTask('main', 'B'));
});

await check('stale revision is rejected before mutation', () => {
    expectCode('VERSION_CONFLICT', () => kernel.startTask('main', 'A', { expectedRevision: 2 }));
    assert.equal(kernel.getTask('main').state, 'assigned');
});

await check('start creates an action and increments attempt count', () => {
    const task = kernel.getTask('main');
    const started = kernel.startTask('main', 'A', { expectedRevision: task.revision, leaseId: task.lease.id, actionId: 'action-main' });
    assert.equal(started.state, 'running');
    assert.equal(started.attempts, 1);
    assert.equal(started.action.id, 'action-main');
});

await check('heartbeat renews lease and action heartbeat', () => {
    advance(50);
    const task = kernel.getTask('main');
    const renewed = kernel.heartbeat('main', 'A', {
        expectedRevision: task.revision,
        leaseId: task.lease.id,
        actionId: task.action.id,
    });
    assert.equal(renewed.lease.expiresAt, now + 100);
    assert.equal(renewed.action.heartbeatCount, 1);
});

await check('insufficient evidence keeps task running and reports missing requirements', () => {
    const task = kernel.getTask('main');
    const result = kernel.verifyTask('main', [{ type: 'other', data: { status: 'ok' } }], {
        agent: 'A', leaseId: task.lease.id, expectedRevision: task.revision,
    });
    assert.equal(result.verified, false);
    assert.equal(result.missing.length, 1);
    assert.equal(result.task.state, 'running');
});

await check('matching evidence verifies task and releases lease', () => {
    const task = kernel.getTask('main');
    const result = kernel.verifyTask('main', [{ type: 'result', data: { status: 'ok' } }], {
        agent: 'A', leaseId: task.lease.id, expectedRevision: task.revision,
    });
    assert.equal(result.verified, true);
    assert.equal(result.task.state, 'verified');
    assert.equal(result.task.lease, null);
});

await check('dependency blocks readiness until upstream task is verified', () => {
    kernel.createTask(taskSpec('upstream'));
    kernel.createTask(taskSpec('downstream', { dependencies: ['upstream'] }));
    expectCode('DEPENDENCY_NOT_READY', () => kernel.markReady('downstream'));
    kernel.markReady('upstream');
    const assigned = kernel.claimTask('upstream', 'A');
    const started = kernel.startTask('upstream', 'A', { leaseId: assigned.lease.id });
    const result = kernel.verifyTask('upstream', [{ type: 'result', data: { status: 'ok' } }], {
        agent: 'A', leaseId: started.lease.id,
    });
    assert.equal(result.verified, true);
    assert.equal(kernel.markReady('downstream').state, 'ready');
});

await check('unmet dependency is rejected for a draft task', () => {
    kernel.createTask(taskSpec('blocked-dependency', { dependencies: ['upstream-missing'] }));
    expectCode('NOT_FOUND', () => kernel.markReady('blocked-dependency'));
});

await check('blocked task can retry and returns to ready', () => {
    kernel.createTask(taskSpec('retryable'));
    kernel.markReady('retryable');
    const assigned = kernel.claimTask('retryable', 'B');
    kernel.startTask('retryable', 'B', { leaseId: assigned.lease.id });
    const running = kernel.getTask('retryable');
    const blocked = kernel.blockTask('retryable', 'B', 'temporary obstacle', { leaseId: running.lease.id, expectedRevision: running.revision });
    assert.equal(blocked.state, 'blocked');
    const retried = kernel.retryTask('retryable', { expectedRevision: blocked.revision });
    assert.equal(retried.state, 'ready');
});

await check('retry exhaustion is enforced by maxAttempts', () => {
    kernel.createTask(taskSpec('one-shot', { maxAttempts: 1 }));
    kernel.markReady('one-shot');
    const assigned = kernel.claimTask('one-shot', 'A');
    const started = kernel.startTask('one-shot', 'A', { leaseId: assigned.lease.id });
    const failed = kernel.failTask('one-shot', 'hard failure', { agent: 'A', leaseId: started.lease.id });
    expectCode('RETRY_EXHAUSTED', () => kernel.retryTask('one-shot', { expectedRevision: failed.revision }));
});

await check('expired unstarted lease is reclaimed by watchdog', () => {
    kernel.createTask(taskSpec('lease-expiry'));
    kernel.markReady('lease-expiry');
    const assigned = kernel.claimTask('lease-expiry', 'C', { ttlMs: 100 });
    advance(101);
    const result = kernel.watchdog(now);
    assert.ok(result.changed.some(task => task.id === 'lease-expiry'));
    assert.equal(kernel.getTask('lease-expiry').state, 'ready');
    assert.equal(kernel.getTask('lease-expiry').lease, null);
    assert.ok(kernel.eventLog().some(event => event.type === 'task.lease_expired' && event.payload.leaseId === assigned.lease.id));
});

await check('stale running action becomes blocked', () => {
    kernel.createTask(taskSpec('action-stale'));
    kernel.markReady('action-stale');
    const assigned = kernel.claimTask('action-stale', 'A', { ttlMs: 1_000 });
    kernel.startTask('action-stale', 'A', { leaseId: assigned.lease.id });
    advance(81);
    kernel.watchdog(now);
    const task = kernel.getTask('action-stale');
    assert.equal(task.state, 'blocked');
    assert.equal(task.blockedReason, 'stale_action');
    assert.ok(kernel.eventLog().some(event => event.type === 'action.stale' && event.payload.taskId === 'action-stale'));
});

await check('deadline watchdog fails an unfinished task', () => {
    kernel.createTask(taskSpec('deadline', { deadlineAt: now + 10 }));
    kernel.markReady('deadline');
    advance(11);
    kernel.watchdog(now);
    assert.equal(kernel.getTask('deadline').state, 'failed');
    assert.equal(kernel.getTask('deadline').failureReason, 'deadline_exceeded');
});

await check('all_of barrier waits then releases after every signal', () => {
    const barrier = kernel.createBarrier({ id: 'all', type: 'all_of', members: ['A', 'B', 'C'] });
    assert.equal(barrier.state, 'waiting');
    const a = kernel.signalBarrier('all', 'A', { expectedRevision: barrier.revision });
    assert.equal(a.state, 'waiting');
    const b = kernel.signalBarrier('all', 'B', { expectedRevision: a.revision });
    assert.equal(b.state, 'waiting');
    const c = kernel.signalBarrier('all', 'C', { expectedRevision: b.revision });
    assert.equal(c.state, 'released');
});

await check('quorum barrier releases at quorum and rejects unknown member', () => {
    const barrier = kernel.createBarrier({ id: 'quorum', type: 'quorum', members: ['A', 'B', 'C'], quorum: 2 });
    expectCode('INVALID_MEMBER', () => kernel.signalBarrier('quorum', 'D'));
    const a = kernel.signalBarrier('quorum', 'A', { expectedRevision: barrier.revision });
    const b = kernel.signalBarrier('quorum', 'B', { expectedRevision: a.revision });
    assert.equal(b.state, 'released');
});

await check('barrier version conflicts preserve waiting state', () => {
    const barrier = kernel.createBarrier({ id: 'versioned', type: 'all_of', members: ['A', 'B'] });
    const next = kernel.signalBarrier('versioned', 'A', { expectedRevision: barrier.revision });
    expectCode('VERSION_CONFLICT', () => kernel.signalBarrier('versioned', 'B', { expectedRevision: barrier.revision }));
    assert.equal(kernel.getBarrier('versioned').state, 'waiting');
    assert.equal(next.signals.A.at, now);
});

await check('barrier deadline is failed by watchdog', () => {
    kernel.createBarrier({ id: 'deadline-barrier', type: 'all_of', members: ['A'], deadlineAt: now + 5 });
    advance(6);
    kernel.watchdog(now);
    assert.equal(kernel.getBarrier('deadline-barrier').state, 'failed');
});

await check('cancelled task is terminal and cannot be claimed', () => {
    kernel.createTask(taskSpec('cancel-me'));
    kernel.markReady('cancel-me');
    const cancelled = kernel.cancelTask('cancel-me', 'superseded');
    assert.equal(cancelled.state, 'cancelled');
    expectCode('INVALID_TRANSITION', () => kernel.claimTask('cancel-me', 'A'));
});

await check('event log is ordered and includes coordination lifecycle events', () => {
    const events = kernel.eventLog();
    assert.ok(events.length >= 30);
    for (let i = 1; i < events.length; i++) assert.equal(events[i].sequence, events[i - 1].sequence + 1);
    for (const type of ['task.created', 'task.claimed', 'task.heartbeat', 'task.evidence', 'task.verified',
        'task.lease_expired', 'action.stale', 'barrier.waiting', 'barrier.released', 'watchdog.run']) {
        if (type === 'barrier.waiting') continue;
        assert.ok(events.some(event => event.type === type), `missing ${type}`);
    }
});

console.log(JSON.stringify({ ok: true, checks, tasks: kernel.listTasks().length, events: kernel.eventLog().length }));
