import assert from 'node:assert/strict';
import { DeepSeek } from '../../src/models/deepseek.js';
import { createConfiguredModelProvider } from '../../src/mct/adapters/model/configured-provider.js';
import { normalizeUsage } from '../../src/mct/adapters/model/model-gateway.js';

// No constructor, key lookup, network request, or real model invocation.
const model = Object.create(DeepSeek.prototype);
model.model_name = 'offline-output-limit-fixture';
model.params = { max_tokens: 8192 };
model.reasoningFor = new Map();
model.lastUsage = null;
let requests = 0;
model.openai = { chat: { completions: { create: async (payload, options) => {
    requests++;
    assert.equal(payload.max_tokens, 8192);
    assert.ok(options.signal);
    return { choices: [{ finish_reason: 'length', message: { content: '{"intentId":', reasoning_content: 'Offline fixture only.' } }], usage: { prompt_tokens: 123, completion_tokens: 8192, total_tokens: 8315, completion_tokens_details: { reasoning_tokens: 8100 } } };
} } } };
const provider = createConfiguredModelProvider({ model });
let failure;
try { await provider.generate({ context: { intentId: 'intent:fixture' } }, { signal: new AbortController().signal }); }
catch (error) { failure = error; }
assert.equal(failure.code, 'MODEL_OUTPUT_LIMIT');
assert.equal(failure.finishReason, 'length');
assert.ok(!failure.message.includes('Context length'));
assert.deepEqual(normalizeUsage(failure.usage), { provider: null, model: null, inputTokens: 123, outputTokens: 8192, totalTokens: 8315 });
assert.equal(failure.usage.reasoning_tokens, 8100);
assert.equal(model.takeUsage(), null, 'configured boundary consumes usage exactly once');
assert.equal(requests, 1, 'truncation does not trigger hidden re-prompt or context trimming');
console.log(JSON.stringify({ ok: true, offline: true, realLlmInvoked: false, realNetworkRequests: 0, code: failure.code, totalTokens: 8315, partialTextExecuted: false }));
