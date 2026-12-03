import assert from 'node:assert/strict';
import {
    CapabilityDriverBridge,
    CAPABILITY_DRIVER_METADATA,
} from '../../src/mct/adapters/minecraft/capability-drivers.js';

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

const calls = [];
const events = [];
const navigationWork = deferred();
const cancelCalls = [];
const drivers = {
    navigation: {
        navigate: async (input, context) => {
            calls.push(['navigate', input]);
            assert.ok(context.signal instanceof AbortSignal);
            return navigationWork.promise;
        },
        cancel: async (input, context) => {
            cancelCalls.push({ group: 'navigation', input, reason: context.reason });
            assert.equal(context.reason, 'pause_requested');
            assert.ok(context.signal.aborted);
        },
    },
    resource: {
        collect: async input => {
            calls.push(['collect', input]);
            return { item: input.item, count: 2 };
        },
    },
    world: {
        place: async input => {
            calls.push(['place', input]);
            return { block: input.block, placed: true };
        },
        wait: async () => new Promise(() => {}),
    },
    share: {
        share: async input => {
            calls.push(['share', input]);
            return { recipient: input.recipient, delivered: true };
        },
    },
};

const bridge = new CapabilityDriverBridge({
    drivers,
    executorOptions: { defaultTimeoutMs: 100, heartbeatMs: 0 },
});
bridge.subscribe(event => events.push(event));
assert.equal(bridge.getCapabilityMetadata('navigate').group, 'navigation');
assert.equal(bridge.getCapabilityMetadata('collect').group, 'resource');
assert.equal(bridge.available('navigate'), true);
assert.equal(bridge.available('collect'), true);
assert.equal(bridge.available('fight'), false);
assert.deepEqual(Object.keys(CAPABILITY_DRIVER_METADATA).length, 13);
assert.equal(bridge.getCapabilityMetadata('dig').group, 'resource');

bridge.setEpoch({ generation: 1, revision: 1 });
const navigation = bridge.execute({
    actionId: 'action:navigate',
    capability: 'navigate',
    input: { target: { x: 3, y: 64, z: -2 } },
    generation: 1,
    revision: 1,
});
await Promise.resolve();
assert.equal(bridge.activeAction.actionId, 'action:navigate');
const busy = await bridge.execute({
    actionId: 'action:busy',
    capability: 'collect',
    input: { item: 'oak_log' },
    generation: 1,
    revision: 1,
});
assert.equal(busy.status, 'rejected');
assert.equal(busy.error.code, 'ACTION_ACTIVE');
const cancelled = bridge.cancel({ actionId: 'action:navigate', reason: 'pause_requested' });
assert.equal(cancelled.status, 'cancelled');
assert.equal(cancelCalls.length, 1);
navigationWork.resolve({ arrived: false });
assert.equal(await navigation, cancelled);

bridge.setEpoch({ generation: 1, revision: 2 });
const collected = await bridge.execute({
    actionId: 'action:collect',
    capability: 'collect',
    input: { item: 'oak_log' },
    generation: 1,
    revision: 2,
});
assert.equal(collected.status, 'succeeded');
assert.deepEqual(collected.result, { item: 'oak_log', count: 2 });

bridge.setEpoch({ generation: 1, revision: 3 });
const placed = await bridge.execute({
    actionId: 'action:place',
    capability: 'place',
    input: { block: 'oak_planks', position: { x: 2, y: 65, z: -2 } },
    generation: 1,
    revision: 3,
});
assert.equal(placed.status, 'succeeded');

bridge.setEpoch({ generation: 1, revision: 4 });
const shared = await bridge.execute({
    actionId: 'action:share',
    capability: 'share',
    input: { recipient: 'agent:2', item: 'oak_log', count: 1 },
    generation: 1,
    revision: 4,
});
assert.equal(shared.status, 'succeeded');
assert.equal(shared.result.delivered, true);

bridge.setEpoch({ generation: 1, revision: 5 });
const timedOut = await bridge.execute({
    actionId: 'action:wait-timeout',
    capability: 'wait',
    input: { durationMs: 50 },
    generation: 1,
    revision: 5,
    timeoutMs: 8,
    heartbeatMs: 2,
});
assert.equal(timedOut.status, 'timed_out');
assert.equal(timedOut.error.code, 'ACTION_TIMEOUT');
assert.ok(events.some(event => event.type === 'action.heartbeat'), 'heartbeat should pass through bridge');

const missing = await bridge.execute({
    actionId: 'action:fight-missing',
    capability: 'fight',
    input: { target: 'zombie' },
    generation: 1,
    revision: 6,
});
assert.equal(missing.status, 'rejected');
assert.equal(missing.error.code, 'DRIVER_MISSING');
assert.match(missing.error.message, /driver missing/);
assert.ok(calls.some(([name]) => name === 'navigate'));
assert.ok(calls.some(([name]) => name === 'collect'));
assert.ok(calls.some(([name]) => name === 'place'));
assert.ok(calls.some(([name]) => name === 'share'));
assert.ok(events.some(event => event.type === 'action.started'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'cancelled'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'rejected'));

console.log(JSON.stringify({
    ok: true,
    calls,
    cancelCalls,
    resultStatuses: events.filter(event => event.type === 'action.result').map(event => event.payload.status),
    missingCapability: missing.capability,
}));
