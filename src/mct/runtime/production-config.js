// Immutable host configuration. One run may contain several agents, but only one
// host-opened typed RootGoal and one shared coordination authority.
import { normalizeGoalContract } from '../goals/index.js';
import { normalizeGoalOptions } from './goal-options.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => value === undefined ? undefined : structuredClone(value);
function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
function text(value, field, fallback = null) { const result = String(value ?? fallback ?? '').trim(); if (!result) throw new TypeError(`${field} must be a non-empty string.`); return result; }
function integer(value, field, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) { const n = value == null ? fallback : Number(value); if (!Number.isSafeInteger(n) || n < min || n > max) throw new TypeError(`${field} must be an integer in [${min}, ${max}].`); return n; }
function agentConfig(input, base = {}, fallbackId = 'agent:1') {
    if (!record(input)) throw new TypeError('agents entries must be objects.');
    const agentId = text(input.agentId ?? input.agent_id, 'agentId', fallbackId);
    const minecraft = { ...(base.minecraft ?? {}), ...(input.minecraft ?? {}) };
    const model = { ...(base.model ?? {}), ...(input.model ?? {}) };
    const runtime = { ...(base.runtime ?? {}), ...(input.runtime ?? {}) };
    return {
        agentId,
        minecraft: { host: text(minecraft.host, 'minecraft.host', '127.0.0.1'), port: integer(minecraft.port, 'minecraft.port', 25565, 1, 65535), auth: text(minecraft.auth, 'minecraft.auth', 'offline'), version: minecraft.version ?? null, username: text(minecraft.username, 'minecraft.username', agentId), plugins: minecraft.plugins !== false },
        model: { profile: clone(model.profile ?? null), providerName: model.providerName ?? model.provider_name ?? null, providerUrl: model.providerUrl ?? model.provider_url ?? null, apiKeyEnv: model.apiKeyEnv !== undefined ? model.apiKeyEnv : model.api_key_env !== undefined ? model.api_key_env : 'OPENAI_API_KEY', modelName: model.modelName ?? model.model_name ?? model.profile?.model ?? null, systemInstruction: model.systemInstruction ?? model.system_instruction ?? null },
        runtime: { spawnTimeoutMs: integer(runtime.spawnTimeoutMs ?? runtime.spawn_timeout_ms, 'runtime.spawnTimeoutMs', 60000, 0, 600000), autoObserveWorld: (runtime.autoObserveWorld ?? runtime.auto_observe_world) !== false, requiredCapabilities: [...new Set((runtime.requiredCapabilities ?? runtime.required_capabilities ?? []).map(String))] },
    };
}
export function createProductionConfig(input = {}) {
    if (!record(input)) throw new TypeError('production config must be an object.');
    if (input.agents !== undefined && (!Array.isArray(input.agents) || !input.agents.length || input.agents.length > 32)) throw new TypeError('agents must contain 1..32 agent configurations.');
    const agents = input.agents ? input.agents.map(value => agentConfig(value, input)) : [agentConfig(input)];
    if (new Set(agents.map(agent => agent.agentId)).size !== agents.length) throw new TypeError('agents must have distinct agentId values.');
    if (new Set(agents.map(agent => agent.minecraft.username)).size !== agents.length) throw new TypeError('agents must have distinct Minecraft usernames.');
    let autonomy = null;
    if (input.autonomy != null) {
        if (!record(input.autonomy)) throw new TypeError('autonomy must be an object.');
        const source = input.autonomy;
        if (source.goal?.target !== undefined || source.goal?.radius !== undefined) throw new TypeError('autonomy.goal requires a typed GoalContract; migrate target/radius to an explicit position acceptance with subject and dimension.');
        const goal = source.goal == null ? null : normalizeGoalContract(source.goal);
        if (goal?.participants.some(id => !agents.some(agent => agent.agentId === id))) throw new TypeError('Goal participants must be configured agents.');
        autonomy = {
            ...normalizeGoalOptions(source), goal,
            maxTotalTokens: integer(source.maxTotalTokens, 'autonomy.maxTotalTokens', 500000, 1, 10000000),
            maxActions: integer(source.maxActions, 'autonomy.maxActions', 256, 0, 100000),
            maxOutputTokens: integer(source.maxOutputTokens, 'autonomy.maxOutputTokens', 2048, 1, 65536),
        };
    }
    return freeze({ agentId: agents[0].agentId, runId: input.runId ?? input.run_id ?? null, minecraft: agents[0].minecraft, model: agents[0].model, runtime: agents[0].runtime, agents, autonomy, transport: clone(input.transport ?? {}) });
}
export function configToLauncherOptions(configInput, agentId = null) {
    const config = createProductionConfig(configInput);
    const agent = agentId === null ? config.agents[0] : config.agents.find(value => value.agentId === agentId);
    if (!agent) throw new TypeError(`No configured agent ${agentId}.`);
    return { agentId: agent.agentId, runId: config.runId, botOptions: clone(agent.minecraft), modelProfile: agent.model.profile, modelProviderUrl: agent.model.providerUrl, modelApiKeyEnv: agent.model.apiKeyEnv, modelName: agent.model.modelName, providerName: agent.model.providerName, systemInstruction: agent.model.systemInstruction, spawnTimeoutMs: agent.runtime.spawnTimeoutMs, bootstrapOptions: { autoObserveWorld: agent.runtime.autoObserveWorld, requiredCapabilities: agent.runtime.requiredCapabilities } };
}
export default createProductionConfig;
