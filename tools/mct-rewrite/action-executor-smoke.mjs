import assert from 'node:assert/strict';
import { ActionExecutor } from '../../src/mct/adapters/minecraft/action-executor.js';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

const events = [];
const navigateWork = deferred();
const observeWork = deferred();
let cancelCalls = 0;
const drivers = {
    navigate: {
        execute: async (input, context) => {
            assert.equal(input.route, 'north');
            assert.ok(context.signal instanceof AbortSignal);
            return navigateWork.promise;
        },
        cancel: async (input, context) => {
            cancelCalls += 1;
            assert.ok(context.signal.aborted);
            assert.equal(input.route, 'north');
        },
    },
    collect: async input => ({ collected: input.item }),
    observe: async () => observeWork.promise,
    wait: async () => new Promise(() => {}),
    craft: async () => ({ crafted: true }),
};

const executor = new ActionExecutor({
    drivers,
    heartbeatMs: 2,
    defaultTimeoutMs: 40,
    capabilities: {
        craft: {
            driver: 'craft',
            precondition: () => false,
        },
    },
    onEvent: event => events.push(event),
});

const running = executor.execute({
    actionId: 'action:navigate',
    capability: 'navigate',
    input: { route: 'north' },
    generation: 1,
    revision: 1,
});
await Promise.resolve();
const busy = await executor.execute({
    actionId: 'action:collect-busy',
    capability: 'collect',
    input: { item: 'wood' },
    generation: 1,
    revision: 2,
});
assert.equal(busy.status, 'rejected');
assert.equal(busy.error.code, 'ACTION_ACTIVE');
assert.equal(executor.activeAction.actionId, 'action:navigate');

const cancelled = executor.cancel({ actionId: 'action:navigate', reason: 'pause_requested' });
assert.equal(cancelled.status, 'cancelled');
assert.equal(cancelled.error.code, 'ACTION_CANCELLED');
assert.equal(cancelCalls, 1);
assert.equal(executor.activeAction, null);
assert.equal(cancelled.stale, false);
navigateWork.resolve({ route: 'late' });
assert.equal(await running, cancelled, 'late completion after cancel does not replace cancellation');

const precondition = await executor.execute({
    actionId: 'action:craft',
    capability: 'craft',
    input: { item: 'torch' },
    generation: 1,
    revision: 2,
});
assert.equal(precondition.status, 'rejected');
assert.equal(precondition.error.code, 'PRECONDITION_FAILED');

executor.updateEpoch({ generation: 2, revision: 4 });
const stalePromise = executor.execute({
    actionId: 'action:observe-stale',
    capability: 'observe',
    input: { scope: 'late' },
    generation: 2,
    revision: 3,
});
await Promise.resolve();
observeWork.resolve({ blocks: [] });
const stale = await stalePromise;
assert.equal(stale.status, 'stale');
assert.equal(stale.error.code, 'STALE_RESULT');
assert.equal(stale.stale, true);

const unknown = await executor.execute({ actionId: 'action:unknown', capability: 'teleport', input: {} });
assert.equal(unknown.status, 'rejected');
assert.equal(unknown.error.code, 'UNKNOWN_CAPABILITY');

const timedOut = await executor.execute({
    actionId: 'action:timeout',
    capability: 'wait',
    input: {},
    generation: 2,
    revision: 4,
    timeoutMs: 5,
});
assert.equal(timedOut.status, 'timed_out');
assert.equal(timedOut.error.code, 'ACTION_TIMEOUT');

assert.ok(events.some(event => event.type === 'action.started'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'cancelled'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'stale'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'rejected'));
assert.ok(events.some(event => event.type === 'action.result' && event.payload.status === 'timed_out'));
assert.ok(events.some(event => event.type === 'action.heartbeat'));

console.log(JSON.stringify({
    ok: true,
    capabilities: executor.capabilities,
    resultStatuses: events.filter(event => event.type === 'action.result').map(event => event.payload.status),
    cancelCalls,
    eventCount: events.length,
}));
