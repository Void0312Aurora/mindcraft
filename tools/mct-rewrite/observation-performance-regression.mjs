import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { ActionExecutor } from '../../src/mct/adapters/minecraft/action-executor.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';

// Pure offline benchmark. Real Bootstrap/MctAgentRuntime/ObservationStore and
// authority, fake push-only world; no whole-runtime injection or body dispatch.
let clock = 0;
const adapter = {
    listener: null,
    snapshot() { return []; },
    subscribe(listener) { this.listener = listener; return { unsubscribe: () => { this.listener = null; } }; },
    emit(observation) { this.listener?.(observation); },
};
const authority = new CoordinationAuthorityService({ runId: 'run:observation-performance', members: ['perf-agent'], now: () => ++clock });
const executor = new ActionExecutor({ now: () => ++clock, drivers: { wait: async () => { throw new Error('Benchmark must not dispatch a body action'); } } });
const bootstrap = new ProductionBootstrap({
    agentId: 'perf-agent',
    runId: authority.runId,
    coordinationAuthority: authority,
    now: () => ++clock,
    actionExecutor: executor,
    modelProvider: { async generate() { throw new Error('Benchmark must not request a model'); } },
    worldAdapter: adapter,
    observationIntervalMs: 0,
});
const projected = [];
bootstrap.subscribe((event, state) => projected.push({ event, state }));
bootstrap.start();
try {
    const count = 1200;
    const started = performance.now();
    for (let index = 0; index < count; index += 1) {
        adapter.emit({ id: `observation:move:${index}`, kind: 'navigation', type: 'navigation', payload: { event: 'move', position: { x: -index, y: 64 + (index % 3), z: 32 } }, observedAt: ++clock, source: 'fake-world' });
    }
    const elapsedMs = performance.now() - started;
    adapter.emit({ id: 'observation:health:1', kind: 'world_event', type: 'world_event', payload: { event: 'health_changed', health: 17, food: 14 }, observedAt: ++clock, source: 'fake-world' });
    adapter.emit({ id: 'observation:death:1', kind: 'world_event', type: 'world_event', payload: { event: 'death', health: 0, position: { x: -count, y: 64, z: 32 } }, observedAt: ++clock, source: 'fake-world' });

    assert.ok(projected.length >= count + 2, 'subscriber receives every deterministic observation event');
    const latest = projected.at(-1);
    assert.deepEqual(latest.state.latestPosition, { x: -count, y: 64, z: 32 }, 'latest death position is retained');
    assert.equal(latest.state.latestHealth, 0, 'latest death health is retained');
    assert.equal(latest.state.latestDeath.payload.event, 'death', 'latest death observation is retained');
    assert.equal(latest.state.observationCount, count + 2, 'projection carries count without history');
    const serialized = JSON.stringify(latest);
    assert.ok(serialized.length < 12000, `projected subscriber payload remains bounded (${serialized.length} bytes)`);
    assert.ok(!serialized.includes('observation:move:0'), 'projected event does not carry historical observation IDs');
    assert.ok(!Array.isArray(latest.state.observations), 'projected state has no observation history array');
    assert.ok(elapsedMs < 2000, `move event projection loop stays responsive (${elapsedMs.toFixed(1)}ms)`);

    const full = bootstrap.snapshot();
    assert.equal(full.runtime.observations.size, count + 2, 'explicit snapshot remains full');
    assert.equal(full.runtime.observations.events.length, count + 2, 'explicit snapshot retains observation history');
    assert.equal(bootstrap.runtime.authority, authority);
    assert.equal(full.runtime.collaboration.tasks.length, 0, 'observation benchmark creates no Task');
    assert.equal(authority.actions.size, 0, 'observation benchmark dispatches no action');
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, count, elapsedMs: Number(elapsedMs.toFixed(1)), projectedBytes: serialized.length, fullObservations: full.runtime.observations.size }));
} finally { await bootstrap.stop(); bootstrap.dispose(); }
