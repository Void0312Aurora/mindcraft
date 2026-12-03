// REAL Minecraft SDK probe, intentionally SCRIPTED and MODEL-FREE.
// Only Lead runs: node tools/mct-rewrite/real-unified-execution.mjs --execute
// No default connection, server startup/shutdown, world copying or world deletion.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { LocalCoordinationPort } from '../../src/mct/coordination/port.js';
import { isObservedEvidence } from '../../src/mct/verification/index.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { parseInventorySnbt } from './stone-set-acceptance.mjs';

const SERVER_DIRECTORY = resolve('run/unified-goal-20261109-1.20.1');
const GAME_PORT = 25589, RCON_PORT = 25579, AGENT = 'MCT_UnifiedExec';
const PLATFORM = { from: { x: 60, y: 159, z: 60 }, to: { x: 80, y: 159, z: 72 }, clearTopY: 164,
    spawn: { x: 63.5, y: 160, z: 65.5 }, target: { x: 73.5, y: 160, z: 65.5 }, arrivalRadius: 1.5 };
const issue = (code, message) => Object.assign(new Error(message), { code });
const json = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? String(item) : item, 2);
const copy = value => value === undefined ? undefined : structuredClone(value);
const yes = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
const rootClause = () => [
    { id: 'sticks', type: 'inventory', subject: AGENT, item: 'stick', min: 4, dimension: 'overworld' },
    { id: 'tool-durability', type: 'inventory', subject: AGENT, item: 'stone_pickaxe', min: 1, maxDamage: 5, dimension: 'overworld' },
    { id: 'arrival', type: 'position', subject: AGENT, target: copy(PLATFORM.target), radius: PLATFORM.arrivalRadius, dimension: 'overworld' },
    { id: 'alive', type: 'health', subject: AGENT, min: 1, dimension: 'overworld' },
];
const atTarget = id => ({ id, type: 'position', subject: AGENT, target: copy(PLATFORM.target), radius: PLATFORM.arrivalRadius, dimension: 'overworld' });
const alive = id => ({ id, type: 'health', subject: AGENT, min: 1, dimension: 'overworld' });
const inventoryCount = (bot, name) => bot.inventory.items().filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0);

function budget(promise, label, ms = 15000, signal = null) {
    let timer, onAbort;
    const stop = new Promise((_, reject) => {
        timer = setTimeout(() => reject(issue('PROBE_TIMEOUT', `${label} exceeded ${ms}ms.`)), ms);
        onAbort = () => reject(issue('PROBE_CANCELLED', `${label} cancelled.`));
        if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
    });
    return Promise.race([Promise.resolve(promise), stop]).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); });
}
// Condition/event wait, not an unconditional world/SDK sleep.
function waitFact(bot, predicate, label, ms = 10000, signal = null) {
    return new Promise((resolveWait, reject) => {
        let timer, poll, settled = false;
        const emitters = [[bot, 'physicsTick'], [bot, 'move'], [bot, 'health'], [bot, 'blockUpdate'], [bot?.inventory, 'updateSlot']].filter(([emitter]) => emitter?.on);
        const cleanup = () => { clearTimeout(timer); clearInterval(poll); for (const [emitter, event] of emitters) emitter.removeListener(event, check); signal?.removeEventListener('abort', abort); };
        const done = (fn, value) => { if (settled) return; settled = true; cleanup(); fn(value); };
        const check = () => { try { if (predicate()) done(resolveWait, true); } catch (error) { done(reject, error); } };
        const abort = () => done(reject, issue('PROBE_CANCELLED', `${label} cancelled.`));
        for (const [emitter, event] of emitters) emitter.on(event, check);
        timer = setTimeout(() => done(reject, issue('FACT_NOT_OBSERVED', label)), ms);
        poll = setInterval(check, 50); signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort(); else check();
    });
}
function responseValue(raw) {
    assert.equal(typeof raw, 'string'); const prefix = `${AGENT} has the following entity data:`;
    const value = raw.trim(); return value.startsWith(prefix) ? value.slice(prefix.length).trim() : value;
}
function parseServerPosition(raw) {
    const num = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)[dD]';
    const match = responseValue(raw).match(new RegExp(`^\\[\\s*${num}\\s*,\\s*${num}\\s*,\\s*${num}\\s*\\]$`));
    if (!match) throw issue('SERVER_POSITION_UNKNOWN', 'RCON Pos is not a complete three-double SNBT list.');
    const value = Object.fromEntries(['x', 'y', 'z'].map((key, i) => [key, Number(match[i + 1])]));
    if (!Object.values(value).every(Number.isFinite)) throw issue('SERVER_POSITION_UNKNOWN', 'RCON position contains non-finite values.');
    return value;
}
function parseServerHealth(raw) {
    const value = responseValue(raw);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fF]$/.test(value)) throw issue('SERVER_HEALTH_UNKNOWN', 'RCON Health is not a finite complete float SNBT tag.');
    const health = Number(value.slice(0, -1)); if (!Number.isFinite(health)) throw issue('SERVER_HEALTH_UNKNOWN', 'RCON Health is not finite.'); return health;
}
function parseServerDimension(raw) {
    const value = JSON.parse(responseValue(raw)); if (typeof value !== 'string' || !/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value)) throw issue('SERVER_DIMENSION_UNKNOWN', 'RCON Dimension is not an exact namespaced string tag.'); return value;
}

