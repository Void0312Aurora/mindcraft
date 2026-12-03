import assert from 'node:assert/strict';
import {
    ModelGateway,
    clipDecisionContext,
    parseDecisionOutput,
} from '../../src/mct/adapters/model/index.js';

const context = {
    revision: 1,
    intentId: 'intent:1',
    intents: [{ id: 'intent:1', goal: 'collect wood' }],
    observations: [{ kind: 'world.block', value: { block: 'oak_log' } }, { kind: 'extra' }, { kind: 'clipped' }],
    metadata: { note: 'x'.repeat(20) },
};

const clipped = clipDecisionContext(context, { maxItems: 2, maxStringLength: 8 });
assert.equal(clipped.observations.length, 2);
assert.ok(clipped.metadata.note.length <= 8);
assert.equal(context.observations.length, 3, 'clipping must not mutate input');
const bounded = clipDecisionContext({ revision: 1, notes: ['a'.repeat(100), 'b'.repeat(100)] }, { maxContextChars: 64 });
assert.ok(JSON.stringify(bounded).length <= 64);

const validProvider = {
    generate: async request => ({
        output: JSON.stringify({ intentId: request.context.intentId, choice: { action: 'collect', item: 'oak_log' }, rationale: 'visible logs', confidence: 0.9 }),
        usage: { prompt_tokens: 10, completion_tokens: 8, model: 'fake-model' },
    }),
};
const gateway = new ModelGateway({ provider: validProvider, providerName: 'fake', maxItems: 2 });
const accepted = await gateway.requestDecision(context);
assert.equal(accepted.status, 'accepted');
assert.equal(accepted.decision.choice.action, 'collect');
assert.equal(accepted.usage.totalTokens, 18);

const invalidGateway = new ModelGateway({
    provider: { generate: async () => '({ executable: true })' },
    repairProvider: { repair: async request => JSON.stringify({ intentId: request.context.intentId, choice: { action: 'wait' } }) },
});
const invalid = await invalidGateway.requestDecision(context);
assert.equal(invalid.status, 'repair_required');
assert.equal(invalid.reason.code, 'INVALID_JSON');
const repaired = await invalidGateway.repairDecision(invalid);
assert.equal(repaired.status, 'accepted');
assert.equal(repaired.decision.choice.action, 'wait');
assert.equal(parseDecisionOutput('console.log("not executed")').ok, false);

const unknownGateway = new ModelGateway({
    provider: { generate: async () => ({ intentId: 'intent:missing', choice: { action: 'collect' } }) },
});
const unknown = await unknownGateway.requestDecision(context);
assert.equal(unknown.status, 'repair_required');
assert.equal(unknown.reason.code, 'UNKNOWN_INTENT');

const pending = [];
const staleGateway = new ModelGateway({
    provider: { generate: request => new Promise(resolve => pending.push({ request, resolve })) },
});
const oldRequest = staleGateway.requestDecision({ ...context, revision: 1 });
const newRequest = staleGateway.requestDecision({ ...context, revision: 2 });
assert.equal(pending.length, 2);
pending[1].resolve({ intentId: 'intent:1', choice: { action: 'new' } });
const fresh = await newRequest;
assert.equal(fresh.status, 'accepted');
pending[0].resolve({ intentId: 'intent:1', choice: { action: 'old' } });
const stale = await oldRequest;
assert.equal(stale.status, 'stale');
assert.equal(stale.stale, true);

console.log(JSON.stringify({ ok: true, accepted: accepted.status, repaired: repaired.status, unknown: unknown.reason.code, stale: stale.status }));
