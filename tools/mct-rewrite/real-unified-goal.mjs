// Bounded real LLM acceptance for the unified production goal path.
// No recipe, resource coordinate, task DAG, assignment or fallback is generated here.
import { readFile, mkdir, writeFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { parseInventorySnbt, evaluateStoneSet, STONE_SET_ITEMS } from './stone-set-acceptance.mjs';

const args = process.argv.slice(2);
if (!args.includes('--execute')) {
    console.log('Usage: node tools/mct-rewrite/real-unified-goal.mjs --execute --mode single|multi|stone [--max-tokens N] [--max-duration-ms N]');
    process.exit(0);
}
const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : args[index + 1]; };
const mode = flag('--mode', 'single');
const scenario = flag('--scenario', 'full');
if (!['full', 'rendezvous'].includes(scenario) || scenario !== 'full' && mode !== 'multi') throw new Error('rendezvous is a separate multi-agent cooperation scenario.');
if (!['single', 'multi', 'stone'].includes(mode)) throw new Error('Unknown acceptance mode.');
const maxTotalTokens = Number(flag('--max-tokens', mode === 'stone' ? 1800000 : mode === 'multi' ? 700000 : 350000));
const maxDurationMs = Number(flag('--max-duration-ms', mode === 'stone' ? 1800000 : 900000));
const maxOutputTokens = Number(flag('--max-output-tokens', 8192));
const thinkingMode = flag('--thinking', 'preserve');
if (!['preserve', 'enabled', 'disabled'].includes(thinkingMode)) throw new Error('thinking must be preserve, enabled or disabled.');
if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 512 || maxOutputTokens > 16384) throw new Error('Output token cap outside fixed hard bounds.');
if (!Number.isSafeInteger(maxTotalTokens) || maxTotalTokens < 1000 || maxTotalTokens > 2500000 || !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 2400000) throw new Error('Acceptance budget outside fixed hard bounds.');
const agentIds = mode === 'multi' ? (scenario === 'rendezvous' ? ['MCT_CoopA', 'MCT_CoopB'] : ['MCT_UnifiedA', 'MCT_UnifiedB']) : [mode === 'stone' ? 'MCT_UnifiedStone' : 'MCT_UnifiedSolo'];
const runId = `run:unified-${mode}${scenario === 'full' ? '' : '-' + scenario}-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const directory = resolve('run/evidence', runId.replaceAll(':', '_'));
await mkdir(directory, { recursive: true });
const file = await open(join(directory, 'events.jsonl'), 'a');
let recording = Promise.resolve(), recorderFailure = null;
const summary = { runId, mode, scenario, agentIds, startedAt: new Date().toISOString(), realMinecraft: true, realLlmInvoked: false, autonomous: true,
    setup: { dedicatedServer: 'unified-goal-20261109-1.20.1', itemsGiven: 0, resourceBlocksCreated: 0, resourceCoordinatesProvided: false, recipeIdsProvided: false, taskTreeProvided: false, productionOrderProvided: false },
    limits: { maxTotalTokens, maxDurationMs, maxDecisions: mode === 'stone' ? 300 : 160, maxActions: mode === 'stone' ? 120 : 64, maxOutputTokens }, decisions: [], actions: [], roots: [], setupResults: [], finalWorld: {}, success: false };
const properties = await readFile('run/unified-goal-20261109-1.20.1/server.properties', 'utf8');
const password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
if (!password || !/^server-port=25589$/m.test(properties) || !/^rcon.port=25579$/m.test(properties)) throw new Error('Dedicated local test server configuration differs.');
const rcon = new RconClient({ host: '127.0.0.1', port: 25579, password });
const command = async text => {
    let timer;
    try { return (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RCON request timeout')), 6000); })])).body; }
    finally { clearTimeout(timer); }
};
const serverValue = (raw, agentId) => { const prefix = `${agentId} has the following entity data:`; if (!raw.startsWith(prefix)) throw new Error('Unexpected server evidence prefix.'); return raw.slice(prefix.length).trim(); };
const serverPosition = (raw, agentId) => {
    const number = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)[dD]';
    const match = serverValue(raw, agentId).match(new RegExp(`^\\[\\s*${number}\\s*,\\s*${number}\\s*,\\s*${number}\\s*\\]$`));
    if (!match) throw new Error('Server position is not a complete three-double list.');
    const point = Object.fromEntries(['x', 'y', 'z'].map((key, index) => [key, Number(match[index + 1])]));
    if (!Object.values(point).every(Number.isFinite)) throw new Error('Server position contains a non-finite number.');
    return point;
};
const serverHealth = (raw, agentId) => { const value = serverValue(raw, agentId); if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fF]$/.test(value)) throw new Error('Server health is not one complete float.'); const health = Number(value.slice(0, -1)); if (!Number.isFinite(health)) throw new Error('Server health is unknown.'); return health; };
let entry;
const record = event => {
    recording = recording.then(() => file.appendFile(JSON.stringify(event) + '\n')).catch(error => { recorderFailure = error.message; void entry?.host.stopGoal('recorder_failed').catch(() => {}); });
    if (event.type === 'autonomy.goal.decision') {
        summary.realLlmInvoked = true; summary.decisions.push({ agentId: event.agentId, ...event.payload });
        console.log(JSON.stringify({ event: 'unified.decision', mode, agentId: event.agentId, index: summary.decisions.length, choice: event.payload.decision?.choice, usage: event.payload.usage }));
    }
    if (event.type === 'autonomy.goal.action') { summary.actions.push({ agentId: event.agentId, ...event.payload }); console.log(JSON.stringify({ event: 'unified.action', agentId: event.agentId, capability: event.payload.capability, result: event.payload.result })); }
    if (event.type === 'autonomy.goal.tool_result' && event.payload.result?.error) console.log(JSON.stringify({ event: 'unified.feedback', agentId: event.agentId, choice: event.payload.choice?.kind, result: event.payload.result }));
};
try {
    await rcon.connect();
    summary.playersBefore = await command('list');
    const modelConfig = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8')).model;
    const profile = { ...modelConfig, params: { ...(modelConfig.params ?? {}), max_tokens: maxOutputTokens, temperature: 0 } };
    if (thinkingMode !== 'preserve') profile.params.thinking = { type: thinkingMode };
    if (thinkingMode === 'disabled') delete profile.params.reasoning_effort;
    summary.model = { api: profile.api, model: profile.model, thinking: profile.params.thinking ?? null, reasoning_effort: profile.params.reasoning_effort ?? null, maxOutputTokens };
    entry = await createProductionEntry({ config: {
        runId, agents: agentIds.map(agentId => ({ agentId, minecraft: { host: '127.0.0.1', port: 25589, version: '1.20.1', auth: 'offline', username: agentId, plugins: true } })),
        model: { providerName: `configured:${profile.api}`, profile }, runtime: { autoObserveWorld: true, requiredCapabilities: ['navigate', 'collect', 'craft', 'place', 'wait'] },
        transport: { host: '127.0.0.1', port: 0, members: agentIds },
    }, hostOptions: { groupBudgetOptions: { maxTotalTokens, maxDurationMs, maxDecisions: summary.limits.maxDecisions, maxActions: summary.limits.maxActions, maxOutputTokens } } });
    entry.authority.subscribe(record);
    await entry.host.start();
    const initial = {};
    for (const launcher of entry.launchers) {
        summary.setupResults.push(await command(`clear ${launcher.agentId}`));
        const observed = await launcher.bootstrap.observe({ scope: 'self' });
        initial[launcher.agentId] = observed.observations.find(item => item.kind === 'self_state')?.value;
        const raw = await command(`data get entity ${launcher.agentId} Inventory`);
        const parsed = parseInventorySnbt(raw);
        if (parsed.status !== 'known' || parsed.inventory.length) throw new Error('Initial empty inventory was not independently established.');
        initial[launcher.agentId].serverInventory = { raw, parsed };
    }
    summary.initialWorld = initial;
    const anchor = initial[agentIds[0]].position;
    const dimension = String(initial[agentIds[0]].dimension).replace(/^minecraft:/, '');
    if (!anchor || !dimension) throw new Error('Goal anchor facts are missing.');
    const target = { x: Math.floor(scenario === 'rendezvous' ? Math.max(...agentIds.map(id => initial[id].position.x)) : anchor.x) + 8.5, y: anchor.y, z: Math.floor(anchor.z) + 0.5 };
    const acceptance = mode === 'stone'
        ? STONE_SET_ITEMS.map(item => ({ id: item, type: 'inventory', subject: agentIds[0], item, min: 1, max: 1, maxDamage: 0, dimension }))
        : scenario === 'rendezvous'
            ? [{ id: 'joint-rendezvous', type: 'position', subject: 'each', target, radius: 3, dimension }]
            : [{ id: 'deliver-sticks', type: 'inventory', subject: mode === 'multi' ? 'each' : agentIds[0], item: 'stick', min: mode === 'multi' ? 4 : 8, dimension },
            { id: 'rendezvous', type: 'position', subject: mode === 'multi' ? 'each' : agentIds[0], target, radius: 3, dimension }];
    const root = { id: `goal:unified-${mode}${scenario === 'full' ? '' : '-' + scenario}`, objective: scenario === 'rendezvous'
        ? 'Cooperate as independent agents to reach the specified shared rendezvous alive. You jointly choose the plan, meaningful typed subtasks, assignments, commitments, routes and recovery; no task tree or waypoints are supplied. Explicitly review and commit one shared plan; communicate actual facts or task status through message.send and read one another\'s messages. Each participant must explicitly claim their own task before physical motion and verify its current world criteria. Request root verification only when both participants are simultaneously at the rendezvous. This is a separate coordination/navigation acceptance scenario, with no material delivery requirement.'
        : mode === 'stone'
        ? 'From the independently confirmed empty inventory, obtain and simultaneously retain exactly one undamaged stone sword, pickaxe, axe, shovel and hoe. You own the complete information gathering, task DAG, dependencies, recipe/resource choices, movement and recovery. Record meaningful typed historical subtasks and verify them; do not merely create one delivery task. Request current root verification only when all final items are simultaneously present.'
        : `Starting with empty inventories, ${mode === 'multi' ? 'cooperate as independent agents through a shared plan, explicit task dependencies/assignees, each participant plan commitment and messages' : 'build your own explicit multi-task plan with meaningful dependencies and historical subtask verification'} to produce ${mode === 'multi' ? 'at least four sticks in EACH participant inventory' : 'at least eight sticks'}, then reach the specified rendezvous. You select resources, queries, recipes, tool use, task decomposition and recovery; no production sequence is supplied. Use messages to review and coordinate ${mode === 'multi' ? 'the shared DAG and its commitments' : 'when appropriate'}. Final inventory and arrival must hold together; consuming earlier materials does not erase historical subtask completion.`,
        participants: agentIds, acceptance, constraints: [{ id: 'alive', type: 'health', subject: 'each', min: 1, dimension }], maxAgeMs: 5000 };
    summary.rootContract = root;
    const stats = [];
    if (mode === 'stone') for (const [index, item] of STONE_SET_ITEMS.entries()) {
        const objective = `mctu${index}`;
        summary.setupResults.push(await command(`scoreboard objectives add ${objective} minecraft.crafted:minecraft.${item}`));
        summary.setupResults.push(await command(`scoreboard players set ${agentIds[0]} ${objective} 0`));
        stats.push({ item, objective });
    }
    summary.result = await entry.host.startGoal(root, { maxTotalTokens, maxDurationMs, maxDecisions: summary.limits.maxDecisions,
        modelTimeoutMs: 90000, toolTimeoutMs: 20000, actionTimeoutMs: 30000, maxWaitMs: 2000, historyLimit: 16, onEvent: record });
    summary.authority = entry.authority.snapshot();
    for (const launcher of entry.launchers) {
        const raw = await command(`data get entity ${launcher.agentId} Inventory`);
        const inventory = parseInventorySnbt(raw);
        const healthRaw = await command(`data get entity ${launcher.agentId} Health`);
        const positionRaw = await command(`data get entity ${launcher.agentId} Pos`);
        const dimensionRaw = await command(`data get entity ${launcher.agentId} Dimension`);
        const server = { position: serverPosition(positionRaw, launcher.agentId), health: serverHealth(healthRaw, launcher.agentId), dimension: JSON.parse(serverValue(dimensionRaw, launcher.agentId)) };
        if (typeof server.dimension !== 'string') throw new Error('Server dimension is unknown.');
        const observed = await launcher.bootstrap.observe({ scope: 'self' });
        summary.finalWorld[launcher.agentId] = { inventoryRaw: raw, inventory, healthRaw, positionRaw, dimensionRaw, server, self: observed.observations.find(item => item.kind === 'self_state')?.value };
    }
    if (mode === 'stone') {
        for (const item of stats) { const raw = await command(`scoreboard players get ${agentIds[0]} ${item.objective}`); const match = raw.match(/has (-?\d+) \[/); item.raw = raw; item.delta = match ? Number(match[1]) : null; }
        summary.independentAcceptance = evaluateStoneSet({ inventorySnbt: summary.finalWorld[agentIds[0]].inventoryRaw, healthResponse: summary.finalWorld[agentIds[0]].healthRaw, stats, initialEmpty: true });
        summary.scoreboard = stats;
    } else {
        summary.independentAcceptance = { verified: agentIds.every(agentId => {
            const world = summary.finalWorld[agentId], inventory = world.inventory;
            const count = inventory.status === 'known' ? inventory.inventory.filter(item => item.id === 'minecraft:stick').reduce((sum, item) => sum + item.count, 0) : null;
            const position = world.server.position;
            const distance = position ? Math.hypot(position.x - target.x, position.y - target.y, position.z - target.z) : null;
            return (scenario === 'rendezvous' || count !== null && count >= (mode === 'multi' ? 4 : 8)) && distance !== null && distance <= 3 && world.server.health > 0 && world.server.dimension.replace(/^minecraft:/, '') === dimension;
        }) };
    }
    const plans = summary.authority.plans.filter(plan => plan.goalId === root.id);
    const tasks = plans.flatMap(plan => plan.tasks);
    summary.planningObserved = { taskCount: tasks.length, dependencyCount: tasks.reduce((count, task) => count + task.dependencies.length, 0), taskAssignees: [...new Set(tasks.map(task => task.assignee))], dependencyRequiredInThisScenario: scenario !== 'rendezvous' };
    summary.planningAcceptance = { modelCreated: summary.decisions.some(event => event.decision?.choice?.input?.type === 'plan.create'),
        multipleTasks: tasks.length >= 2, ...(scenario !== 'rendezvous' ? { explicitDependencies: tasks.some(task => task.dependencies.length > 0) } : {}),
        verifiedHistoricalTask: tasks.some(task => task.status === 'verified'),
        allParticipantsActed: agentIds.every(agentId => summary.actions.some(action => action.agentId === agentId && action.result?.ok === true)),
        sharedCommittedPlan: mode !== 'multi' || plans.some(plan => agentIds.every(agentId => plan.members.includes(agentId) && plan.commitments[agentId]?.accepted === true)),
        messageConsumed: mode !== 'multi' || [...entry.authority.messages.values()].some(message => Object.values(message.acknowledgements).some(value => value.stage === 'consumed')) };
    summary.success = summary.result.status === 'succeeded' && summary.independentAcceptance.verified && Object.values(summary.planningAcceptance).every(Boolean) && !recorderFailure;
    for (const item of stats) summary.setupResults.push(await command(`scoreboard objectives remove ${item.objective}`));
} catch (error) { summary.error = { code: error.code ?? 'LIVE_ACCEPTANCE_FAILED', message: error.message, stack: error.stack }; }
finally {
    try { await entry?.host.stop('unified_live_acceptance_finished'); summary.hostStopped = Boolean(entry); } catch (error) { summary.cleanupError = error.message; }
    rcon.close(); await recording; await file.close(); summary.recorderFailure = recorderFailure; summary.finishedAt = new Date().toISOString();
    await writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2));
}
console.log(JSON.stringify({ event: 'unified.finished', mode, success: summary.success, result: summary.result?.status, decisions: summary.decisions.length, actions: summary.actions.length, budget: summary.result?.budget, directory, error: summary.error ?? null }));
if (!summary.success) process.exitCode = 1;
