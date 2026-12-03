// Explicit deterministic diagnostic fixture. Never calls a paid model and is
// never counted as autonomous navigation or a natural-travel success.
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile, open, stat } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { resolve, join } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { awaitNativeObserver } from './observer-preflight.mjs';
const args = process.argv.slice(2);
if (!args.includes('--execute')) { console.log('Usage: node tools/mct-rewrite/real-water-observer.mjs --execute'); process.exit(0); }
const stamp = new Date().toISOString(), suffix = stamp.replace(/\D/g, '').slice(4, 14), runId = `run:water-observer-${stamp.replace(/[:.]/g, '-')}`;
const directory = resolve('run/evidence', runId.replaceAll(':', '_')), agentIds = [`WaterA${suffix}`, `WaterB${suffix}`];
await mkdir(directory, { recursive: true });
const stream = await open(join(directory, 'events.jsonl'), 'a');
let recording = Promise.resolve(), entry, rcon, gate, off;
const summary = { runId, directory, agentIds, startedAt: stamp, realMinecraft: true, realLlmInvoked: false, modelRequests: 0, autonomousLlmProof: false, fixtureKind: 'explicit_program_selected_diagnostics', setupCommands: [], checks: [], passed: false };
const append = value => { recording = recording.then(() => stream.appendFile(JSON.stringify(value) + '\n')); };
async function command(text) { let timer; try { return (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RCON timeout')), 7000); })])).body; } finally { clearTimeout(timer); } }
function waitFor(bot, predicate, label, timeoutMs = 15000) {
    return new Promise((resolveWait, reject) => {
        let timer, interval, done = false;
        const clean = () => { clearTimeout(timer); clearInterval(interval); for (const event of ['physicsTick', 'health', 'breath', 'respawn', 'death', 'move']) bot.removeListener(event, check); };
        const finish = (error) => { if (done) return; done = true; clean(); error ? reject(error) : resolveWait(true); };
        const check = () => { try { if (predicate()) finish(); } catch (error) { finish(error); } };
        for (const event of ['physicsTick', 'health', 'breath', 'respawn', 'death', 'move']) bot.on(event, check);
        timer = setTimeout(() => finish(new Error(label)), timeoutMs); interval = setInterval(check, 100); check();
    });
}
try {
    const properties = await readFile('run/unified-goal-20261109-1.20.1/server.properties', 'utf8'), password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
    if (!password || !/^server-port=25589$/m.test(properties)) throw new Error('Dedicated server mismatch.');
    rcon = new RconClient({ host: '127.0.0.1', port: 25579, password }); await rcon.connect();
    entry = await createProductionEntry({ config: { runId, agents: agentIds.map(agentId => ({ agentId, minecraft: { host: '127.0.0.1', port: 25589, version: '1.20.1', auth: 'offline', username: agentId, plugins: true } })), transport: { host: '127.0.0.1', port: 0, members: agentIds } },
        launcherOverrides: { modelProvider: { async generate() { summary.modelRequests++; throw new Error('MODEL_FORBIDDEN_IN_FIXTURE'); } } } });
    off = entry.authority.subscribe(append); await entry.host.start();
    for (const [index, launcher] of entry.launchers.entries()) {
        for (const text of [`gamemode spectator ${launcher.agentId}`, `tp ${launcher.agentId} ${63.5 + index * 2} 160 65.5`]) summary.setupCommands.push(await command(text));
        await launcher.bot.waitForChunksToLoad();
    }
    for (const text of ['fill 60 159 60 80 159 72 stone', 'fill 60 160 60 80 166 72 air', 'fill 90 150 60 96 160 66 glass', 'fill 91 151 61 95 161 65 air', 'fill 91 151 61 95 157 65 water']) summary.setupCommands.push(await command(text));
    for (const [index, launcher] of entry.launchers.entries()) {
        summary.setupCommands.push(await command(`tp ${launcher.agentId} ${63.5 + index * 2} 160 65.5`)); summary.setupCommands.push(await command(`gamemode survival ${launcher.agentId}`));
        await waitFor(launcher.bot, () => Math.abs(launcher.bot.entity.position.y - 160) < 0.1, 'Dry fixture position missing.');
    }
    const root = { id: 'goal:observer-fixture', objective: 'PROGRAM SELECTED OBSERVATION DIAGNOSTIC: shared typed destination and a real preview. Not LLM planning.', participants: agentIds,
        acceptance: [{ type: 'position', subject: 'each', target: { x: 73.5, y: 160, z: 65.5 }, radius: 2, dimension: 'overworld' }], constraints: [{ type: 'health', subject: 'each', min: 1, dimension: 'overworld' }] };
    entry.authority.openGoal(root);
    gate = awaitNativeObserver({ httpServer: entry.socketHost.httpServer, runId, agentIds, timeoutMs: 240000 });
    const descriptor = { runId, agentIds, directory, endpoint: `http://127.0.0.1:${entry.socketHost.httpServer.address().port}/snapshot`, phase: 'waiting_native_observer_no_model', paidCallsStarted: false };
    await writeFile(resolve('run/evidence/observer-fix-active.json'), JSON.stringify(descriptor, null, 2) + '\n');
    await writeFile(join(directory, 'observer-endpoint.json'), JSON.stringify(descriptor, null, 2) + '\n');
    console.log(JSON.stringify({ event: 'observer.fixture_required', ...descriptor }));
    summary.observerPreflight = await gate.promise;
    for (const launcher of entry.launchers) {
        await launcher.bootstrap.observe({ scope: 'self' });
        launcher.bootstrap.recordDecisionEvent('autonomy.goal.context', { context: { goal: root, goalId: root.id, agentId: launcher.agentId } });
        const result = await launcher.worldAdapter.previewNavigation({ target: { x: 73.5, y: 160, z: 65.5 }, range: 1.5, timeoutMs: 5000 });
        assert.equal(result.status, 'reachable', JSON.stringify(result));
        launcher.bootstrap.recordDecisionEvent('autonomy.goal.preview', { goalId: root.id, result: { status: 'reachable', target: { x: 73.5, y: 160, z: 65.5 }, preview: result } });
    }
    summary.checks.push({ name: 'actual-native-client-applied-same-run-both-agents', passed: true });
    const a = entry.launchers[0], bot = a.bot;
    summary.drySelf = await a.bootstrap.observe({ scope: 'self' });
    summary.dryTerrain = await a.worldAdapter.terrainQuery({ bbox: { minX: 63, maxX: 65, minZ: 64, maxZ: 66 }, resolution: 1, maxCells: 32 });
    assert.ok(summary.dryTerrain.cells.every(cell => !cell.unknown && cell.passable && cell.headClear), 'Loaded dry platform must not inherit an out-of-world unknown ceiling.');
    summary.checks.push({ name: 'actual-loaded-dry-terrain-is-known-and-passable', passed: true });
    summary.setupCommands.push(await command(`tp ${a.agentId} 93.5 154 63.5`));
    await bot.waitForChunksToLoad();
    await waitFor(bot, () => bot.entity.position.x > 90 && Number.isFinite(bot.oxygenLevel) && bot.oxygenLevel < 20, 'Real breath did not decrease under water.', 15000);
    summary.wetSelf = await a.bootstrap.observe({ scope: 'self' });
    const wet = (summary.wetSelf.observations ?? summary.wetSelf).find(row => row.kind === 'self_state').value;
    assert.equal(wet.inWater, true); assert.equal(wet.submerged, true); assert.equal(wet.feetLiquid, true); assert.equal(wet.headLiquid, true);
    assert.ok(wet.oxygenLevel < 20 && wet.oxygenLevel >= 0);
    summary.independentAir = await command(`data get entity ${a.agentId} Air`);
    summary.independentWetPosition = await command(`data get entity ${a.agentId} Pos`);
    summary.liquidTerrain = await a.worldAdapter.terrainQuery({ bbox: { minX: 92, maxX: 94, minZ: 62, maxZ: 64 }, resolution: 1, maxCells: 32 });
    assert.ok(summary.liquidTerrain.cells.some(cell => cell.hazards?.includes('water')), 'Water over solid floor must survive actual surface query.');
    summary.checks.push({ name: 'actual-submerged-self-oxygen-and-independent-server-Air', passed: true }, { name: 'actual-water-column-reaches-terrain-hazards', passed: true });
    summary.setupCommands.push(await command(`tp ${a.agentId} 63.5 160 65.5`));
    await waitFor(bot, () => bot.entity.position.y >= 159.9 && bot.oxygenLevel === 20, 'Breath did not recover after explicit diagnostic teleport.');
    const beforeLife = a.bootstrap.lifeSnapshot(); summary.lifeBefore = beforeLife;
    summary.setupCommands.push(await command(`kill ${a.agentId}`));
    await waitFor(bot, () => { const state = a.bootstrap.lifeSnapshot(); return state.deathCount === beforeLife.deathCount + 1 && state.respawnCount >= beforeLife.respawnCount + 1 && bot.health > 0; }, 'Death+automatic respawn not represented durably.', 15000);
    summary.lifeAfter = a.bootstrap.lifeSnapshot(); assert.ok(summary.lifeAfter.lifeEpoch > beforeLife.lifeEpoch);
    assert.ok(summary.lifeAfter.lastDeath && summary.lifeAfter.lastRespawn);
    summary.checks.push({ name: 'real-death-and-sdk-respawn-remain-visible-after-health20', passed: true });
    summary.setupCommands.push(await command(`tp ${a.agentId} 63.5 160 65.5`));
    await waitFor(bot, () => Math.abs(bot.entity.position.y - 160) < 0.1, 'Fixture restore position not observed.');
    await command('gamemode spectator MCT_TravelView'); await command('tp MCT_TravelView 68 166 58 0 30');
    for (const launcher of entry.launchers) {
        await launcher.bootstrap.observe({ scope: 'self' });
        launcher.bootstrap.recordDecisionEvent('autonomy.goal.context', { context: { goal: root, goalId: root.id, agentId: launcher.agentId } });
        const result = await launcher.worldAdapter.previewNavigation({ target: { x: 73.5, y: 160, z: 65.5 }, range: 1.5, timeoutMs: 5000 });
        launcher.bootstrap.recordDecisionEvent('autonomy.goal.preview', { goalId: root.id, result: { status: 'reachable', target: { x: 73.5, y: 160, z: 65.5 }, preview: result } });
    }
    summary.afterFactsNativeReceipt = await awaitNativeObserver({ httpServer: entry.socketHost.httpServer, runId, agentIds,
        minimumSequence: entry.socketHost.transport.snapshot().sequence, timeoutMs: 20000 }).promise;
    await writeFile(join(directory, 'native-snapshot.json'), JSON.stringify(entry.socketHost.transport.snapshot(), null, 2) + '\n');
    const screenshot = join(directory, 'connected-water-life.png');
    await new Promise((resolveShot, reject) => {
        const child = spawn('pwsh', ['-NoProfile', '-File', resolve('tools/mct-mvp/mct.ps1'), 'screenshot', '--client', 'fabric-mindcraft-mvp-1.20.1', '--output', screenshot, '--timeout', '20'], { stdio: 'inherit' });
        child.once('error', reject); child.once('exit', code => code === 0 ? resolveShot() : reject(new Error(`Native screenshot exited ${code}`)));
    });
    assert.ok((await stat(screenshot)).size > 1000); summary.screenshot = screenshot;
    summary.visualReview = 'Captured while connected; Lead must inspect the image separately before claiming visual acceptance.';
    summary.passed = true;
} catch (error) { summary.error = { code: error.code ?? 'REAL_FIXTURE_FAILED', message: error.message, stack: error.stack }; }
finally {
    gate?.cancel(); try { await entry?.host.stop('water_observer_fixture_complete'); summary.hostStopped = Boolean(entry); } catch (error) { summary.cleanupError = error.message; }
    off?.(); rcon?.close(); await recording; await stream.close(); summary.finishedAt = new Date().toISOString();
    summary.passed = summary.passed && summary.hostStopped && !summary.cleanupError && summary.modelRequests === 0;
    await writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify({ event: 'water-observer.finished', directory, passed: summary.passed, checks: summary.checks, modelRequests: summary.modelRequests, error: summary.error ?? null }));
if (!summary.passed) process.exitCode = 1;
