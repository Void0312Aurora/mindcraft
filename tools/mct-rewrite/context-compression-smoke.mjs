import assert from 'node:assert/strict';
import { createConfiguredModelProvider } from '../../src/mct/adapters/model/configured-provider.js';
import { createOpenAICompatibleProvider } from '../../src/mct/adapters/model/openai-compatible-provider.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { summarizeBeliefs, compactBeliefs, splitDecisionContext, decisionInstruction, contractRevision } from '../../src/mct/runtime/navigation-context.js';

import { GOAL_TOOLS } from '../../src/mct/runtime/goal-tools.js';

const contract = {
    instructions: 'Return one JSON decision object. Choose unified coordination and fact tools; do not invent a route.',
    tools: GOAL_TOOLS,
    toolLimits: { preview: { maximum: 10000 } },
    limits: { maxDecisions: 4 },
    dataEncoding: 'table-v1',
};
contract.contractRevision = contractRevision(contract);
const context = {
    runId: 'run:wire', agentId: 'agent:wire', generation: 1, goal: { id: 'goal:wire', objective: 'User position acceptance', participants: ['agent:wire'], acceptance: [{ type: 'position', subject: 'agent:wire', target: { x: 4, y: 64, z: 2 }, radius: 3, dimension: 'overworld' }] },
    contract, terrain: { encoding: 'mct-terrain/table-v1', cellTable: { count: 0 }, edgeTable: { count: 0 } }, route: { revision: 0, waypoints: [] },
    intentId: 'intent:wire', revision: 0, decisionsRemaining: 4, beliefDetail: 'summary', observations: [],
    beliefs: { navigation: { key: 'navigation', value: { status: 'blocked' }, status: 'contradicted', sourceCount: 4, conflictCount: 2, latestSourceObservationId: 'obs:4' } },
    observationStatus: { status: 'ok', reason: null }, currentPosition: { x: 0, y: 64, z: 0 }, currentDimension: 'overworld', notes: '', history: [], failureDecisionIds: [], lastResult: null,
};
const split = splitDecisionContext(context);
assert.equal(split.context.contract, undefined);
assert.equal(split.contract.contractRevision, contract.contractRevision);
assert.equal(decisionInstruction(contract).includes('preview'), true);
const summarized = summarizeBeliefs({ navigation: { key: 'navigation', value: { status: 'blocked' }, status: 'contradicted', sourceObservationIds: ['obs:1', 'obs:4'], conflicts: ['obs:2'], ageMs: 10, freshness: 1 } });
assert.deepEqual(summarized.navigation, { key: 'navigation', name: 'navigation', predicate: null, value: { status: 'blocked' }, status: 'contradicted', accepted: null, ageMs: 10, freshness: 1, freshnessMs: null, confidence: null, observedAt: null, validUntil: null, sourceCount: 2, conflictCount: 1, latestSourceObservationId: 'obs:4', sourceEventId: null });
assert.equal(compactBeliefs({ navigation: { sourceObservationIds: ['obs:1', 'obs:4'], conflicts: ['obs:2'], value: { status: 'blocked' } } }).navigation.sourceObservationIds.length, 2);

let legacyCapture;
const legacyModel = { async sendRequest(turns, system) { legacyCapture = { user: turns[0].content, system }; return JSON.stringify({ intentId: 'intent:wire', choice: { kind: 'stop', input: { reason: 'offline' } } }); }, takeUsage() { return { prompt_tokens: 1, completion_tokens: 1 }; } };
const legacyProvider = createConfiguredModelProvider({ model: legacyModel });
const legacyGateway = new ModelGateway({ provider: legacyProvider });
await legacyGateway.requestDecision(context, { requestId: 'request:wire' });
const legacyPayload = JSON.parse(legacyCapture.user);
assert.equal(legacyPayload.context.contract, undefined, 'legacy user message must omit static contract');
assert.equal(legacyPayload.context.terrain.encoding, 'mct-terrain/table-v1');
assert.equal(legacyCapture.system.includes('Navigation contract'), true);
assert.equal(legacyCapture.system.includes(contract.contractRevision), true);
assert.equal(legacyCapture.user.includes('Return one JSON decision object. Choose unified coordination and fact tools'), false);

let httpBody;
const httpProvider = createOpenAICompatibleProvider({ baseUrl: 'http://offline.invalid', fetchImpl: async (_url, options) => { httpBody = JSON.parse(options.body); return new Response(JSON.stringify({ id: 'offline', model: 'fixture', choices: [{ message: { content: JSON.stringify({ intentId: 'intent:wire', choice: { kind: 'stop', input: { reason: 'offline' } } }) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } }); } });
await httpProvider.generate({ context, instruction: decisionInstruction(contract) });
assert.equal(JSON.parse(httpBody.messages[1].content).contract, undefined, 'HTTP user message must omit static contract');
assert.equal(httpBody.messages[0].content.includes(contract.contractRevision), true);
const metrics = (await import('../../src/mct/runtime/navigation-context.js')).navigationContextMetrics(context);
assert.equal(metrics.dynamicCharacters < metrics.characters, true);
assert.equal(metrics.staticContractCharacters > 0, true);
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks: 12, legacyUserCharacters: legacyCapture.user.length, legacySystemCharacters: legacyCapture.system.length, httpUserCharacters: httpBody.messages[1].content.length }));
    
