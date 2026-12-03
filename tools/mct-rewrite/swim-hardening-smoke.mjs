import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readSwimState, SwimExecutor } from '../../src/mct/adapters/minecraft/swim-executor.js';
import { MineflayerCapabilityFacade } from '../../src/mct/adapters/minecraft/mineflayer-capability-facade.js';
import { RealCapabilityDrivers } from '../../src/mct/adapters/minecraft/real-capability-drivers.js';

const checks = [];
const cleanup = new Set();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const remember = fn => { cleanup.add(fn); return fn; };
const floorKey = point => `${Math.floor(point.x)},${Math.floor(point.y)},${Math.floor(point.z)}`;
const air = () => ({ name: 'air', boundingBox: 'empty', properties: {} });
const water = (level = 0) => ({ name: 'water', boundingBox: 'liquid', properties: { level } });
const blockMap = entries => {
    const map = new Map(Object.entries(entries));
    return point => map.get(floorKey(point)) ?? air();
};

function botFixture({
    position = { x: 0, y: 62, z: 0 },
    inWater = true,
    underwater = true,
    oxygenLevel = 20,
    health = 20,
    eyeHeight = 1.62,
    blocks = null,
    metadata = {},
} = {}) {
    const bot = new EventEmitter();
    bot.oxygenLevel = oxygenLevel;
    bot.health = health;
    bot.entity = { position: { ...position }, eyeHeight, isInWater: inWater, isUnderWater: underwater, onGround: false, metadata: { ...metadata } };
    bot.registry = { entitiesByName: { player: { metadataKeys: ['pose', 'air_supply'] } } };
    bot.controlStates = {};
    bot.controlLog = [];
    bot.lookLog = [];
    bot.blockCalls = [];
    bot.blockAt = point => {
        bot.blockCalls.push({ x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) });
        return typeof blocks === 'function' ? blocks(point) : (blocks ? blocks(floorKey(point)) ?? air() : air());
    };
    bot.setControlState = (key, value) => { bot.controlStates[key] = Boolean(value); bot.controlLog.push([key, Boolean(value)]); };
    bot.getControlState = key => Boolean(bot.controlStates[key]);
    bot.clearControlStates = () => {
        bot.cleared = true;
        for (const key of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) bot.controlStates[key] = false;
    };
    bot.look = async (yaw, pitch, force) => { bot.lookLog.push({ yaw, pitch, force }); };
    bot.pathfinder = { goal: null, setGoal: goal => { bot.pathfinder.goal = goal; }, stop: () => { bot.pathfinder.stopped = true; } };
    return bot;
}

function emitTicks(bot, intervalMs = 10) {
    const timer = setInterval(() => bot.emit('physicsTick'), intervalMs);
    remember(() => clearInterval(timer));
    return timer;
}
function toggledWater(bot) {
    bot.blockAt = point => (bot.entity.isInWater && [62, 63].includes(Math.floor(point.y))) ? water() : air();
    return bot;
}

