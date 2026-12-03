// Process kills that should not happen, without Minecraft or a model.
//   node tools/mct-mvp/agent-kill-smoke.mjs [old]
// 1) unstuck: a new command interrupts moveAway, which then throws
//    PathStopped. The mode's 10 s crash timer must still be cleared, or the
//    process is killed although the bot is free (async run 13: MCT_A twice,
//    run 09: MCT_C). "old" runs the pre-fix sequence for comparison.
// 2) collectBlocks: a stop that lands while digging keeps failing must end the
//    loop; the catch's `continue` used to skip the interrupt check.
// 3) cleanKill sends agent.killed {reason, code} before the process exits.
// 4) the shared Movements avoid pointed_dripstone.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const require = createRequire(join(root, 'package.json'));
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { host: '127.0.0.1', port: 1, auth: 'offline', minecraft_version: '1.20.1', narrate_behavior: false });
const mc = await imp('src/utils/mcdata.js');
const skills = await imp('src/agent/library/skills.js');
const { initModes } = await imp('src/agent/modes.js');
const { ActionManager } = await imp('src/agent/action_manager.js');
const registry = require('minecraft-data')('1.20.1');
// mcdata is set up on login; fake one on a bot that never connects
{ const b = mc.initBot('MCT_Smoke'); b.on('error', () => {}); b.on('end', () => {}); b.version = '1.20.1'; b.emit('login'); }
const old = process.argv[2] === 'old';
const results = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The crash timers are 10 s and 25 s; run them 50x faster.
const realSetTimeout = globalThis.setTimeout;
const SCALE = 0.02;
globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 5000 ? ms * SCALE : ms, ...a);

// A bot whose pathfinder never arrives: goto() rejects with PathStopped as soon
// as stop() or setGoal(null) is called, like the real one.
function fakeBot() {
    const listeners = new Set();
    const bot = new EventEmitter();
    Object.assign(bot, {
        registry, username: 'MCT_Smoke', output: '', interrupt_code: false, targetDigBlock: null,
        entity: { position: new Vec3(0, 64, 0) }, game: { minY: -64 },
        blockAt: () => null,
        stopDigging() {}, collectBlock: { cancelTask: async () => {} }, pvp: { stop() {} },
        pathfinder: {
            goal: {},
            setMovements() {}, getPathTo: () => ({ status: 'success', path: [] }),
            *getPathFromTo() { while (true) yield { result: { status: 'partial', path: [] } }; },
            isMoving: () => true,
            goto: () => new Promise((_, reject) => listeners.add(reject)),
            stop() { for (const r of listeners) { const e = new Error('Path was stopped'); e.name = 'PathStopped'; r(e); } listeners.clear(); },
            setGoal(g) { this.goal = g; if (g === null) this.stop(); },
        },
    });
    return bot;
}
function fakeAgent(bot) {
    const agent = {
        bot, name: 'MCT_Smoke', telemetry: null, _currentDecisionId: null, killed: null,
        prompter: { getInitModes: () => null },
        self_prompter: { isActive: () => false, stopLoop() {} },
        clearBotLogs() { bot.output = ''; bot.interrupt_code = false; },
        requestInterrupt(force = false) { bot.interrupt_code = true; bot.stopDigging(); bot.collectBlock.cancelTask(); bot.pathfinder.stop(); if (force) bot.pathfinder.setGoal(null); },
        cleanKill(msg) { this.killed = msg; },
        isIdle() { return !this.actions.executing; },
        openChat() {}, handleMessage() {},
    };
    agent.actions = new ActionManager(agent);
    return agent;
}

