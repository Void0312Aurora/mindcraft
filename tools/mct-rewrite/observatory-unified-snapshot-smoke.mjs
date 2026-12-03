import assert from 'node:assert/strict';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { projectObservabilityEvent } from '../../src/mct/transport/observability-projection.js';

const authority = new CoordinationAuthorityService({ runId: 'run:observatory-adapter', members: ['A'] });
const host = new MctTransportHost({ runId: authority.runId, authority, members: ['A'] });
host.start();
host.publish({
    id: 'event:observation',
    type: 'observation.recorded',
    payload: { agentId: 'A', observation: { id: 'observation:1', kind: 'self_state', value: { position: { x: 1, y: 64, z: 2 } } } },
});
const root = { id: 'goal:read-only-root', participants: ['A'], objective: 'hold stone', acceptance: [{ id: 'stone', type: 'inventory', subject: 'A', item: 'stone', min: 1, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 };
authority.openGoal(root);
host.publish(projectObservabilityEvent({ id: 'event:root-context', type: 'autonomy.goal.context', payload: { agentId: 'A', context: { goal: root, goalId: root.id, self: { oxygenLevel: null, airSupply: 0, inWater: null, submerged: false } } } }));
host.publish({
    id: 'event:task',
    type: 'task.verified',
    payload: { agentId: 'A', taskId: 'task:1', status: 'verified', leaseId: null },
});
const snapshot = host.snapshot({ after: 0 });
assert.equal(snapshot.run_id, 'run:observatory-adapter');
assert.ok(snapshot.events.length >= 2);
const observation = snapshot.events.find(event => event.id === 'event:observation');
const task = snapshot.events.find(event => event.id === 'event:task');
assert.ok(observation);
assert.ok(task);
assert.equal(snapshot.events.find(event => event.type === 'goal.opened').payload.goal.contract.id, root.id);
const context = snapshot.events.find(event => event.id === 'event:root-context').payload.context;
assert.deepEqual(context.goal.acceptance, root.acceptance); assert.equal(context.goal.target, undefined);
assert.equal(context.self.oxygenLevel, null); assert.equal(context.self.airSupply, 0); assert.equal(context.self.inWater, null); assert.equal(context.self.submerged, false);
assert.equal(authority.snapshot().tasks.length, 0);
assert.equal(authority.snapshot().verifications.length, 0);
host.stop('fixture_finished');
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, runId: snapshot.run_id, events: snapshot.events.length, endpoint: '/snapshot', readOnly: true }));
