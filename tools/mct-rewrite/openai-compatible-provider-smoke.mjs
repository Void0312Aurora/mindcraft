import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createOpenAICompatibleProvider } from '../../src/mct/adapters/model/openai-compatible-provider.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';

const requests = [];
const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ method: request.method, url: request.url, authorization: request.headers.authorization, payload });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
        id: 'fixture-request-1',
        model: 'fixture-model',
        choices: [{ message: { content: JSON.stringify({
            intentId: 'intent:http',
            choice: { capability: 'wait', input: { durationMs: 1 } },
            status: 'accepted',
            confidence: 0.9,
        }) } }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
    }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const provider = createOpenAICompatibleProvider({
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: 'fixture-key',
    model: 'fixture-model',
});
const gateway = new ModelGateway({ provider, providerName: 'fixture-http' });
const result = await gateway.requestDecision({
    agentId: 'A',
    revision: 2,
    intentId: 'intent:http',
    intents: [{ id: 'intent:http', goal: 'wait' }],
});
server.close();
assert.equal(result.status, 'accepted');
assert.equal(result.decision.choice.capability, 'wait');
assert.equal(result.usage.provider, 'openai-compatible');
assert.equal(result.usage.inputTokens, 12);
assert.equal(requests.length, 1);
assert.equal(requests[0].authorization, 'Bearer fixture-key');
assert.equal(requests[0].payload.model, 'fixture-model');
assert.equal(requests[0].payload.response_format.type, 'json_object');
console.log(JSON.stringify({ ok: true, status: result.status, provider: result.usage.provider, usage: result.usage.totalTokens, requestPath: requests[0].url }));