// --- 1) unstuck crash timer
{
    const bot = fakeBot();
    const agent = fakeAgent(bot);
    initModes(agent);
    for (const name of Object.keys(bot.modes.getJson())) bot.modes.setOn(name, name === 'unstuck');
    // a long action that does not move: unstuck counts stuck time while it runs
    agent.actions.runAction('action:collectBlocks', async () => { while (!bot.interrupt_code) await sleep(10); });
    await sleep(5);
    if (old) {
        // the pre-fix sequence: the timer is cleared only if moveAway returns
        agent.actions.runAction('mode:unstuck', async () => {
            const crashTimeout = setTimeout(() => agent.cleanKill("Got stuck and couldn't get unstuck"), 10000);
            await skills.moveAway(bot, 5);
            clearTimeout(crashTimeout);
        });
    } else {
        // drive the real mode: fake the clock past max_stuck_time (20 s)
        const realNow = Date.now; let now = realNow();
        Date.now = () => now;
        try {
            for (let i = 0; i < 40 && agent.actions.currentActionLabel !== 'mode:unstuck'; i++) {
                now += 1000; await bot.modes.update(); await sleep(15);
            }
        } finally { Date.now = realNow; }
    }
    for (let i = 0; i < 50 && agent.actions.currentActionLabel !== 'mode:unstuck'; i++) await sleep(10);
    assert.equal(agent.actions.currentActionLabel, 'mode:unstuck', 'unstuck mode never started moveAway');
    // a new command interrupts moveAway (it rejects with PathStopped)
    await agent.actions.runAction('action:goToCoordinates', async () => {});
    await sleep(10000 * SCALE + 300); // well past the scaled 10 s crash timer
    if (old) {
        assert.ok(agent.killed, 'the pre-fix sequence should have killed the process');
        results.push(['unstuck, pre-fix sequence', `killed: "${agent.killed}"`]);
    } else {
        assert.equal(agent.killed, null, `process was killed: ${agent.killed}`);
        results.push(['unstuck: moveAway interrupted by a new command', 'not killed']);
    }
}

globalThis.setTimeout = realSetTimeout;

// --- 2) collectblock pickup wait (patches/mineflayer-collectblock+1.6.0.patch)
// goto() resolves on an empty partial path, so collectAll can sit in
// waitForPickup with the item out of reach. Nothing ended that wait: not
// pathfinder.stop() (goto had returned) and not cancelTask() (it waits for
// collect() to finish), and each cancelTask() added a collectBlock_finished
// listener (run 13: MaxListenersExceededWarning, then the 25 s kill).
{
    const { CollectBlock } = require('mineflayer-collectblock/lib/CollectBlock.js');
    const { EventEmitter } = await import('node:events');
    class Entity { constructor() { this.position = new Vec3(5, 60, 5); this.isValid = true; } }
    const setup = () => {
        const bot = new EventEmitter();
        bot.setMaxListeners(50);
        Object.assign(bot, { version: '1.20.1', registry, entity: { position: new Vec3(0, 64, 0) }, tool: {},
            inventory: { emptySlotCount: () => 30 },
            pathfinder: { setMovements() {}, stop() { bot.emit('path_stop'); }, goto: async () => {} } });
        const cb = new CollectBlock(bot); cb.movements = null;
        return { bot, cb };
    };
    const settle = async (p, ms) => { let done = false; p.then(() => { done = true; }, () => { done = true; }); await sleep(ms); return done; };

    let { bot, cb } = setup();
    const waiting = cb.collect(new Entity());
    await sleep(30);
    for (let i = 0; i < 12; i++) { cb.cancelTask(); await sleep(5); } // requestInterrupt repeats it every 300 ms
    assert.ok(await settle(waiting, 200), 'cancelTask did not end the pickup wait');
    assert.equal(bot.listenerCount('collectBlock_finished'), 0, 'cancelTask calls left listeners behind');
    results.push(['collectblock: cancel ends a pickup wait', 'no listeners left after 12 cancels']);

    ({ bot, cb } = setup());
    globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms >= 5000 ? 50 : ms, ...a);
    const unattended = cb.collect(new Entity());
    const gaveUp = await settle(unattended, 300);
    globalThis.setTimeout = realSetTimeout;
    assert.ok(gaveUp, 'a pickup wait without a cancel never ended');
    results.push(['collectblock: an unreachable item is given up', 'timeout']);

    ({ bot, cb } = setup());
    await cb.cancelTask();
    const item = new Entity();
    const normal = cb.collect(item);
    await sleep(20); bot.emit('entityGone', item);
    assert.ok(await settle(normal, 50), 'a picked-up item did not end the wait');
    results.push(['collectblock: pickup after a cancel still completes', 'ok']);
}

