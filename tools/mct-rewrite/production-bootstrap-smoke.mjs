import assert from 'node:assert/strict';
import { ActionExecutor } from '../../src/mct/adapters/minecraft/action-executor.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { createBootstrapFixture, openTask, worldFixture, query, withTimeout, newAuthority, portFor } from './coordination-fixture.mjs';

let now = 1000, executions = 0;
const actionExecutor = new ActionExecutor({ now: () => now, drivers: { wait: async input => { executions++; return { waited: input.ms ?? 1 }; } } });
const worldAdapter = worldFixture({ runId: 'run:bootstrap', agentId: 'agent:1', now: () => now });
const modelProvider = { async generate(request) {
    assert.equal(request.kind, 'decision'); assert.equal(request.schema.type, 'object');
    return { output: JSON.stringify({ intentId: 'intent:wait', choice: { capability: 'wait', input: { ms: 1 } } }), usage: { inputTokens: 4, outputTokens: 8 } };
} };
assert.throws(() => new ProductionBootstrap({ modelProvider, worldAdapter, drivers: { wait: async () => ({}) } }), /coordination port/);
const separateA = newAuthority({ runId: 'run:bootstrap', members: ['agent:1'] });
const separateB = newAuthority({ runId: 'run:bootstrap', members: ['agent:1'] });
assert.throws(() => new ProductionBootstrap({ modelProvider, worldAdapter, actionExecutor, runId: 'run:bootstrap', coordinationAuthority: separateA, coordinationPort: portFor(separateB, 'agent:1') }), /same service/);
const { bootstrap, authority, port } = createBootstrapFixture({ agentId: 'agent:1', runId: 'run:bootstrap', now: () => now, modelProvider, actionExecutor, worldAdapter });
try {
    bootstrap.start();
    const { observations } = await bootstrap.observe({ scope: 'self' });
    assert.equal(observations.length, 1); assert.equal(observations[0].runId, 'run:bootstrap');
    const decision = await bootstrap.decide({ intentIds: ['intent:wait'], intents: [{ id: 'intent:wait', goal: 'wait briefly' }], observations, beliefs: {}, revision: 0 });
    assert.equal(decision.status, 'accepted');
    await assert.rejects(bootstrap.execute(decision), error => error.code === 'TASK_EXECUTION_CONTEXT_REQUIRED');
    assert.equal(executions, 0, 'retired direct execution never reaches a driver');
    const task = await openTask({ authority, agentId: 'agent:1' });
    await assert.rejects(bootstrap.execute(decision, { taskRef: task.taskRef, lease: { ...task.lease, fence: task.lease.fence + 1 } }), error => error.code === 'STALE_FENCE');
    assert.equal(executions, 0);
    const executed = await withTimeout(bootstrap.execute(decision, task));
    assert.equal(executed.status, 'succeeded'); assert.equal(executed.result.status, 'succeeded'); assert.equal(executions, 1);
    const snapshot = bootstrap.snapshot();
    assert.equal(snapshot.runId, 'run:bootstrap'); assert.equal(snapshot.started, true);
    assert.ok(snapshot.runtime.events.length > 0); assert.ok(snapshot.actions.length > 0);
    assert.equal(snapshot.runtime.collaboration.runId, authority.runId);
    assert.equal((await query(port, 'task.get', task.taskRef)).status, 'running', 'Action success alone does not verify Task');
    const reports = authority.snapshot().evidence.items.filter(item => item.kind === 'action_result');
    assert.equal(reports.length, 1); assert.equal(reports[0].independent, false);
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, status: executed.status, executions, events: snapshot.events.length, actions: snapshot.actions.length }));
} finally { bootstrap.dispose(); }
