import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';
import { projectObservabilityEvent, projectObservation } from '../../src/mct/transport/observability-projection.js';
import { newAuthority, openTask, worldFixture } from './coordination-fixture.mjs';

// Production Bootstrap -> Host -> Transport snapshot, with saved-real shapes.
// All inputs are local facts/events; this file starts no model, MC, or socket.
const runId = 'run:observatory-projection';
const agentId = 'MCT_LiveLLM';
const authority = newAuthority({ runId, members: [agentId] });
const world = worldFixture({ runId, agentId, state: { position: { x: -64.62, y: 98, z: 33.43 }, dimension: 'overworld', inventory: [] } });
const transport = new MctTransportHost({ runId, authority, members: [agentId] });
const bootstrap = new ProductionBootstrap({ coordinationAuthority: authority, agentId, runId, worldAdapter: world, modelProvider: { generate() { throw new Error('No model request expected'); } }, autoObserveWorld: false });
const launcher = {
    agentId, authority, bootstrap,
    async start() { bootstrap.start(); return { state: 'running' }; },
    subscribe(listener) { return bootstrap.subscribe(listener); },
    snapshot() { return bootstrap.snapshot(); },
    async stop() { bootstrap.stop(); bootstrap.dispose(); },
};
const socketHost = { transport, async listen() { transport.start(); return { host: 'offline', port: 0 }; }, async close() { transport.stop(); }, address() { return { host: 'offline', port: 0 }; } };
const host = new MctProductionHost({ launcher, socketHost });
const rawObservation = { id: 'obs:self:1', kind: 'self_state', agentId, source: 'minecraft', value: { position: { x: -5.5, y: 100, z: 35.5 }, health: 20, food: 19, dimension: 'overworld', inventory: Array(500).fill({ name: 'irrelevant' }) }, observedAt: Date.now(), worldTick: 680205 };
const goal = { id: 'navigation-goal:real', target: { x: -64, y: null, z: 32 }, radius: 4, dimension: 'overworld', objective: 'User destination' };
const path = Array.from({ length: 61 }, (_, index) => ({ x: -5.5 - index, y: index < 58 ? 100 : 98, z: 35.5 - index / 30 }));
const preview = { ok: true, status: 'reachable', range: 2, requested: { x: -64, y: 98, z: 32 }, target: { x: -64, y: 98, z: 32 }, preview: { status: 'reachable', pathfinderStatus: 'success', path, endpoint: path.at(-1), endpointDistance: 1.58 } };
let rawPreview;
function unwrap(event) { let value = event; while (value.payload?.event) value = value.payload.event; return value; }
try {
    await host.start();
    bootstrap.runtime.observe(rawObservation);
    bootstrap.recordDecisionEvent('autonomy.started', { goal, limits: { maxDecisions: 24 } });
    bootstrap.runtime.observe({ id: 'obs:move:2', kind: 'navigation', source: 'minecraft', value: { event: 'move', position: { x: -8.5, y: 100, z: 35.5 }, dimension: 'overworld' }, observedAt: Date.now() });
    rawPreview = bootstrap.recordDecisionEvent('autonomy.preview', { goalId: goal.id, decisionId: 'decision:preview', target: preview.target, result: preview });
    const task = await openTask({ authority, agentId, planId: 'plan:display', taskId: 'task:arrival', acceptance: [{ type: 'world_state', match: { position: world.current.position, dimension: 'overworld' } }] });
    const evidence = await bootstrap.recordWorldEvidence({ taskRef: task.taskRef, requirements: ['position', 'dimension'] });
    const verification = await bootstrap.verifyTask({ taskRef: task.taskRef, leaseId: task.lease.id, fence: task.lease.fence, evidenceIds: evidence.evidence.map(item => item.id) });
    assert.equal(verification.result.verified, true);
    bootstrap.recordDecisionEvent('autonomy.verification', { taskId: 'task:arrival', result: verification.result });
    bootstrap.recordDecisionEvent('autonomy.finished', { status: 'succeeded', goal, verification: verification.result });

    const typedGoal = { id: 'goal:typed-display', objective: 'typed position and resource root', participants: [agentId], acceptance: [{ id: 'arrive', type: 'position', subject: 'each', dimension: 'overworld', target: { x: -64, y: 98, z: 32 }, radius: 2 }, { id: 'stone', type: 'inventory', subject: agentId, dimension: 'overworld', item: 'stone', min: 4 }], constraints: [{ id: 'alive', type: 'health', subject: 'each', dimension: 'overworld', min: 1 }], maxAgeMs: 5000 };
    authority.openGoal(typedGoal);
    bootstrap.recordDecisionEvent('autonomy.goal.started', { goalId: typedGoal.id });
    bootstrap.recordDecisionEvent('autonomy.goal.context', { context: { agentId, goalId: typedGoal.id, goal: typedGoal, self: { position: world.current.position, dimension: 'overworld', health: 20, food: 19, oxygenLevel: 0, airSupply: null, inWater: true, submerged: null }, route: { revision: 3 }, notes: 'private note excluded', history: Array(500).fill({ private: true }) } });
    const typedChoice = { kind: 'navigate', taskRef: { runId, goalId: typedGoal.id, planId: 'plan:display', taskId: 'task:arrival' }, input: { target: preview.target, range: 2, timeoutMs: 3000 } };
    bootstrap.recordDecisionEvent('autonomy.goal.decision', { decision: { id: 'decision:typed', intentId: 'intent:typed', choice: typedChoice } });
    bootstrap.recordDecisionEvent('autonomy.goal.preview', { goalId: typedGoal.id, result: preview });
    bootstrap.recordDecisionEvent('autonomy.goal.verification', { goalId: typedGoal.id, result: { id: 'root-proof:1', goalId: typedGoal.id, status: 'verified', truth: 'true', verified: true, acceptance: typedGoal.acceptance, constraints: typedGoal.constraints } });
    bootstrap.recordDecisionEvent('autonomy.goal.finished', { goalId: typedGoal.id, status: 'succeeded' });
    transport.publish(projectObservabilityEvent({ id: 'host-final:1', runId, type: 'autonomy.goal.group.finished', payload: { goalId: typedGoal.id, participants: [agentId], status: 'succeeded', verification: { goalId: typedGoal.id, status: 'verified', verified: true } } }));

    const snapshot = transport.snapshot({ after: 0 });
    const flat = snapshot.events.map(unwrap);
    const self = flat.find(event => event.type === 'observation.recorded').payload.observation;
    assert.equal(self.value.health, 20);
    assert.equal(self.value.food, 19);
    assert.deepEqual(self.value.position, rawObservation.value.position);
    assert.equal(self.value.dimension, 'overworld');
    assert.equal(self.value.inventory, undefined);
    const wirePreview = flat.find(event => event.type === 'autonomy.preview').payload;
    assert.equal(wirePreview.goalId, goal.id);
    assert.deepEqual(wirePreview.result.preview.path, path);
    const wireGoal = flat.find(event => event.type === 'autonomy.started').payload.goal;
    assert.equal(wireGoal.target.y, null);
    assert.equal(wireGoal.radius, 4);
    const wireEvidence = flat.find(event => event.type === 'evidence.recorded').payload.evidence;
    assert.equal(wireEvidence.trust, 'observed');
    assert.equal(wireEvidence.independent, true);
    assert.deepEqual(wireEvidence.payload.position, world.current.position);
    assert.equal(wireEvidence.payload.dimension, 'overworld');
    const wireVerification = flat.find(event => event.type === 'verification.completed').payload;
    assert.equal(wireVerification.result.status, 'verified');
    assert.equal(wireVerification.result.verified, true);
    assert.deepEqual(wireVerification.result.evidenceIds, evidence.evidence.map(item => item.id));
    assert.equal(flat.find(event => event.type === 'autonomy.finished').payload.verification.status, 'verified');
    assert.equal(JSON.stringify(snapshot).includes('[truncated]'), false);
    assert.equal(rawPreview.payload.result.preview.path.length, 61, 'raw event remains complete');
    assert.equal(bootstrap.events.find(event => event.id === rawPreview.id).payload.result.preview.path.length, 61);
    assert.equal(rawObservation.value.inventory.length, 500, 'observation source remains complete');
    const latest = [...snapshot.events].reverse().find(event => event.payload.state)?.payload.state;
    assert.equal(latest.latestHealth, 20);
    assert.equal(latest.latestFood, 19);
    assert.deepEqual(latest.latestPosition, { x: -8.5, y: 100, z: 35.5 });
    const death = projectObservation({ kind: 'world_event', payload: { event: 'death', health: 0, food: 0, dimension: 'overworld', position: { x: 1, y: 2, z: 3 } } });
    assert.equal(death.value.health, 0);
    assert.equal(death.value.food, 0);
    const oversizedPath = Array.from({ length: 600 }, (_, x) => ({ x, y: 64, z: 0 }));
    const bounded = projectObservabilityEvent({ type: 'autonomy.preview', payload: { result: { preview: { status: 'reachable', path: oversizedPath } } } });
    assert.equal(bounded.payload.result.preview.path.length, 512);
    assert.equal(bounded.payload.result.preview.pathPointCount, 600);
    assert.equal(bounded.payload.result.preview.pathTruncated, true);
    const typedContext = flat.find(event => event.type === 'autonomy.goal.context').payload.context;
    assert.deepEqual(typedContext.goal, typedGoal);
    assert.equal(typedContext.goal.target, undefined, 'typed root is not collapsed to a guessed navigation target');
    assert.equal(typedContext.notes, undefined); assert.equal(typedContext.history, undefined);
    assert.equal(typedContext.self.oxygenLevel, 0); assert.equal(typedContext.self.airSupply, null); assert.equal(typedContext.self.submerged, null);
    const wireChoice = flat.find(event => event.type === 'autonomy.goal.decision').payload.decision.choice;
    assert.deepEqual(wireChoice.taskRef, typedChoice.taskRef); assert.deepEqual(wireChoice.input, typedChoice.input);
    assert.deepEqual(flat.find(event => event.type === 'autonomy.goal.preview').payload.result.preview.path, path);
    assert.deepEqual(flat.find(event => event.type === 'autonomy.goal.group.finished').payload.participants, [agentId]);
    assert.equal(flat.find(event => event.type === 'autonomy.goal.verification').payload.result.goalId, typedGoal.id);
    const lifeProjection = projectObservabilityEvent({ type: 'bootstrap.life_changed', payload: { life: { lifeEpoch: 4, phase: 'respawning', deathCount: 2, respawnCount: 2, eventSequence: 4, lastDeath: { sequence: 3, kind: 'death', health: 0 }, lastRespawn: { sequence: 4, kind: 'respawn' }, recentEvents: [{ sequence: 4, kind: 'respawn' }] }, event: { kind: 'respawn', sequence: 4 } } });
    assert.equal(lifeProjection.payload.life.deathCount, 2); assert.equal(lifeProjection.payload.life.phase, 'respawning'); assert.equal(lifeProjection.payload.event.kind, 'respawn');

    // Replay the exact saved-real autonomy events when available. Artifacts are
    // optional for a clean checkout; the same real shapes are asserted above.
    let replayed = 0, realPathPoints = null;
    try {
        const real = (await readFile('run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/autonomy-1794124220054.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
        for (const input of real) {
            const before = JSON.stringify(input);
            const output = projectObservabilityEvent(input);
            assert.equal(JSON.stringify(input), before);
            assert.equal(JSON.stringify(output).includes('[truncated]'), false);
            if (input.type === 'autonomy.preview' && input.payload.result.preview?.path) {
                assert.deepEqual(output.payload.result.preview.path, input.payload.result.preview.path);
                realPathPoints = output.payload.result.preview.path.length;
            }
            if (input.type === 'autonomy.verification') assert.equal(output.payload.result.status, input.payload.result.status);
            replayed++;
        }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const folder = await mkdtemp(join(tmpdir(), 'mct-observatory-projection-'));
    const fixturePath = join(folder, 'snapshot.json');
    await writeFile(fixturePath, JSON.stringify(snapshot));
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, readOnly: true, events: snapshot.events.length, pathPoints: wirePreview.result.preview.path.length, realEventsReplayed: replayed, realPathPoints, fixturePath, bodyActions: 0 }));
} finally { await host.stop('smoke_complete'); }
