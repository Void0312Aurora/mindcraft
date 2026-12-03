// One bounded observational travel trial. No model task, route or waypoint is supplied.
import { readFile, mkdir, open, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { parseInventorySnbt } from './stone-set-acceptance.mjs';
import { serverPosition, serverHealth, serverDimension, distance, horizontal, trajectoryMetrics } from './travel-observations.mjs';
import { awaitNativeObserver } from './observer-preflight.mjs';

const args = process.argv.slice(2);
if (!args.includes('--execute')) { console.log('Usage: node tools/mct-rewrite/real-unified-travel.mjs --execute [--distance 200] [--max-tokens 1500000] [--max-duration-ms 1200000] [--max-output-tokens 8192]'); process.exit(0); }
const flag = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args[i + 1]; };
const length = Number(flag('--distance', 200)), maxTotalTokens = Number(flag('--max-tokens', 1500000)), maxDurationMs = Number(flag('--max-duration-ms', 1200000)), maxOutputTokens = Number(flag('--max-output-tokens', 8192));
if (!Number.isSafeInteger(length) || length < 150 || length > 200 || !Number.isSafeInteger(maxTotalTokens) || maxTotalTokens < 10000 || maxTotalTokens > 2000000 || !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 10000 || maxDurationMs > 1800000 || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1024 || maxOutputTokens > 16384) throw new Error('Outside this short-travel trial hard bounds.');
const stamp = new Date().toISOString(), suffix = stamp.replace(/\D/g, '').slice(4, 14);
const agentIds = [`T200A${suffix}`, `T200B${suffix}`], observer = 'MCT_TravelView';
const runId = `run:unified-travel-${length}-${stamp.replace(/[:.]/g, '-')}`, directory = resolve('run/evidence', runId.replaceAll(':', '_'));
await mkdir(directory, { recursive: true });
const eventsFile = await open(join(directory, 'events.jsonl'), 'a'), trajectoryFile = await open(join(directory, 'trajectory.jsonl'), 'a');
const limits = { maxTotalTokens, maxDurationMs, maxDecisions: 160, maxActions: 64, maxOutputTokens };
const summary = { runId, mode: 'travel', scenario: 'short-cooperative-travel', startedAt: stamp, agentIds, realMinecraft: true, realLlmInvoked: false, limits, requestedDistance: length,
    setup: { server: 'unified-goal-20261109-1.20.1', minecraftVersion: '1.20.1', reusedNaturalTestWorld: true, itemsGiven: 0, blocksCreated: 0, taskTreeProvided: false, routeProvided: false, waypointProvided: false, botTeleports: 0, observerOnlyTeleports: true },
    setupCommands: [], decisions: [], actions: [], feedbackErrors: [], previews: [], deaths: Object.fromEntries(agentIds.map(id => [id, 0])), initialWorld: {}, finalWorld: {}, success: false };
