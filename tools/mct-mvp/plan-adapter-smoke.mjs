import assert from 'node:assert/strict';
import { CoordinationKernel, PlanCoordinationAdapter } from '../../src/mindcraft/coordination/index.js';

let now = 1_700_000_000_000;
const kernel = new CoordinationKernel({ now: () => now, defaultLeaseMs: 1000, actionStaleMs: 2000 });
const adapter = new PlanCoordinationAdapter({ kernel, leaseMs: 5000 });
const base = {
    id: 'plan-1', revision: 1, kind: 'work', status: 'draft', meet_after_seconds: 60,
    tasks: [{ id: 'task-1', description: 'Collect wood', min_agents: 1, claims: ['A'] }],
    members: ['A', 'B'], reports: {},
};
const check = (name, fn) => { fn(); console.log(`PASS ${name}`); };

check('draft PlanBook task is mirrored without an active lease', () => {
    const result = adapter.sync(base);
    assert.equal(result.tasks.length, 1);
    assert.equal(result.tasks[0].id, 'plan-1.r1:task-1');
    assert.equal(result.tasks[0].state, 'draft');
    assert.equal(result.tasks[0].metadata.evidence_pending, true);
});

const approved = { ...base, status: 'approved' };
check('approved commitment becomes ready and claimable by the PlanBook claimant', () => {
    const task = adapter.sync(approved).tasks[0];
    assert.equal(task.state, 'assigned');
    assert.equal(task.assignee, 'A');
    assert.equal(task.lease.owner, 'A');
});

let task = kernel.getTask('plan-1.r1:task-1');
check('legacy done report is recorded but does not verify world state', () => {
    const report = adapter.recordPlanReport(approved, approved.tasks[0], 'A', {
        status: 'done', note: 'I collected wood', at: now,
    });
    assert.equal(report.recorded, true);
    assert.equal(report.verified, false);
    assert.ok(report.missing.length > 0);
    task = kernel.getTask(task.id);
    assert.equal(task.state, 'assigned');
    assert.equal(task.evidence[0].type, 'plan_report');
});

check('world evidence verifies the assigned task with the current lease', () => {
    task = kernel.getTask(task.id);
    const result = kernel.verifyTask(task.id, [{ type: 'world_state', data: { task_id: task.id, verified: true } }], {
        agent: 'A', leaseId: task.lease.id, expectedRevision: task.revision,
    });
    assert.equal(result.verified, true);
    assert.equal(result.task.state, 'verified');
});

check('a new PlanBook revision cancels the superseded coordination task', () => {
    const revised = {
        ...approved, revision: 2, status: 'draft',
        tasks: [{ id: 'task-1', description: 'Collect stone', min_agents: 1, claims: [] }],
    };
    const result = adapter.sync(revised);
    assert.equal(kernel.getTask('plan-1.r1:task-1').state, 'verified');
    assert.equal(result.tasks[0].id, 'plan-1.r2:task-1');
    assert.equal(result.tasks[0].state, 'draft');
});

const events = kernel.eventLog();
assert.ok(events.some(event => event.type === 'task.evidence_recorded'));
assert.ok(events.some(event => event.type === 'task.verified'));
console.log(`PASS event log contains evidence-pending and verified transitions (${events.length} events)`);
console.log('plan adapter smoke: 6 checks passed');
