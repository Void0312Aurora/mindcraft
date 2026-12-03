import assert from 'node:assert/strict';
import { ActionExecutor } from '../../src/mct/adapters/minecraft/action-executor.js';
import {
    ActionExecutorPort,
    CapabilityContext,
    CancellationError,
    CancellationToken,
    ExecutionPort,
} from '../../src/mct/runtime/index.js';

const token = new CancellationToken();
let observedReason = null;
const remove = token.onCancel(reason => { observedReason = reason; });
assert.equal(token.cancelled, false);
assert.equal(token.cancel('pause_requested'), true);
assert.equal(token.cancelled, true);
assert.equal(observedReason, 'pause_requested');
assert.equal(remove(), false);
assert.throws(() => token.throwIfCancelled(), error => error instanceof CancellationError && error.code === 'CANCELLED');
assert.equal(token.cancel('second_reason'), false);

const context = new CapabilityContext({
    generation: 4,
    revision: 9,
    action: { actionId: 'action:context', capability: 'navigate' },
    getState: () => ({ generation: 4, revision: 9 }),
});
assert.deepEqual(context.token, { generation: 4, revision: 9 });
assert.equal(context.isCurrent(), true);
assert.equal(context.cancelled, false);
assert.ok(context.signal);

const fakePort = new ExecutionPort({
    capabilities: ['fake'],
    execute: async (action, received) => ({ actionId: action.actionId, revision: received.revision }),
});
assert.deepEqual(fakePort.capabilities(), ['fake']);
assert.deepEqual(await fakePort.execute({ actionId: 'action:fake' }, { revision: 3 }), { actionId: 'action:fake', revision: 3 });
assert.equal(fakePort.cancel().error.code, 'CANCEL_UNSUPPORTED');

let resolveNavigate;
let cancelCalls = 0;
const executor = new ActionExecutor({
    drivers: {
        navigate: {
            execute: async () => new Promise(resolve => { resolveNavigate = resolve; }),
            cancel: async () => { cancelCalls += 1; },
        },
    },
    defaultTimeoutMs: 100,
});
const port = new ActionExecutorPort({ executor });
const actionToken = new CancellationToken();
const actionContext = new CapabilityContext({
    generation: 1,
    revision: 2,
    action: { actionId: 'action:navigate', capability: 'navigate' },
    cancellationToken: actionToken,
    getState: () => ({ generation: 1, revision: 2 }),
});
const running = port.execute({
    actionId: 'action:navigate',
    capability: 'navigate',
    generation: 1,
    revision: 2,
    input: { target: 'north' },
}, actionContext);
await Promise.resolve();
assert.equal(port.activeAction.actionId, 'action:navigate');
actionToken.cancel('pause_requested');
const cancelled = await running;
assert.equal(cancelled.status, 'cancelled');
assert.equal(cancelCalls, 1);
resolveNavigate({ late: true });
assert.equal(port.activeAction, null);

console.log(JSON.stringify({
    ok: true,
    cancelledStatus: cancelled.status,
    cancelCalls,
    contextToken: context.token,
    fakePortCapabilities: fakePort.capabilities(),
}));