async function bounded(name, operation, timeoutMs = 2500) {
    let timer;
    try {
        await Promise.race([
            Promise.resolve().then(operation),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} exceeded ${timeoutMs}ms`)), timeoutMs); }),
        ]);
        checks.push({ name, ok: true });
    } catch (error) {
        checks.push({ name, ok: false, error: String(error?.stack ?? error) });
    } finally { clearTimeout(timer); }
}

async function runSwim(bot, input, options = {}) {
    const executor = new SwimExecutor({ bot });
    remember(() => executor.dispose());
    emitTicks(bot);
    return executor.run(input, options);
}

await bounded('readSwimState uses true eye height and separates feet water from head air', async () => {
    const bot = botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': air() }) });
    const state = readSwimState(bot);
    assert.equal(state.eyeHeight, 1.62);
    assert.equal(state.inWater, true);
    assert.equal(state.headWater, false);
    assert.equal(state.oxygenLevel, 20);
    assert.deepEqual(bot.blockCalls.map(point => point.y), [62, 63]);
});

await bounded('readSwimState recognizes waterlogged blocks as liquid', async () => {
    const bot = botFixture({ blocks: blockMap({ '0,62,0': { name: 'oak_slab', boundingBox: 'block', properties: { waterlogged: true } }, '0,63,0': air() }) });
    const state = readSwimState(bot);
    assert.equal(state.inWater, true);
    assert.equal(state.headWater, false);
});

await bounded('readSwimState recognizes kelp and other water-like blocks', async () => {
    const bot = botFixture({ blocks: blockMap({ '0,62,0': { name: 'kelp', boundingBox: 'empty', properties: {} }, '0,63,0': air() }) });
    const state = readSwimState(bot);
    assert.equal(state.inWater, true);
    assert.equal(state.headWater, false);
});

await bounded('readSwimState applies liquid level height and preserves above-unloaded unknown', async () => {
    const lowLevel = botFixture({ position: { x: 0, y: 62.1, z: 0 }, blocks: blockMap({ '0,62,0': water(0), '0,63,0': water(0), '0,64,0': air() }) });
    assert.equal(readSwimState(lowLevel).headWater, true);
    const shallow = botFixture({ position: { x: 0, y: 62.1, z: 0 }, blocks: blockMap({ '0,62,0': water(7), '0,63,0': water(7), '0,64,0': air() }) });
    assert.equal(readSwimState(shallow).headWater, false);
    const unloaded = botFixture({ underwater: null, blocks: point => floorKey(point) === '0,62,0' ? water(0) : null });
    unloaded.entity.isUnderWater = undefined;
    assert.equal(readSwimState(unloaded).headWater, null);
});

await bounded('readSwimState exposes null oxygen and normalizes negative sentinel', async () => {
    const missing = readSwimState(botFixture({ oxygenLevel: null }));
    const sentinel = readSwimState(botFixture({ oxygenLevel: -1 }));
    assert.equal(missing.oxygenLevel, null);
    assert.equal(sentinel.oxygenLevel, null);
});

await bounded('surface success waits for 500ms of breathing', async () => {
    const bot = toggledWater(botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': air() }) }));
    const started = Date.now();
    const promise = runSwim(bot, { mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1400, floatAfterMs: 0 });
    await sleep(100);
    bot.entity.isInWater = false; bot.entity.isUnderWater = false;
    const result = await promise;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.enteredWater, true);
    assert.equal(result.exitedWater, true);
    assert.equal(result.surfaced, true);
    assert.ok(Date.now() - started >= 480, 'surface result returned before breathing stability window');
});

await bounded('target success waits for 500ms of breathing', async () => {
    const bot = toggledWater(botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': air() }) }));
    const promise = runSwim(bot, { mode: 'target', target: { x: 0, y: 62, z: 0 }, range: 1, timeoutMs: 1400, floatAfterMs: 0, requireWater: true });
    await sleep(100);
    bot.entity.isInWater = false; bot.entity.isUnderWater = false;
    const result = await promise;
    assert.equal(result.status, 'succeeded');
    assert.equal(result.surfaced, true);
    assert.ok(result.endedAt - result.startedAt >= 480, 'target result returned before breathing stability window');
});

await bounded('target at an underwater point does not report success', async () => {
    const bot = botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': water() }) });
    const result = await runSwim(bot, { mode: 'target', target: { x: 0, y: 62, z: 0 }, range: 1, timeoutMs: 700, floatAfterMs: 0, requireWater: true });
    assert.equal(result.status, 'failed');
    assert.equal(result.reason, 'timeout');
});

await bounded('cancel during low-oxygen recovery after surfacing does not start float', async () => {
    const bot = toggledWater(botFixture({ oxygenLevel: 2, blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': air() }) }));
    const executor = new SwimExecutor({ bot }); remember(() => executor.dispose()); emitTicks(bot);
    let cancel;
    const promise = executor.run({ mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1500, floatAfterMs: 900 }, { setCancel: fn => { cancel = fn; } });
    await sleep(120);
    bot.entity.isInWater = false; bot.entity.isUnderWater = false;
    await sleep(160);
    cancel('test_cancel_during_recovery');
    const result = await promise;
    assert.equal(result.status, 'cancelled');
    assert.equal(executor.float, null);
    assert.equal(bot.getControlState('jump'), false);
});

for (const [event, expected] of [['death', 'dead'], ['respawn', 'life_changed'], ['end', 'connection_ended']]) {
    await bounded(`active swim ${event} clears controls and ends with lifecycle reason`, async () => {
        const bot = botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': water() }) });
        const executor = new SwimExecutor({ bot }); remember(() => executor.dispose()); emitTicks(bot);
        const promise = executor.run({ mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1000 });
        await sleep(80); bot.emit(event);
        const result = await promise;
        assert.equal(result.reason, expected);
        assert.equal(executor.active, null);
        assert.equal(bot.getControlState('jump'), false);
        assert.equal(bot.getControlState('forward'), false);
    });
}

await bounded('float cancel and TTL clear jump ownership', async () => {
    const bot = botFixture();
    const executor = new SwimExecutor({ bot }); remember(() => executor.dispose());
    executor.startFloat(1000); bot.emit('physicsTick');
    assert.equal(bot.getControlState('jump'), true);
    executor.stopFloat('manual_test');
    assert.equal(executor.float, null);
    assert.equal(executor.lastFloat.reason, 'manual_test');
    executor.startFloat(80); await sleep(130);
    assert.equal(executor.float, null);
    assert.equal(executor.lastFloat.reason, 'float_budget_expired');
    assert.equal(bot.getControlState('jump'), false);
});

await bounded('new body movement is mutually exclusive while swim is active', async () => {
    const bot = botFixture({ blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': water() }) });
    const facade = new MineflayerCapabilityFacade({ bot }); remember(() => facade.dispose()); emitTicks(bot);
    const first = facade.swim({ mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1000 });
    await sleep(60);
    const second = await facade.swim({ mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1000 });
    assert.equal(second.status, 'failed');
    assert.equal(second.error.code, 'MOVEMENT_ACTION_IN_PROGRESS');
    facade.cancel({ reason: 'mutual_exclusion_cleanup' });
    await first;
});

await bounded('RealCapabilityDrivers reaches facade SwimExecutor and propagates swim failure', async () => {
    const successBot = botFixture({ inWater: false, underwater: false, blocks: blockMap({ '0,62,0': air(), '0,63,0': air() }) });
    const successFacade = new MineflayerCapabilityFacade({ bot: successBot }); remember(() => successFacade.dispose());
    const successDrivers = new RealCapabilityDrivers({ bot: successFacade });
    const success = await successDrivers.swim({ mode: 'target', target: { x: 0, y: 62, z: 0 }, timeoutMs: 900, floatAfterMs: 0 });
    assert.equal(success.status, 'succeeded');
    const failureBot = toggledWater(botFixture({ oxygenLevel: 2, blocks: blockMap({ '0,62,0': water(), '0,63,0': water(), '0,64,0': air() }) }));
    const failureFacade = new MineflayerCapabilityFacade({ bot: failureBot }); remember(() => failureFacade.dispose()); emitTicks(failureBot);
    const failurePromise = successDrivers.constructor === RealCapabilityDrivers
        ? new RealCapabilityDrivers({ bot: failureFacade }).swim({ mode: 'surface', target: { x: 0, y: 62, z: 0 }, timeoutMs: 1400, floatAfterMs: 0 })
        : null;
    await sleep(120); failureBot.entity.isInWater = false; failureBot.entity.isUnderWater = false;
    await assert.rejects(failurePromise, error => error.code === 'SWIM_OXYGEN_LOW');
});

for (const fn of [...cleanup].reverse()) { try { fn(); } catch {} }
console.log(JSON.stringify({ ok: checks.every(check => check.ok), offline: true, realMinecraft: false, realLlmInvoked: false, checks }, null, 2));
if (!checks.every(check => check.ok)) process.exitCode = 1;
