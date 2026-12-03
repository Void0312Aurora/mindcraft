import { readFile } from 'node:fs/promises';
import { createConfiguredModelProvider } from '../../src/mct/adapters/model/configured-provider.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';

const profileFile = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8'));
const profile = profileFile.model;
const provider = createConfiguredModelProvider({ profile });
const gateway = new ModelGateway({ provider, providerName: `configured:${profile.api ?? 'model'}` });
const result = await gateway.requestDecision({
    agentId: 'MCT_RealModelProbe',
    revision: 1,
    intentId: 'intent:real-model-probe',
    intents: [{ id: 'intent:real-model-probe', goal: 'return a bounded wait decision' }],
    observation: { position: { x: 0, y: 64, z: 0 }, worldTick: 1 },
    allowedCapabilities: ['wait'],
});
console.log(JSON.stringify({
    status: result.status,
    repairRequired: result.repairRequired,
    provider: result.usage?.provider ?? null,
    model: result.usage?.model ?? null,
    inputTokens: result.usage?.inputTokens ?? null,
    outputTokens: result.usage?.outputTokens ?? null,
    decisionCapability: result.decision?.choice?.capability ?? result.decision?.action?.capability ?? null,
    decisionIntentId: result.decision?.intentId ?? null,
    decisionKeys: result.decision && typeof result.decision === 'object' ? Object.keys(result.decision) : [],
    choiceKeys: result.decision?.choice && typeof result.decision.choice === 'object' ? Object.keys(result.decision.choice) : [],
    actionKeys: result.decision?.choice?.action && typeof result.decision.choice.action === 'object' ? Object.keys(result.decision.choice.action) : [],
    choiceType: result.decision?.choice?.type ?? null,
    durationTicks: result.decision?.choice?.durationTicks ?? null,
}));
