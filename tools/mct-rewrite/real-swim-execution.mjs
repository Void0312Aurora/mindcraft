// Real Fabric 1.20.1, model-free diagnostic. All targets and terrain below are
// explicit fixtures. This proves an execution skill, not autonomous LLM travel.
import assert from 'node:assert/strict';
import { mkdir, readFile, open, writeFile, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { readSwimState } from '../../src/mct/adapters/minecraft/swim-executor.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
if (!process.argv.includes('--execute')) { console.log('Usage: node tools/mct-rewrite/real-swim-execution.mjs --execute'); process.exit(0); }
const stamp = new Date().toISOString(), agentId = `SwimD${Date.now().toString().slice(-7)}`;
const runId = `run:swim-diagnostic-${stamp.replace(/[:.]/g, '-')}`, directory = resolve('run/evidence', runId.replaceAll(':', '_'));
const START = { x: 124.5, y: 150, z: 124.5 }, SURFACE = { ...START, y: 154 }, ACROSS = { x: 137.5, y: 154.5, z: 124.5 }, SHORE = { x: 142, y: 155, z: 124.5 };
const controls = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
await mkdir(directory, { recursive: true });
const events = await open(join(directory, 'events.jsonl'), 'a');
const summary = { runId, agentId, directory, realMinecraft: true, realLlmInvoked: false, modelRequests: 0, fixtureKind: 'explicit_program_selected_diagnostics', startedAt: stamp, checks: [], commands: [], passed: false, targets: { START, SURFACE, ACROSS, SHORE } };
let entry, rcon, recording = Promise.resolve(), off = () => {}, cancelTimer;
const append = value => { recording = recording.then(() => events.appendFile(JSON.stringify(value) + '\n')); };
async function command(text) {
    let timer;
    try {
        const response = (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`RCON timeout: ${text}`)), 7000); })])).body;
        summary.commands.push({ command: text, response }); return response;
    } finally { clearTimeout(timer); }
}
function waitFor(bot, predicate, label, timeoutMs = 15000) {
    return new Promise((resolveWait, reject) => {
        let timer, interval, done = false;
        const names = ['physicsTick', 'move', 'breath', 'health'];
        const cleanup = () => { clearTimeout(timer); clearInterval(interval); for (const event of names) bot.removeListener(event, check); };
        const finish = error => { if (done) return; done = true; cleanup(); error ? reject(error) : resolveWait(true); };
        const check = () => { try { if (predicate()) finish(); } catch (error) { finish(error); } };
        for (const event of names) bot.on(event, check);
        timer = setTimeout(() => finish(new Error(label)), timeoutMs); interval = setInterval(check, 100); check();
    });
}
function scalar(raw) {
    const tail = raw.slice(raw.indexOf(':') + 1).trim();
    assert.match(tail, /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)[fFdDsS]?$/); return Number(tail.replace(/[fFdDsS]$/, ''));
}
async function serverFacts() {
    const raw = { health: await command(`data get entity ${agentId} Health`), air: await command(`data get entity ${agentId} Air`), pos: await command(`data get entity ${agentId} Pos`) };
    const numbers = raw.pos.slice(raw.pos.indexOf('[') + 1, raw.pos.lastIndexOf(']')).split(',').map(value => Number(value.trim().replace(/[dD]$/, '')));
    assert.equal(numbers.length, 3); assert.ok(numbers.every(Number.isFinite));
    return { source: 'independent_rcon', raw, health: scalar(raw.health), air: scalar(raw.air), position: Object.fromEntries(['x','y','z'].map((key, index) => [key, numbers[index]])) };
}
try {
    const properties = await readFile('run/unified-goal-20261109-1.20.1/server.properties', 'utf8'), password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
    if (!password || !/^server-port=25589\r?$/m.test(properties) || !/^rcon.port=25579\r?$/m.test(properties)) throw new Error('Dedicated server contract differs.');
    rcon = new RconClient({ host: '127.0.0.1', port: 25579, password }); await rcon.connect();
    entry = await createProductionEntry({ config: { runId, agents: [{ agentId, minecraft: { host: '127.0.0.1', port: 25589, version: '1.20.1', auth: 'offline', username: agentId } }], transport: { host: '127.0.0.1', port: 0, members: [agentId] } }, launcherOverrides: { modelProvider: { async generate() { summary.modelRequests++; throw new Error('MODEL_FORBIDDEN_IN_SWIM_FIXTURE'); } } } });
    off = entry.authority.subscribe(event => append(event)); await entry.host.start();
    const launcher = entry.launchers[0], bot = launcher.bot, facade = launcher.capabilityFacade;
    await bot.waitForChunksToLoad();
    let deaths = 0; bot.on('death', () => { deaths++; });
    const sample = () => append({ type: 'swim.physical.sample', at: Date.now(), facts: readSwimState(bot), support: facade.swimExecutor.state(), controls: Object.fromEntries(controls.map(key => [key, bot.getControlState(key)])) });
    bot.on('physicsTick', sample);
    const oldOff = off; off = () => { oldOff?.(); bot.removeListener('physicsTick', sample); };
    for (const text of [`gamemode spectator ${agentId}`, `tp ${agentId} 124.5 165 124.5`]) await command(text);
    await waitFor(bot, () => Math.abs(bot.entity.position.x - 124.5) < 1 && Math.abs(bot.entity.position.y - 165) < 1, 'Fixture teleport not applied.');
    await bot.waitForChunksToLoad();
    for (const text of [
        'fill 120 149 120 144 158 128 glass', 'fill 121 150 121 143 162 127 air',
        'fill 121 150 121 139 154 127 water', 'fill 140 150 121 143 154 127 stone',
        `tp ${agentId} ${START.x} ${START.y} ${START.z}`, `gamemode survival ${agentId}`,
    ]) {
        const result = await command(text);
        if (text.startsWith('fill ')) assert.match(result, /^(Successfully filled|No blocks were filled)/, `Fixture construction failed: ${text}: ${result}`);
    }
    await waitFor(bot, () => { const facts = readSwimState(bot); return facts.inWater === true && facts.headWater === true && facts.oxygenLevel !== null; }, 'No real submerged state observed.');
    summary.before = readSwimState(bot);
    const execute = async input => {
        const action = { id: `swim-probe:${summary.checks.length}`, capability: 'swim', input };
        // Production default RealCapabilityDrivers -> facade -> SwimExecutor,
        // not a direct call to the motor or a stubbed driver.
        const result = await launcher.driverBridge.execute(action);
        assert.equal(result.status, 'succeeded', JSON.stringify(result));
        assert.equal(result.result?.result?.status, 'succeeded', JSON.stringify(result));
        return result;
    };
    summary.surface = await execute({ target: SURFACE, mode: 'surface', timeoutMs: 12000, floatAfterMs: 60000, requireWater: true });
    assert.equal(summary.surface.result.result.surfaced, true);
    summary.checks.push({ name: 'production-swim-driver-vertical-surface', passed: true });
    const holdStart = Date.now(); let minHealth = 20, minOxygen = 20;
    await waitFor(bot, () => {
        const facts = readSwimState(bot); minHealth = Math.min(minHealth, facts.health ?? 20); minOxygen = Math.min(minOxygen, facts.oxygenLevel ?? 20);
        assert.ok(deaths === 0 && facts.health > 0, 'Death during float handoff.');
        return Date.now() - holdStart >= 32000;
    }, 'Idle surface hold did not finish.', 36000);
    summary.hold = { durationMs: Date.now() - holdStart, minHealth, minOxygen, state: facade.swimExecutor.state(), independent: await serverFacts() };
    assert.equal(summary.hold.independent.health, 20); assert.ok(summary.hold.independent.air >= 290);
    assert.equal(minHealth, 20); assert.ok(minOxygen > 6); assert.ok(summary.hold.state.float);
    assert.equal(facade.isDrained(), false); assert.equal(facade.isDrained({ includeSupport: false }), true);
    summary.checks.push({ name: '32-second-idle-float-survives-model-wait-independent-Air-Health', passed: true });
    summary.across = await execute({ target: ACROSS, mode: 'target', range: 1.2, timeoutMs: 15000, floatAfterMs: 60000, requireWater: true });
    assert.ok(Math.hypot(bot.entity.position.x - ACROSS.x, bot.entity.position.y - ACROSS.y, bot.entity.position.z - ACROSS.z) <= 1.2);
    summary.checks.push({ name: 'explicit-target-horizontal-surface-crossing', passed: true });
    summary.exit = await execute({ target: SHORE, mode: 'exit', range: 0.9, timeoutMs: 15000, requireWater: true });
    summary.dry = await serverFacts(); assert.equal(readSwimState(bot).onGround, true); assert.equal(readSwimState(bot).inWater, false);
    assert.equal(summary.dry.health, 20); assert.ok(summary.dry.position.x >= 140);
    summary.checks.push({ name: 'exit-at-selected-shore-dry-ground-confirmed-by-server', passed: true });
    // Cancellation is a physical stop, not a rescue. Immediately reset the
    // fixture onto dry ground after observing two later physics ticks.
    await command(`tp ${agentId} ${START.x} ${START.y} ${START.z}`);
    await waitFor(bot, () => readSwimState(bot).headWater === true, 'No re-entry for cancellation.');
    const pending = facade.swim({ target: ACROSS, mode: 'target', range: 0.5, timeoutMs: 12000 });
    cancelTimer = setTimeout(() => facade.cancel({ reason: 'diagnostic_cancel' }), 250);
    summary.cancelled = await pending; clearTimeout(cancelTimer); assert.equal(summary.cancelled.status, 'cancelled');
    let ticks = 0; const count = () => ticks++; bot.on('physicsTick', count);
    try { await waitFor(bot, () => ticks >= 2, 'No physics ticks after cancel.', 2000); } finally { bot.removeListener('physicsTick', count); }
    summary.cancelledControls = Object.fromEntries(controls.map(key => [key, bot.getControlState(key)]));
    assert.ok(Object.values(summary.cancelledControls).every(value => value === false)); assert.equal(facade.swimExecutor.state().float, null);
    await command(`tp ${agentId} ${SHORE.x} ${SHORE.y} ${SHORE.z}`);
    summary.checks.push({ name: 'cancel-remains-cleared-after-two-physics-ticks-no-float-revival', passed: true });
    await waitFor(bot, () => readSwimState(bot).onGround && readSwimState(bot).inWater === false, 'No final dry checkpoint.');
    summary.final = await serverFacts(); summary.deaths = deaths;
    assert.equal(deaths, 0); assert.equal(summary.modelRequests, 0); assert.equal(summary.final.health, 20);
    summary.checks.push({ name: 'zero-deaths-no-model-no-hidden-route-or-respawn', passed: true });
    summary.passed = true;
} catch (error) { summary.error = { code: error.code ?? 'REAL_SWIM_FIXTURE_FAILED', message: error.message, stack: error.stack }; }
finally {
    clearTimeout(cancelTimer); off?.();
    try { await entry?.host.stop('real_swim_fixture_complete'); summary.hostStopped = Boolean(entry); } catch (error) { summary.cleanupError = error.message; }
    rcon?.close(); await recording; await events.close();
    try { await copyFile('run/unified-goal-20261109-1.20.1/logs/latest.log', join(directory, 'server-test.log')); } catch (error) { summary.logCopyError = error.message; }
    summary.finishedAt = new Date().toISOString(); summary.passed = summary.passed && summary.hostStopped && !summary.cleanupError && summary.modelRequests === 0;
    await writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
}
console.log(JSON.stringify({ event: 'real-swim.finished', directory, passed: summary.passed, checks: summary.checks, modelRequests: summary.modelRequests, error: summary.error ?? null }));
if (!summary.passed) process.exitCode = 1;
