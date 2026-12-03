import assert from 'node:assert/strict';
import {
    CollaborationRuntime,
} from '../../src/mct/collaboration/index.js';
import {
    createAction,
    createEvent,
    createEvidence,
    createIntent,
    createPlan,
    createTask,
    createVerification,
    isAction,
    isEvidence,
    isEvent,
    isIntent,
    isPlan,
    isTask,
    isVerification,
} from '../../src/mct/core/index.js';

// This smoke keeps the two layers explicit: core contracts are the immutable
// domain objects, while CollaborationRuntime owns shared coordination state.
// The integration boundary is IDs and causally ordered events, not an adapter
// to any legacy coordination implementation.
let now = 2_000_000;
const runtime = new CollaborationRuntime({
    now: () => now,
    members: ['agent:a', 'agent:b'],
    defaultTaskLeaseMs: 250,
});
const coreEvents = [];
const emit = (type, payload, parentIds = []) => {
    const event = createEvent(type, payload, {
        id: `event:${coreEvents.length + 1}`,
        source: 'core-collaboration-integration-smoke',
        at: now,
        parentIds,
    });
    coreEvents.push(event);
    return event;
};
const check = (name, fn) => {
    fn();
    console.log(`PASS ${name}`);
};

const intent = createIntent({
    id: 'intent:1',
    goal: 'collect oak logs for shelter',
    priority: 3,
    status: 'active',
    createdAt: now,
});
assert.ok(isIntent(intent));
emit('intent.created', { intentId: intent.id });

const coreTask = createTask({
    id: 'task:1',
    objective: 'collect 3 oak logs',
    state: 'ready',
    acceptance: [{ type: 'inventory', key: 'oak_log', min: 3 }],
});
const corePlan = createPlan({
    id: 'plan:1',
    intentId: intent.id,
    objective: intent.goal,
    taskIds: [coreTask.id],
    status: 'ready',
});
assert.ok(isTask(coreTask));
assert.ok(isPlan(corePlan));
emit('plan.created', { planId: corePlan.id, intentId: intent.id }, [intent.id]);
emit('task.created', { taskId: coreTask.id, planId: corePlan.id }, [corePlan.id]);

const sharedPlan = runtime.createPlan({
    id: corePlan.id,
    creator: 'agent:a',
    objective: corePlan.objective,
    members: ['agent:a', 'agent:b'],
    tasks: [{
        id: coreTask.id,
        description: coreTask.objective,
        assignee: 'agent:a',
        metadata: { coreId: coreTask.id, acceptance: coreTask.acceptance },
    }],
});
assert.equal(sharedPlan.id, corePlan.id);
assert.equal(sharedPlan.tasks[0].id, coreTask.id);
assert.equal(runtime.eventLog().at(-1).type, 'plan.created');

runtime.commitPlan({ planId: corePlan.id, actor: 'agent:a' });
runtime.commitPlan({ planId: corePlan.id, actor: 'agent:b' });
runtime.commitTask({ planId: corePlan.id, taskId: coreTask.id, actor: 'agent:a', note: 'ready to collect' });
const taskCommitEvent = runtime.eventLog().at(-1);
emit('task.state_changed', { taskId: coreTask.id, state: 'committed' }, [taskCommitEvent.type]);

const lease = runtime.acquireTaskLease({
    planId: corePlan.id,
    taskId: coreTask.id,
    owner: 'agent:a',
});
assert.equal(lease.taskId, coreTask.id);
assert.equal(lease.owner, 'agent:a');
const leaseEvent = runtime.eventLog().at(-1);
assert.equal(leaseEvent.type, 'task_lease.acquired');

const action = createAction({
    id: 'action:1',
    taskId: coreTask.id,
    kind: 'collect',
    input: { item: 'oak_log', count: 3 },
    status: 'running',
    startedAt: now,
});
assert.ok(isAction(action));
const actionEvent = emit('action.started', {
    actionId: action.id,
    taskId: action.taskId,
    leaseId: lease.id,
}, [coreTask.id]);

now += 50;
const completedAction = createAction({
    ...action,
    status: 'succeeded',
    endedAt: now,
    result: { item: 'oak_log', count: 3 },
});
assert.ok(isAction(completedAction));
const evidence = createEvidence({
    id: 'evidence:1',
    type: 'inventory',
    subjectId: coreTask.id,
    data: { oak_log: 3 },
    source: completedAction.id,
    observedAt: now,
});
assert.ok(isEvidence(evidence));
const evidenceEvent = emit('evidence.recorded', {
    evidenceId: evidence.id,
    actionId: completedAction.id,
}, [actionEvent.id]);

const verification = createVerification({
    id: 'verification:1',
    targetId: coreTask.id,
    status: 'passed',
    evidenceIds: [evidence.id],
    checkedAt: now,
    details: { criterion: 'inventory.oak_log >= 3' },
});
assert.ok(isVerification(verification));
const verificationEvent = emit('verification.completed', {
    verificationId: verification.id,
    targetId: verification.targetId,
    status: verification.status,
}, [evidenceEvent.id]);

check('core and collaboration Plan→Task IDs align', () => {
    assert.equal(sharedPlan.id, corePlan.id);
    assert.deepEqual(sharedPlan.taskIds, [coreTask.id]);
    assert.equal(runtime.getTask(coreTask.id, { planId: corePlan.id }).id, coreTask.id);
});

check('Plan→Task→Lease chain is represented in shared collaboration state', () => {
    const sharedTask = runtime.getTask(coreTask.id, { planId: corePlan.id });
    assert.equal(sharedTask.status, 'assigned');
    assert.equal(sharedTask.lease.id, lease.id);
    assert.equal(runtime.eventLog().filter(event => event.payload.planId === corePlan.id).length >= 4, true);
});

check('Lease→Action intent→Evidence→Verification causal chain is valid', () => {
    assert.equal(action.taskId, lease.taskId);
    assert.equal(evidence.source, completedAction.id);
    assert.deepEqual(verification.evidenceIds, [evidence.id]);
    assert.equal(verification.status, 'passed');
    assert.equal(verificationEvent.parentIds[0], evidenceEvent.id);
    assert.equal(coreEvents.at(-1).type, 'verification.completed');
});

check('core events and collaboration events remain ordered and inspectable', () => {
    for (let i = 1; i < coreEvents.length; i++) assert.equal(coreEvents[i].at >= coreEvents[i - 1].at, true);
    const collaborationEvents = runtime.eventLog();
    for (let i = 1; i < collaborationEvents.length; i++) {
        assert.equal(collaborationEvents[i].sequence, collaborationEvents[i - 1].sequence + 1);
    }
    assert.ok(collaborationEvents.some(event => event.type === 'plan.committed'));
    assert.ok(collaborationEvents.some(event => event.type === 'task.commitment.accepted'));
    assert.ok(collaborationEvents.some(event => event.type === 'task_lease.acquired'));
    assert.ok(coreEvents.every(isEvent));
});

// Keep the unused action event visible to make the causal chain auditable.
assert.equal(actionEvent.payload.leaseId, lease.id);
console.log(JSON.stringify({
    ok: true,
    checks: 4,
    coreEvents: coreEvents.length,
    collaborationEvents: runtime.eventLog().length,
    ids: { plan: corePlan.id, task: coreTask.id, lease: lease.id, action: action.id, evidence: evidence.id, verification: verification.id },
}));
