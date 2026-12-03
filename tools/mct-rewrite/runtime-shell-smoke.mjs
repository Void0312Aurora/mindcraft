import assert from 'node:assert/strict';
import {
    AgentRuntime,
    EventQueue,
    RuntimeReducer,
    createInitialRuntimeState,
} from '../../src/mct/runtime/index.js';

const calls = [];
const pending = [];
let cancelledCalls = 0;
const actionPort = {
    execute(action, context) {
        calls.push({ action, context });
        return new Promise((resolve, reject) => pending.push({ action, context, resolve, reject }));
    },
    cancel({ actionId, reason }) {
        cancelledCalls += 1;
        const entry = pending.find(item => item.action.actionId === actionId);
        if (entry && reason !== 'runtime_stopped') entry.reject(new Error(reason));
    },
};

const runtime = new AgentRuntime({
    actionPort,
    queue: new EventQueue(),
    reducer: new RuntimeReducer(createInitialRuntimeState()),
});
const events = [];
runtime.subscribe(event => events.push(event.type));

const wait = async () => {
    await Promise.resolve();
    await Promise.resolve();
};

runtime.start();
assert.equal(runtime.state.status, 'running');
assert.equal(runtime.admitIntent({ id: 'intent-low', goal: 'low', priority: 1 }).accepted, true);
assert.equal(runtime.admitIntent({ id: 'intent-high', goal: 'high', priority: 10 }).accepted, true);
await wait();
assert.equal(calls.length, 1, 'scheduler must keep one active action');
assert.equal(calls[0].action.intentId, 'intent-high', 'highest priority intent runs first');
assert.ok(calls[0].context.signal instanceof AbortSignal, 'active actions receive an AbortSignal');
assert.equal(runtime.state.activeAction.intentId, 'intent-high');

const pauseBarrier = runtime.pauseBarrier();
assert.equal(runtime.state.status, 'paused', 'active pause cancels and enters paused state');
assert.equal(runtime.admitIntent({ id: 'intent-rejected', goal: 'rejected' }).accepted, false);
await wait();
assert.equal(cancelledCalls, 1, 'pause must request cancellation of the active action');
await pauseBarrier;
assert.equal(runtime.state.status, 'paused', 'pause barrier waits for cancellation settlement');
assert.equal(runtime.state.activeAction, null);
assert.equal(runtime.state.intents['intent-high'].status, 'cancelled');
assert.ok(events.includes('action.failed'), 'interrupted action must emit action.failed');

runtime.resume();
await wait();
assert.equal(calls.length, 2, 'resume schedules the next admitted intent');
pending[1].resolve({ ok: true, value: 'low-done' });
await wait();
assert.equal(runtime.state.intents['intent-low'].status, 'completed');

const staleBeforeStop = runtime.state.staleResults.length;
const staleIntent = runtime.admitIntent({ id: 'intent-stale', goal: 'stale' });
assert.equal(staleIntent.accepted, true);
await wait();
assert.equal(calls.length, 3);
const staleAction = pending[2];
runtime.stop();
assert.equal(runtime.state.status, 'stopped');
assert.equal(cancelledCalls, 2, 'stop must cancel its active action');
staleAction.resolve({ ok: true, value: 'late' });
await wait();
assert.equal(runtime.state.activeAction, null);
assert.equal(runtime.state.staleResults.length, staleBeforeStop + 1, 'late result must be discarded');
assert.ok(events.includes('action.result_discarded'));
assert.equal(calls.length, 3, 'no action starts after stop');

console.log(JSON.stringify({
    ok: true,
    events,
    calls: calls.length,
    staleResults: runtime.state.staleResults.length,
    finalStatus: runtime.state.status,
}));
