import assert from 'node:assert/strict';
import {
    ContractError,
    createAction,
    createBelief,
    createDecision,
    createEvent,
    createEvidence,
    createId,
    createIntent,
    createObservation,
    createPlan,
    createTask,
    createVerification,
    isAction,
    isBelief,
    isDecision,
    isEvent,
    isEvidence,
    isIntent,
    isObservation,
    isPlan,
    isTask,
    isVerification,
    validateId,
} from '../../src/mct/core/index.js';

const ids = {
    observation: 'observation:1',
    belief: 'belief:1',
    intent: 'intent:1',
    decision: 'decision:1',
    plan: 'plan:1',
    task: 'task:1',
    action: 'action:1',
    evidence: 'evidence:1',
    verification: 'verification:1',
};

const observation = createObservation({
    id: ids.observation,
    kind: 'world.block',
    subjectId: 'player:1',
    value: { block: 'oak_log', count: 3 },
    confidence: 0.9,
    source: 'sensor',
    observedAt: 100,
});
assert.equal(observation.value.count, 3);
assert.ok(isObservation(observation));

const belief = createBelief({
    id: ids.belief,
    proposition: 'oak logs are available',
    confidence: 0.8,
    observationIds: [observation.id],
});
assert.ok(isBelief(belief));

const intent = createIntent({ id: ids.intent, goal: 'collect wood', priority: 5 });
const decision = createDecision({ id: ids.decision, intentId: intent.id, choice: { route: 'north' }, evidenceIds: [observation.id] });
assert.ok(isIntent(intent));
assert.ok(isDecision(decision));

const task = createTask({ id: ids.task, objective: 'collect 3 oak logs', state: 'ready', acceptance: [{ type: 'inventory', key: 'oak_log', min: 3 }] });
const plan = createPlan({ id: ids.plan, intentId: intent.id, objective: intent.goal, taskIds: [task.id], status: 'ready' });
assert.ok(isTask(task));
assert.ok(isPlan(plan));

const action = createAction({ id: ids.action, taskId: task.id, kind: 'collect', input: { item: 'oak_log' }, status: 'succeeded', result: { count: 3 } });
const evidence = createEvidence({ id: ids.evidence, type: 'inventory', subjectId: task.id, data: { oak_log: 3 } });
const verification = createVerification({ id: ids.verification, targetId: task.id, status: 'passed', evidenceIds: [evidence.id] });
assert.ok(isAction(action));
assert.ok(isEvidence(evidence));
assert.ok(isVerification(verification));

const event = createEvent('evidence.recorded', { evidenceId: evidence.id }, { id: 'event:1', source: 'smoke', at: 101, parentIds: [ids.action] });
assert.equal(event.kind, 'evidence.recorded');
assert.equal(event.payload.evidenceId, evidence.id);
assert.ok(isEvent(event));

assert.match(createId('smoke', '1'), /^smoke:1$/);
assert.equal(validateId('custom.id:1'), 'custom.id:1');
assert.throws(() => createTask({ id: 'bad id', objective: 'x' }), ContractError);
assert.throws(() => createObservation({ id: 'observation:2', kind: 'x', confidence: 2 }), ContractError);
assert.equal(isVerification({ targetId: 'task:1' }), false);

console.log(JSON.stringify({ ok: true, contracts: 9, event: event.type }));