let entry, sampler, offAuthority, observerGate, recording = Promise.resolve(), recorderFailure = null, rcon;
const samples = [], unsubscribe = [];
function append(handle, value) {
    recording = recording.then(() => handle.appendFile(JSON.stringify(value) + '\n')).catch(error => {
        recorderFailure ??= error.message; void entry?.host.stopGoal('travel_recorder_failed').catch(() => {});
    });
}
function record(event) {
    append(eventsFile, event);
    if (event.type === 'autonomy.goal.decision') {
        summary.realLlmInvoked = true; summary.decisions.push({ agentId: event.agentId, ...event.payload });
        console.log(JSON.stringify({ event: 'travel.decision', agentId: event.agentId, index: summary.decisions.length, choice: event.payload.decision?.choice, usage: event.payload.usage }));
    }
    if (event.type === 'autonomy.goal.action') { summary.actions.push({ agentId: event.agentId, ...event.payload }); console.log(JSON.stringify({ event: 'travel.action', agentId: event.agentId, ...event.payload })); }
    if (event.type === 'autonomy.goal.preview') summary.previews.push({ agentId: event.agentId, at: event.at, ...event.payload });
    if (event.type === 'autonomy.goal.tool_result' && event.payload.result?.ok === false) {
        const row = { agentId: event.agentId, at: event.at, choice: event.payload.choice, result: event.payload.result };
        summary.feedbackErrors.push(row); console.log(JSON.stringify({ event: 'travel.feedback', ...row }));
    }
}
async function command(text) {
    let timer;
    try { return (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RCON request timeout')), 6000); })])).body; }
    finally { clearTimeout(timer); }
}
async function serverRead(agentId) {
    const startedAt = Date.now(), raw = {};
    for (const field of ['Pos', 'Health', 'Dimension', 'Inventory']) raw[field] = await command(`data get entity ${agentId} ${field}`);
    const inventory = parseInventorySnbt(raw.Inventory);
    if (inventory.status !== 'known') throw new Error('Independent Inventory incomplete.');
    return { startedAt, endedAt: Date.now(), raw, position: serverPosition(raw.Pos, agentId), health: serverHealth(raw.Health, agentId), dimension: serverDimension(raw.Dimension, agentId), inventory,
        atomic: false, source: 'server RCON complete entity values after SDK drain; sequential read window, not same-tick snapshot' };
}
function sample() {
    const agents = {};
    for (const launcher of entry.launchers) {
        const bot = launcher.bot, p = bot?.entity?.position;
        agents[launcher.agentId] = { position: p && [p.x, p.y, p.z].every(Number.isFinite) ? { x: p.x, y: p.y, z: p.z } : null,
            health: Number.isFinite(bot?.health) ? bot.health : null, dimension: bot?.game?.dimension ?? null,
            oxygenLevel: Number.isFinite(bot?.oxygenLevel) ? bot.oxygenLevel : null, inWater: typeof bot?.entity?.isInWater === 'boolean' ? bot.entity.isInWater : null,
            life: launcher.bootstrap.lifeSnapshot?.() ?? null };
    }
    const row = { at: Date.now(), source: 'passive live bot fields; never appended as trusted evidence or fed to decisions', agents };
    samples.push(row); append(trajectoryFile, row);
}
try {
    const properties = await readFile('run/unified-goal-20261109-1.20.1/server.properties', 'utf8');
    const password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
    if (!password || !/^server-port=25589$/m.test(properties) || !/^rcon.port=25579$/m.test(properties)) throw new Error('Dedicated local server contract differs.');
    rcon = new RconClient({ host: '127.0.0.1', port: 25579, password }); await rcon.connect();
    summary.playersBefore = await command('list');
    summary.setupCommands.push(await command('difficulty peaceful'));
    const modelConfig = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8')).model;
    const profile = { ...modelConfig, params: { ...(modelConfig.params ?? {}), max_tokens: maxOutputTokens } };
    summary.model = { api: profile.api, model: profile.model, thinking: profile.params.thinking ?? null, reasoning_effort: profile.params.reasoning_effort ?? null, maxOutputTokens };
    entry = await createProductionEntry({ config: { runId, agents: agentIds.map(agentId => ({ agentId, minecraft: { host: '127.0.0.1', port: 25589, version: '1.20.1', auth: 'offline', username: agentId, plugins: true } })),
        model: { providerName: `configured:${profile.api}`, profile }, runtime: { autoObserveWorld: true }, transport: { host: '127.0.0.1', port: 0, members: agentIds } }, hostOptions: { groupBudgetOptions: limits } });
    offAuthority = entry.authority.subscribe(record); await entry.host.start();
    observerGate = awaitNativeObserver({ httpServer: entry.socketHost.httpServer, runId, agentIds, timeoutMs: 240000,
        onRequest: received => append(eventsFile, { type: 'travel.observer_preflight', payload: received }) });
    const descriptor = { runId, agentIds, directory, endpoint: `http://127.0.0.1:${entry.socketHost.httpServer.address().port}/snapshot`, phase: 'waiting_for_native_observer', paidCallsStarted: false };
    await writeFile(join(directory, 'observer-endpoint.json'), JSON.stringify(descriptor, null, 2) + '\n');
    await writeFile(resolve('run/evidence/travel-fix-active.json'), JSON.stringify(descriptor, null, 2) + '\n');
    console.log(JSON.stringify({ event: 'travel.observer_required', ...descriptor }));
    summary.observerPreflight = await observerGate.promise;
    summary.setupCommands.push(await command(`gamemode spectator ${observer}`));
    summary.playersBeforeGoal = await command('list');
    if (!summary.playersBeforeGoal.includes(observer)) throw new Error('Own observer must be online for independent target-height survey.');
    for (const launcher of entry.launchers) {
        summary.setupCommands.push(await command(`gamemode survival ${launcher.agentId}`));
        summary.setupCommands.push(await command(`clear ${launcher.agentId}`));
        summary.initialWorld[launcher.agentId] = await serverRead(launcher.agentId);
        if (summary.initialWorld[launcher.agentId].inventory.inventory.length) throw new Error('Initial empty inventory not independently established.');
        const onDeath = () => {
            summary.deaths[launcher.agentId]++; append(eventsFile, { type: 'travel.passive_death', agentId: launcher.agentId, at: Date.now() });
            // This trial explicitly requires zero deaths. End a failed trial,
            // without reviving, replanning or retrying on the model's behalf.
            summary.testStopReason ??= 'zero_death_acceptance_failed';
            void entry.host.stopGoal('test_zero_death_acceptance_failed').catch(error => { summary.stopError = error.message; });
        };
        launcher.bot.on('death', onDeath); unsubscribe.push(() => launcher.bot.removeListener('death', onDeath));
    }
    const starts = agentIds.map(id => summary.initialWorld[id].position), dimension = summary.initialWorld[agentIds[0]].dimension;
    if (dimension !== 'overworld' || agentIds.some(id => summary.initialWorld[id].dimension !== dimension)) throw new Error('Participants not in the baseline overworld.');
    const x = Math.floor(Math.max(...starts.map(p => p.x))) + length + 0.5, z = Math.floor(starts[0].z) + 0.5;
    let surveyed;
    const forceloadAdded = await command(`forceload add ${Math.floor(x)} ${Math.floor(z)}`);
    summary.setupCommands.push(forceloadAdded);
    if (!forceloadAdded.includes('Marked chunk')) throw new Error('Target chunk ownership not established; no existing forced chunk is removed.');
    try {
        summary.setupCommands.push(await command(`execute as ${observer} positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves run tp @s ~ ~ ~`));
        const raw = await command(`data get entity ${observer} Pos`); surveyed = { raw, position: serverPosition(raw, observer) };
    } finally { summary.setupCommands.push(await command(`forceload remove ${Math.floor(x)} ${Math.floor(z)}`)); }
    const target = surveyed.position, radius = 5;
    if (Math.abs(target.x - x) > 0.01 || Math.abs(target.z - z) > 0.01) throw new Error('Target heightmap survey did not reach the specified horizontal endpoint.');
    summary.targetSurvey = { ...surveyed, method: 'Only final endpoint x/z selected at fixed eastward distance; observer samples server heightmap. No route terrain, waypoints or task strategy provided.' };
    summary.initialDistances = Object.fromEntries(agentIds.map(id => [id, { horizontal: horizontal(summary.initialWorld[id].position, target), threeDimensional: distance(summary.initialWorld[id].position, target) }]));
    if (Object.values(summary.initialDistances).some(row => row.horizontal < length - 10 || row.horizontal > length + 30)) throw new Error('Both participants must start approximately the specified horizontal distance away; no short-circuit saved-player trial.');
    summary.setupCommands.push(await command(`tp ${observer} ${starts[0].x} ${starts[0].y + 15} ${starts[0].z - 8}`));
    const root = { id: 'goal:short-cooperative-travel', objective: `Travel together as two independent agents across the natural terrain to the specified shared destination approximately ${length} horizontal blocks away. Both participants must arrive alive at the same time. Jointly choose and commit a shared plan, meaningful typed tasks and assignments. Exchange actual position, route, blockage or progress facts through messages and consume one another's messages. You own information gathering, route and waypoint selection, coordination, waiting/rejoining choices and failure recovery. No task tree, route, waypoint or scripted retry is supplied. Maintain awareness of the other participant; choose how to respond to separation. Query and act through the registered tools and explicitly claim your task before body motion. Request current root verification when both are at the destination. This is a bounded peaceful travel test, not a resource delivery task.`,
        participants: agentIds, acceptance: [{ id: 'both-at-destination', type: 'position', subject: 'each', target, radius, dimension }], constraints: [{ id: 'both-alive', type: 'health', subject: 'each', min: 1, dimension }], maxAgeMs: 5000 };
    summary.rootContract = root; summary.goalStartedAt = new Date().toISOString();
    await writeFile(join(directory, 'setup.json'), JSON.stringify(summary, null, 2) + '\n');
    console.log(JSON.stringify({ event: 'travel.started', runId, directory, agentIds, target, initialDistances: summary.initialDistances, limits }));
    sample(); sampler = setInterval(sample, 1000);
    summary.result = await entry.host.startGoal(root, { ...limits, modelTimeoutMs: 90000, toolTimeoutMs: 20000, actionTimeoutMs: 45000, maxWaitMs: 5000, historyLimit: 16, onEvent: record });
    clearInterval(sampler); sampler = null; sample();
    summary.authority = entry.authority.snapshot(); summary.messages = [...entry.authority.messages.values()];
    for (const id of agentIds) { try { summary.finalWorld[id] = await serverRead(id); } catch (error) { summary.finalWorld[id] = { status: 'unknown', error: error.message }; } }
    const finalChecks = Object.fromEntries(agentIds.map(id => { const world = summary.finalWorld[id], remaining = distance(world.position, target); return [id, { known: Boolean(world.position), distance: remaining, verified: remaining !== null && remaining <= radius && world.health > 0 && world.dimension === dimension }]; }));
    summary.independentAcceptance = { verified: Object.values(finalChecks).every(row => row.verified), participants: finalChecks, simultaneousByRoot: summary.result.verification?.verified === true, sequentialServerRead: true };
    const plans = summary.authority.plans.filter(plan => plan.goalId === root.id), tasks = plans.flatMap(plan => plan.tasks);
    const successfulNavigation = summary.actions.filter(action => action.capability === 'navigate' && action.result?.ok === true);
    const sharedExecutedPlans = plans.filter(plan => agentIds.every(id => plan.members.includes(id) && plan.commitments[id]?.accepted === true && successfulNavigation.some(action => action.agentId === id && action.taskRef?.planId === plan.id)));
    const directedConsumed = summary.messages.flatMap(message => message.recipientIds.filter(id => message.acknowledgements[id]?.stage === 'consumed').map(recipientId => ({ messageId: message.id, senderId: message.senderId, recipientId })));
    summary.coordinationObserved = { planCount: plans.length, taskCount: tasks.length, dependencyCount: tasks.reduce((n, task) => n + task.dependencies.length, 0), taskStates: tasks.map(task => ({ planId: task.planId, taskId: task.id, assignee: task.assignee, status: task.status, verificationMode: task.verificationMode })), sharedExecutedPlanIds: sharedExecutedPlans.map(plan => plan.id), directedConsumed };
    summary.cooperationAcceptance = { modelCreatedPlan: summary.decisions.some(event => event.decision?.choice?.input?.type === 'plan.create'), sharedPlanActuallyExecutedByBoth: sharedExecutedPlans.length > 0,
        bothPhysicallyNavigated: agentIds.every(id => successfulNavigation.some(action => action.agentId === id)), bothReceivedAndConsumedPeerMessage: agentIds.every(id => directedConsumed.some(edge => edge.recipientId === id && edge.senderId !== id)), atLeastOneTypedTaskVerified: tasks.some(task => task.status === 'verified') };
    summary.success = summary.result.status === 'succeeded' && summary.result.verification?.verified === true && summary.independentAcceptance.verified && Object.values(summary.cooperationAcceptance).every(Boolean) && Object.values(summary.deaths).every(count => count === 0) && !recorderFailure;
} catch (error) { summary.error = { code: error.code ?? 'TRAVEL_TRIAL_FAILED', message: error.message, stack: error.stack }; }
finally {
    // Cancel only an unresolved preflight; resolved gates already removed listeners.
    observerGate?.cancel();
    clearInterval(sampler); for (const off of unsubscribe) off();
    if (entry && samples.length) {
        summary.trajectory = Object.fromEntries(agentIds.map(id => [id, trajectoryMetrics(samples, id, summary.rootContract?.acceptance[0].target ?? null, summary.initialWorld[id]?.position)]));
        const separations = samples.map(row => distance(row.agents[agentIds[0]]?.position, row.agents[agentIds[1]]?.position)).filter(value => value !== null);
        summary.groupSeparation = { validSamples: separations.length, max: separations.length ? Math.max(...separations) : null, final: separations.at(-1) ?? null, samplesOver32Blocks: separations.filter(value => value > 32).length, constraint: false, note: 'Diagnostic only; no scripted following, separation threshold or automatic rejoin was enforced.' };
    }
    try { await entry?.host.stop('short_travel_observation_finished'); summary.hostStopped = Boolean(entry); } catch (error) { summary.cleanupError = error.message; }
    offAuthority?.(); rcon?.close(); await recording; await eventsFile.close(); await trajectoryFile.close();
    summary.recorderFailure = recorderFailure; summary.finishedAt = new Date().toISOString();
    summary.success = summary.success && summary.hostStopped === true && !summary.cleanupError && !recorderFailure;
    summary.verdict = { worldGoalAchieved: summary.result?.verification?.verified === true && summary.independentAcceptance?.verified === true, cooperativeTravelAccepted: summary.success,
        billingComplete: summary.result?.budget?.accountingIncomplete === false, noAutomatic800Run: true, noAutomaticBudgetIncrease: true };
    await writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify({ event: 'travel.finished', directory, success: summary.success, verdict: summary.verdict, result: summary.result?.status, decisions: summary.decisions.length, actions: summary.actions.length, budget: summary.result?.budget, trajectory: summary.trajectory, groupSeparation: summary.groupSeparation, error: summary.error ?? null }));
if (!summary.success) process.exitCode = 1;