// --- 4) pointed_dripstone: makeMovements never stands on, walks into or drops
// onto a stalagmite. The world is the run-13 tunnel cell: a tip at (18, 83, 7)
// on a dripstone_block, in a 1-wide tunnel, plus a 3-high ledge at z=6 to drop from.
{
    const Block = require('prismarine-block')(registry);
    const pf = require('mineflayer-pathfinder');
    const AStar = require('mineflayer-pathfinder/lib/astar');
    const Move = require('mineflayer-pathfinder/lib/move');
    const d = registry.blocksByName.pointed_dripstone;
    let tip = null;
    for (let s = d.minStateId; s <= d.maxStateId && tip == null; s++) {
        const p = Block.fromStateId(s, 0).getProperties();
        if (p.vertical_direction === 'up' && p.thickness === 'tip' && !p.waterlogged) tip = s;
    }
    const build = ledge => {
        const world = new Map();
        const set = (x, y, z, n) => world.set(`${x},${y},${z}`, typeof n === 'number' ? n : registry.blocksByName[n].defaultState);
        // tunnel: 1 wide, roofed; ledge: open space with a 3-high step at z=6
        for (let x = 16; x <= 20; x++) for (let z = 0; z <= 14; z++) {
            set(x, 82, z, 'stone');
            for (let y = 83; y <= 90; y++) set(x, y, z, ledge || (x === 18 && y <= 85) ? 'air' : 'stone');
        }
        if (ledge) for (let y = 83; y <= 85; y++) set(18, y, 6, 'stone');
        set(18, 82, 7, 'dripstone_block'); set(18, 83, 7, tip);
        return {
            registry, version: '1.20.1', game: { minY: -64 }, entities: {}, entity: { position: new Vec3(18.5, 83, 1.5) },
            pathfinder: { bestHarvestTool: () => null },
            blockAt(pos) { const s = world.get(`${pos.x},${pos.y},${pos.z}`); if (s == null) return null; const b = Block.fromStateId(s, 0); b.position = new Vec3(pos.x, pos.y, pos.z); return b; },
        };
    };
    const onTip = n => n.x === 18 && n.z === 7 && (n.y === 83 || n.y === 84);
    const route = (bot, movements) => {
        Object.assign(movements, { canDig: false, allow1by1towers: false, scafoldingBlocks: [] });
        const r = new AStar(new Move(18, 83, 1, 0, 0), movements, new pf.goals.GoalBlock(18, 83, 13), 2000, 2000).compute();
        return { status: r.status, through: r.path.some(onTip) };
    };
    let bot = build(false);
    const plain = route(bot, new pf.Movements(bot));
    const safe = route(bot, skills.makeMovements(bot));
    assert.ok(plain.status === 'success' && plain.through, 'the tunnel model should send plain movements over the tip');
    assert.ok(!safe.through, 'makeMovements planned over the stalagmite');
    results.push(['dripstone: tunnel', `plain ${plain.status} over the tip; makeMovements ${safe.status}, not over it`]);

    bot = build(true);
    const from = new Move(18, 86, 6, 0, 0);
    const drops = m => m.getNeighbors(from).filter(onTip).map(n => `(${n.x},${n.y},${n.z})`);
    assert.ok(drops(new pf.Movements(bot)).length > 0, 'the ledge model should let plain movements drop onto the tip');
    assert.deepEqual(drops(skills.makeMovements(bot)), [], 'makeMovements dropped onto the stalagmite');
    results.push(['dripstone: drop from a ledge', `plain lands at ${drops(new pf.Movements(bot)).join(' ')}; makeMovements does not`]);
}

// Surface navigation must propagate a failed goto rather than reporting a
// successful escape. A partial preview also must not be described as noPath.
{
    const bot = fakeBot();
    bot.modes = { isOn: () => false };
    bot.blockAt = pos => {
        if (pos.y === 65) return { name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], position: new Vec3(0, 65, 0) };
        if (pos.y >= 66) return { name: 'air', boundingBox: 'empty', shapes: [], position: new Vec3(0, pos.y, 0) };
        return null;
    };
    bot.pathfinder.getPathFromTo = function* () { yield { result: { status: 'partial', path: [] } }; };
    bot.pathfinder.setGoal = function (goal) {
        this.goal = goal;
        if (goal) queueMicrotask(() => bot.emit('path_update', { status: 'timeout', path: [] }));
        else this.stop();
    };
    const result = await skills.goToSurface(bot);
    assert.equal(result, false, 'a failed surface route was reported as successful');
    assert.match(bot.output, /Could not reach the selected surface/);
    assert.match(bot.output, /Pathfinding stopped: Navigation search timeout/);
    assert.doesNotMatch(bot.output, /Reached the selected surface/);
    results.push(['surface: failed navigation and partial preview', 'reported as failure and unknown reachability']);
}

for (const [name, detail] of results) console.log(`ok  ${name}  (${detail})`);
console.log(`agent-kill-smoke: ${results.length} passed`);
process.exit(0);