export async function runRealUnifiedExecution() {
    const runId = `run:unified-exec-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    const directory = resolve('run/evidence', runId.replaceAll(':', '_'));
    await mkdir(directory, { recursive: true });
    const summary = { runId, agentId: AGENT, startedAt: new Date().toISOString(), realMinecraft: true, realLlmInvoked: false, modelRequests: 0,
        fixtureKind: 'deterministic_program_selected_integration_fixture', autonomousLlmProof: false,
        purpose: 'Exercise the real unified action/lease/world verification chain before a separately owned paid-model run.',
        server: { directory: SERVER_DIRECTORY, host: '127.0.0.1', gamePort: GAME_PORT, rconPort: RCON_PORT, version: '1.20.1', ownedByLead: true },
        setup: [], scenarios: [], actions: [], verifications: [], independentChecks: [], cleanup: {}, passed: false };
    const rconLog = [], authorityEvents = [], bootstrapEvents = [], windows = [], queries = [], botEvents = [];
    const operation = new AbortController(); const deadline = setTimeout(() => operation.abort('probe_deadline'), 180000);
    const signalAbort = () => operation.abort('operator_interrupt'); process.once('SIGINT', signalAbort); process.once('SIGTERM', signalAbort);
    let rcon = null, launcher = null, secret = null, offAuthority = null, offBootstrap = null, objectiveCreated = false, objective = `uec${Date.now().toString(36)}`;
    let authority = null, bootstrap = null, bot = null, port = null, commandSequence = 0;
    const redact = message => secret ? String(message).split(secret).join('[redacted]') : String(message);
    const persist = async (name, value) => writeFile(join(directory, name), json(value));
    const rcommand = async (command, { setup = false, allowFailure = false } = {}) => {
        const row = { command, startedAt: Date.now(), setup, allowFailure }; rconLog.push(row);
        try { row.body = (await budget(rcon.command(command), 'RCON command', 7000, operation.signal)).body; row.endedAt = Date.now(); if (setup) summary.setup.push({ command, response: row.body }); return row.body; }
        catch (error) { row.error = { code: error.code ?? 'RCON_FAILED', message: redact(error.message) }; throw error; }
    };
    const command = (type, ref, payload = {}, options = {}) => port.command({ commandId: `${runId}:command:${++commandSequence}`, type, ref, payload, ...options });
    const query = async (type, ref) => yes(await port.query({ type, ref }));
    const observed = () => authority.evidenceStore.all().filter(isObservedEvidence).length;
    async function checkpoint(label) {
        if (authority) await persist('authority-snapshot.json', authority.snapshot());
        await Promise.all([persist('summary.json', { ...summary, checkpoint: label }), persist('authority-events.json', authorityEvents), persist('bootstrap-events.json', bootstrapEvents), persist('rcon.json', rconLog), persist('queries.json', queries), persist('windows.json', windows), persist('bot-events.json', botEvents)]);
    }
    async function independent(label) {
        const raw = {};
        for (const field of ['Inventory', 'Pos', 'Health', 'Dimension']) raw[field] = await rcommand(`data get entity ${AGENT} ${field}`);
        const inventory = parseInventorySnbt(raw.Inventory);
        assert.equal(inventory.status, 'known', json(inventory.failures));
        const position = parseServerPosition(raw.Pos), health = parseServerHealth(raw.Health), dimension = parseServerDimension(raw.Dimension);
        const count = item => inventory.inventory.filter(entry => entry.id === `minecraft:${item}`).reduce((sum, entry) => sum + entry.count, 0);
        const tools = inventory.inventory.filter(entry => entry.id === 'minecraft:stone_pickaxe');
        const distance = Math.hypot(...['x', 'y', 'z'].map(key => position[key] - PLATFORM.target[key]));
        const verdict = { label, at: Date.now(), source: 'independent_server_rcon_snbt', raw, parsed: { inventory, position, health, dimension },
            sticks: count('stick'), planks: count('birch_planks'), pickaxes: count('stone_pickaxe'), toolDamageKnown: tools.length === 1 && tools[0].damagePresent && Number.isSafeInteger(tools[0].damage),
            toolDamage: tools.length === 1 ? tools[0].damage : null, distance,
            rootConditions: count('stick') >= 4 && tools.length === 1 && tools[0].damage !== null && tools[0].damage >= 0 && tools[0].damage <= 5 && distance <= PLATFORM.arrivalRadius && health > 0 && dimension === 'minecraft:overworld' };
        summary.independentChecks.push(verdict); return verdict;
    }
    try {
        // Fixed new-world configuration is intentionally not selectable through
        // environment variables. The old survival world is never a fallback.
        const properties = await readFile(join(SERVER_DIRECTORY, 'server.properties'), 'utf8');
        const property = name => properties.match(new RegExp(`^${name.replaceAll('.', '\\.')}=(.*)$`, 'm'))?.[1]?.trim();
        assert.equal(Number(property('server-port')), GAME_PORT, 'New-world game port mismatch.');
        assert.equal(Number(property('rcon.port')), RCON_PORT, 'New-world RCON port mismatch.');
        assert.equal(property('enable-rcon'), 'true'); assert.equal(property('online-mode'), 'false');
        secret = property('rcon.password'); if (!secret) throw issue('RCON_CONFIG_MISSING', 'New-world RCON password is missing.');
        rcon = new RconClient({ host: '127.0.0.1', port: RCON_PORT, password: secret });
        await budget(rcon.connect(), 'RCON connect', 7000, operation.signal);
        const players = await rcommand('list'); summary.playersBefore = players;
        const online = players.match(/^There are (\d+) of a max of \d+ players online:/);
        if (!online) throw issue('FIXTURE_PLAYER_LIST_UNKNOWN', 'The initial server player list was not a complete recognized response.');
        const listed = players.slice(players.indexOf(':') + 1).split(',').map(value => value.trim());
        if (listed.includes(AGENT)) throw issue('FIXTURE_BOT_ALREADY_ONLINE', 'The specifically named test bot is already online.');
        summary.otherPlayersPreserved = listed.filter(Boolean);
        launcher = new MctProductionLauncher({ agentId: AGENT, runId,
            botOptions: { host: '127.0.0.1', port: GAME_PORT, version: '1.20.1', username: AGENT, auth: 'offline', plugins: true },
            modelProvider: { async generate() { summary.modelRequests++; summary.realLlmInvoked = true; throw issue('MODEL_NOT_PERMITTED', 'This deterministic execution fixture never makes an LLM request.'); } },
            bootstrapOptions: { autoObserveWorld: false }, spawnTimeoutMs: 45000 });
        await budget(launcher.start(), 'real launcher start', 50000, operation.signal);
        ({ bot, bootstrap, authority } = launcher); authority = launcher.authority;
        assert.ok(bot?.entity && bootstrap && authority); assert.equal(bootstrap.authority, authority);
        port = new LocalCoordinationPort({ authority, identity: { actorId: AGENT, roles: ['agent'] } });
        offAuthority = authority.subscribe(event => authorityEvents.push(copy(event)));
        offBootstrap = bootstrap.subscribe(event => bootstrapEvents.push(copy(event)));
        for (const event of ['error', 'kicked', 'death', 'end']) bot.on(event, value => botEvents.push({ event, at: Date.now(), detail: redact(value?.message ?? String(value ?? '')) }));
        bot.on('windowOpen', window => windows.push({ kind: 'open', type: window.type, id: window.id, inventoryStart: window.inventoryStart, slots: window.slots.length }));
        bot.on('windowClose', window => windows.push({ kind: 'close', type: window?.type ?? null, id: window?.id ?? null }));
        const p = PLATFORM;
        // Load this small fixture area without global force-loads or risking a
        // fall while the elevated platform is being built.
        await rcommand(`gamemode spectator ${AGENT}`, { setup: true });
        await rcommand(`tp ${AGENT} ${p.spawn.x} ${p.spawn.y} ${p.spawn.z}`, { setup: true });
        await budget(bot.waitForChunksToLoad(), 'fixture chunk loading before construction', 15000, operation.signal);
        for (const text of [
            `fill ${p.from.x} ${p.from.y} ${p.from.z} ${p.to.x} ${p.to.y} ${p.to.z} minecraft:stone`,
            `fill ${p.from.x} ${p.from.y + 1} ${p.from.z} ${p.to.x} ${p.clearTopY} ${p.to.z} minecraft:air`,
            `tp ${AGENT} ${p.spawn.x} ${p.spawn.y} ${p.spawn.z}`, `gamemode survival ${AGENT}`,
            `effect give ${AGENT} minecraft:instant_health 1 1 true`,
            `clear ${AGENT}`, `give ${AGENT} minecraft:birch_planks 2`, `give ${AGENT} minecraft:stone_pickaxe{Damage:0} 1`,
        ]) await rcommand(text, { setup: true });
        const objectiveReply = await rcommand(`scoreboard objectives add ${objective} minecraft.crafted:minecraft.stick`, { setup: true });
        if (!objectiveReply.startsWith('Created new objective')) throw issue('FIXTURE_SCOREBOARD_FAILED', 'The run-owned crafted-stick objective was not created.');
        objectiveCreated = true; await rcommand(`scoreboard players set ${AGENT} ${objective} 0`, { setup: true });
        summary.fixture = { platform: copy(PLATFORM), inventoryGiven: [{ item: 'birch_planks', count: 2 }, { item: 'stone_pickaxe', count: 1, Damage: 0 }], scoreboardObjective: objective,
            retainsNewWorld: true, removesOnlyOwnedScoreboardOnExit: true, worldCopy: false, setupAndLossAreOperatorCommandsNotAgentActions: true };
        await budget(bot.waitForChunksToLoad(), 'new-world chunks', 15000, operation.signal);
        await waitFact(bot, () => inventoryCount(bot, 'birch_planks') === 2 && inventoryCount(bot, 'stone_pickaxe') === 1 && Math.hypot(bot.entity.position.x - p.spawn.x, bot.entity.position.y - p.spawn.y, bot.entity.position.z - p.spawn.z) < 0.3, 'Fixture inventory and teleport were not observed.', 12000, operation.signal);
        const initial = await independent('before-actions'); assert.equal(initial.planks, 2); assert.equal(initial.sticks, 0); assert.equal(initial.toolDamageKnown, true); assert.equal(initial.toolDamage, 0);
        const goalId = 'goal:scripted-execution', planId = 'plan:scripted-execution';
        const goalRef = { runId, goalId }, planRef = { ...goalRef, planId }, ref = taskId => ({ ...planRef, taskId });
        const contract = { id: goalId, objective: 'Script fixture: four crafted sticks and a known-used tool at the rendezvous while alive.', participants: [AGENT], acceptance: rootClause(), constraints: [], maxAgeMs: 5000 };
        summary.root = authority.openGoal(contract);
        const tasks = [
            { id: 'wait', objective: 'Script-selected real wait action', assignee: AGENT, acceptance: [alive('wait:alive')] },
            { id: 'navigate', objective: 'Script-selected real ten-block flat navigation', assignee: AGENT, dependencies: ['wait'], acceptance: [atTarget('navigate:arrival')] },
            { id: 'craft', objective: 'Script-selected one real hand recipe craft', assignee: AGENT, dependencies: ['navigate'], preconditions: [{ id: 'craft:planks', type: 'inventory', subject: AGENT, item: 'birch_planks', min: 2, dimension: 'overworld' }], acceptance: [{ id: 'craft:sticks', type: 'inventory', subject: AGENT, item: 'stick', min: 4, dimension: 'overworld' }] },
            { id: 'cancel', objective: 'Script-selected real SDK wait cancellation', assignee: AGENT, acceptance: [alive('cancel:alive')] },
        ];
        yes(await command('plan.create', planRef, { id: planId, goalId, objective: 'Explicit deterministic integration fixture, not autonomous decomposition.', members: [AGENT], tasks }));
        yes(await command('plan.commit', planRef)); for (const task of tasks) yes(await command('task.commit', ref(task.id)));
        const claims = {};
        async function claim(taskId) { const lease = yes(await command('task.claim', ref(taskId), { ttlMs: 120000 })); claims[taskId] = lease; return lease; }
        async function execute(taskId, capability, input) {
            const lease = claims[taskId] ?? await claim(taskId), intentId = `${runId}:intent:${taskId}`;
            const action = { taskRef: ref(taskId), lease: copy(lease), capability, input: copy(input), intentId, startedAt: Date.now() }; summary.actions.push(action);
            action.response = await budget(bootstrap.execute({ intentId, choice: { capability, input }, status: 'accepted' }, { taskRef: ref(taskId), lease }), `real ${capability}`, (input.timeoutMs ?? 10000) + 5000, operation.signal);
            action.endedAt = Date.now(); assert.equal(action.response.result?.ok, true, json(action.response)); await checkpoint(`${taskId}-executed`); return action.response;
        }
        async function verifyTask(taskId) {
            const lease = claims[taskId]; const outcome = yes(await command('task.verify', ref(taskId), { leaseId: lease.id, fence: lease.fence }));
            summary.verifications.push({ taskRef: ref(taskId), result: outcome }); assert.equal(outcome.result.verified, true, json(outcome)); return outcome;
        }
        const beforeRoot = yes(await command('goal.verify', goalRef)); summary.verifications.push({ goalRef, stage: 'before-actions', result: beforeRoot }); assert.equal(beforeRoot.verified, false);
        await execute('wait', 'wait', { durationMs: 100, timeoutMs: 3000 }); await verifyTask('wait');
        await execute('navigate', 'navigate', { target: copy(p.target), range: 1, timeoutMs: 25000 }); await verifyTask('navigate');
        const catalogObservation = launcher.worldAdapter.observe({ scope: 'crafting', item: 'stick', crafts: 1, maxRecipes: 32 });
        queries.push(copy(catalogObservation)); const catalog = catalogObservation.value;
        assert.equal(catalog?.ok, true, json(catalog));
        const suitable = catalog.recipes.filter(recipe => recipe.ready === true && recipe.requiresTable === false && recipe.output?.item === 'stick' && recipe.output?.perCraft === 4
            && recipe.ingredients.some(ingredient => ingredient.item === 'birch_planks' && ingredient.required === 2) && recipe.ingredients.every(ingredient => ingredient.missing === 0));
        assert.equal(suitable.length, 1, 'Script fixture requires exactly one observed feasible birch-plank hand recipe; there is no fallback selection.');
        summary.scriptRecipeSelection = { source: 'real_recipe_catalog', recipeId: suitable[0].recipeId, selector: 'unique feasible non-table stick recipe using exactly 2 birch_planks; SCRIPT-selected, not model-selected', recipe: copy(suitable[0]) };
        await execute('craft', 'craft', { item: 'stick', recipeId: suitable[0].recipeId, crafts: 1, timeoutMs: 12000 });
        await waitFact(bot, () => inventoryCount(bot, 'stick') === 4 && inventoryCount(bot, 'birch_planks') === 0, 'Craft output/ingredient consumption was not observed.', 7000, operation.signal);
        await verifyTask('craft'); const craftHistory = await query('task.get', ref('craft'));
        const rootPassed = yes(await command('goal.verify', goalRef)); summary.verifications.push({ goalRef, stage: 'after-real-actions', result: rootPassed }); assert.equal(rootPassed.verified, true, json(rootPassed));
        const serverPassed = await independent('after-real-actions'); assert.equal(serverPassed.rootConditions, true); assert.equal(serverPassed.sticks, 4); assert.equal(serverPassed.planks, 0);
        const craftedStat = await rcommand(`scoreboard players get ${AGENT} ${objective}`); summary.craftedStat = { raw: craftedStat };
        const escaped = objective.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = craftedStat.match(new RegExp(`^${AGENT} has (\\d+) \\[${escaped}\\]$`));
        assert.ok(match && Number(match[1]) > 0, 'Independent server crafted-stick statistic did not increase.'); summary.craftedStat.value = Number(match[1]);
        summary.scenarios.push({ name: 'real-wait-navigate-craft-root-and-independent-server', passed: true }); await checkpoint('root-passed');
        summary.lossInjection = { command: `clear ${AGENT} minecraft:stick 1`, response: await rcommand(`clear ${AGENT} minecraft:stick 1`, { setup: true }), operatorFixture: true };
        await waitFact(bot, () => inventoryCount(bot, 'stick') === 3, 'One-item partial loss was not observed.', 7000, operation.signal);
        const rootLost = yes(await command('goal.verify', goalRef)); summary.verifications.push({ goalRef, stage: 'after-partial-loss', result: rootLost }); assert.equal(rootLost.verified, false);
        const serverLost = await independent('after-partial-loss'); assert.equal(serverLost.sticks, 3); assert.equal(serverLost.rootConditions, false);
        const historyKept = await query('task.get', ref('craft')); assert.equal(historyKept.status, 'verified'); assert.deepEqual(historyKept.verification, craftHistory.verification);
        assert.equal(rootPassed.verified, true, 'Historical root receipt was mutated.'); summary.scenarios.push({ name: 'partial-current-loss-fails-root-without-erasing-history', passed: true });
        const cancelLease = await claim('cancel'), cancelIntent = `${runId}:intent:cancel-sdk`, started = {};
        let unsubscribeStart;
        const admittedStart = new Promise(resolveStart => { unsubscribeStart = authority.subscribe(event => { if (event.type === 'action.started' && event.payload.intentId === cancelIntent) { started.actionId = event.payload.actionId; resolveStart(); } }); });
        const cancelPending = bootstrap.execute({ intentId: cancelIntent, choice: { capability: 'wait', input: { durationMs: 12000, timeoutMs: 15000 } }, status: 'accepted' }, { taskRef: ref('cancel'), lease: cancelLease });
        try {
            await budget(admittedStart, 'cancel action physical-start receipt', 6000, operation.signal);
            await waitFact(bot, () => launcher.capabilityFacade.active.size > 0, 'Real facade did not enter the cancellable wait.', 5000, operation.signal);
            summary.cancel = { intentId: cancelIntent, actionId: started.actionId, taskRef: ref('cancel'), lease: copy(cancelLease), realFacadeActiveAtCancel: launcher.capabilityFacade.active.size };
            bootstrap.runtime.cancelIntent(cancelIntent, 'scripted SDK cancellation fixture');
            summary.cancel.response = await budget(cancelPending, 'cancelled SDK feedback', 7000, operation.signal);
            assert.equal(summary.cancel.response.result?.ok === true, false, json(summary.cancel.response));
            await waitFact(bot, () => launcher.capabilityFacade.isDrained() && !authority.bodySlots.has(AGENT), 'Cancelled wait did not drain its body slot.', 7000, operation.signal);
            await bootstrap.runtime.flush();
        } finally { unsubscribeStart?.(); }
        yes(await command('task.release', ref('cancel'), { leaseId: cancelLease.id, fence: cancelLease.fence }));
        const beforeActions = authority.snapshot().actions.length, beforeTrusted = observed();
        const stale = await command('action.admit', ref('cancel'), { actionId: `${runId}:forbidden-stale`, intentId: `${runId}:forbidden-stale`, runtimeGeneration: bootstrap.runtime.state.generation, leaseId: cancelLease.id, fence: cancelLease.fence });
        assert.equal(stale.ok, false, json(stale)); assert.equal(authority.snapshot().actions.length, beforeActions); assert.equal(observed(), beforeTrusted);
        summary.staleLeaseGate = { response: stale, actionCountUnchanged: true, trustedEvidenceUnchanged: true }; summary.scenarios.push({ name: 'real-sdk-cancel-drains-and-released-lease-cannot-admit-sdk', passed: true });
        summary.finalRoot = await query('goal.get', goalRef); summary.finalTasks = await query('task.list', { runId, goalId });
        assert.equal(summary.modelRequests, 0); assert.equal(summary.realLlmInvoked, false);
        assert.ok(['wait', 'navigate', 'craft'].every(capability => summary.actions.some(action => action.capability === capability && action.response.result?.ok === true)));
        summary.passed = true;
    } catch (error) {
        summary.error = { code: error.code ?? 'REAL_UNIFIED_PROBE_FAILED', message: redact(error.message), stack: redact(error.stack ?? '') };
        summary.passed = false;
        try { if (bot?.entity) summary.failureObservation = launcher.worldAdapter.read({ scope: 'self' }); } catch (readError) { summary.failureObservationError = redact(readError.message); }
        try { summary.serverLogTail = (await readFile(join(SERVER_DIRECTORY, 'logs/latest.log'), 'utf8')).split(/\r?\n/).slice(-100).map(redact); } catch { /* still preserve the original failure */ }
    } finally {
        clearTimeout(deadline); process.removeListener('SIGINT', signalAbort); process.removeListener('SIGTERM', signalAbort);
        try { if (authority) await persist('authority-before-cleanup.json', authority.snapshot()); } catch (error) { summary.cleanup.snapshotError = redact(error.message); }
        try { await budget(launcher?.stop({ reason: 'real_unified_script_fixture_finished' }), 'launcher cleanup', 12000); summary.cleanup.launcherStopped = Boolean(launcher); } catch (error) { summary.cleanup.launcherError = redact(error.message); summary.passed = false; try { launcher?.bot?.end?.('fixture_cleanup'); } catch {} }
        if (objectiveCreated && rcon?.socket) { try { summary.cleanup.scoreboard = (await budget(rcon.command(`scoreboard objectives remove ${objective}`), 'owned scoreboard cleanup', 5000)).body; } catch (error) { summary.cleanup.scoreboardError = redact(error.message); } }
        try { if (rcon?.socket) summary.cleanup.serverStillResponding = (await budget(rcon.command('list'), 'server still responding', 5000)).body; } catch (error) { summary.cleanup.serverProbeError = redact(error.message); }
        try { const socket = rcon?.socket; rcon?.close(); socket?.destroy(); summary.cleanup.rconClosed = true; } catch (error) { summary.cleanup.rconError = redact(error.message); }
        offBootstrap?.(); offAuthority?.(); summary.cleanup.serverStopRequested = false; summary.cleanup.worldDeletedOrRestored = false;
        summary.finishedAt = new Date().toISOString(); summary.evidenceDirectory = directory;
        await checkpoint('finished');
    }
    console.log(JSON.stringify({ event: 'real-unified-execution.finished', runId, passed: summary.passed, realMinecraft: true, realLlmInvoked: summary.realLlmInvoked, autonomousLlmProof: false, scenarios: summary.scenarios, summaryPath: join(directory, 'summary.json'), error: summary.error ? { code: summary.error.code, message: summary.error.message } : null }));
    return summary;
}

const invoked = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invoked) {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--execute') {
        const summary = await runRealUnifiedExecution(); if (!summary.passed) process.exitCode = 1;
    } else if (args.length === 0 || args.length === 1 && args[0] === '--help') {
        console.log('Lead-only scripted real Minecraft integration fixture. No LLM. Run explicitly: node tools/mct-rewrite/real-unified-execution.mjs --execute\nFixed target: new run/unified-goal-20261109-1.20.1, game 25589, RCON 25579. Leaves server/world running and preserves all failure evidence.');
    } else { throw issue('INVALID_ARGUMENT', 'Use --help or the explicit --execute flag.'); }
}
