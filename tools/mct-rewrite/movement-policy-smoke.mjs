import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createMctMovementPolicy } from '../../src/mct/adapters/minecraft/movement-policy.js';

// Use the real installed SDK plugin queue, Pathfinder injection and Movements.
// This is an in-memory bot facade: no createBot(), sockets, physics ticks,
// Minecraft server, world action or model request is started.
const require = createRequire(import.meta.url);
const pluginLoader = require('mineflayer/lib/plugin_loader');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const registry = require('prismarine-registry')('1.20.1');
const { Vec3 } = require('vec3');
const scenarios = [];
function botFixture() {
    const bot = new EventEmitter();
    bot.registry = registry;
    bot.entity = { position: new Vec3(0.5, 64, 0.5), effects: {}, onGround: true, isInLava: false };
    bot.inventory = { items: () => [
        { type: registry.itemsByName.dirt.id, count: 64 },
        { type: registry.itemsByName.cobblestone.id, count: 64 },
    ] };
    bot.clearControlStates = () => {};
    pluginLoader(bot, {});
    return bot;
}
function checkPolicy(bot) {
    const movements = bot.mctMovements;
    assert(movements instanceof Movements, 'policy uses the real SDK Movements instance');
    assert.equal(bot.pathfinder.movements, movements, 'preview and runtime share the installed instance');
    assert.equal(movements.canDig, false);
    assert.equal(movements.allowParkour, false);
    assert.equal(movements.allow1by1towers, false);
    assert.equal(movements.allowSprinting, true);
    assert.equal(movements.maxDropDown, 8);
    assert.deepEqual(movements.scafoldingBlocks, []);
    assert.equal(movements.countScaffoldingItems(), 0, 'inventory dirt/cobblestone is not navigation material');
}
function scenario(name, run) { run(); scenarios.push(name); }

scenario('reproduces-original-immediate-check-race-with-real-sdk', () => {
    const bot = botFixture();
    bot.loadPlugin(pathfinder);
    assert.equal(bot.pathfinder, undefined, 'loadPlugin queues before inject_allowed');
    assert.equal(typeof bot.pathfinder?.setMovements, 'undefined', 'old immediate if would skip configuration');
    bot.emit('inject_allowed');
    assert.equal(bot.mctMovements, undefined);
    assert(bot.pathfinder.movements instanceof Movements);
    assert.equal(bot.pathfinder.movements.canDig, true, 'unconfigured SDK defaults are active');
    assert.equal(bot.pathfinder.movements.allow1by1towers, true);
    assert.equal(bot.pathfinder.movements.countScaffoldingItems(), 128);
    bot.removeAllListeners();
});

scenario('queued-pathfinder-then-policy-installs-before-next-plugin', () => {
    const bot = botFixture(), policy = createMctMovementPolicy(Movements);
    assert.equal(policy.name, 'mctMovementPolicy');
    bot.loadPlugin(pathfinder);
    bot.loadPlugin(policy);
    let followingPluginRan = false;
    bot.loadPlugin(() => { checkPolicy(bot); followingPluginRan = true; });
    assert.equal(bot.mctMovements, undefined, 'configuration waits for SDK registry/plugin injection');
    bot.emit('inject_allowed');
    checkPolicy(bot);
    assert.equal(followingPluginRan, true);
    const installed = bot.mctMovements;
    bot.loadPlugin(policy);
    assert.equal(bot.mctMovements, installed, 'SDK de-duplicates the same plugin function');
    bot.removeAllListeners();
});

scenario('already-loaded-pathfinder-and-policy-install-immediately', () => {
    const bot = botFixture();
    bot.emit('inject_allowed');
    bot.loadPlugin(pathfinder);
    assert.equal(bot.pathfinder.movements.canDig, true);
    bot.loadPlugin(createMctMovementPolicy(Movements));
    checkPolicy(bot);
    bot.removeAllListeners();
});

scenario('inject-between-pathfinder-and-policy-registration-is-covered', () => {
    const bot = botFixture();
    bot.loadPlugin(pathfinder);
    bot.emit('inject_allowed');
    bot.loadPlugin(createMctMovementPolicy(Movements));
    checkPolicy(bot);
    bot.removeAllListeners();
});

scenario('missing-pathfinder-primitives-fail-explicitly', () => {
    const policy = createMctMovementPolicy(Movements);
    for (const bot of [{}, { pathfinder: {} }, { pathfinder: { setMovements: null } }]) {
        assert.throws(() => policy(bot), { code: 'MOVEMENT_POLICY_UNAVAILABLE' });
        assert.equal(bot.mctMovements, undefined, 'no success marker on failed installation');
    }
    const queued = botFixture();
    queued.loadPlugin(policy);
    assert.throws(() => queued.emit('inject_allowed'), { code: 'MOVEMENT_POLICY_UNAVAILABLE' });
    queued.removeAllListeners();
});

scenario('missing-sdk-constructor-fails-before-registration', () => {
    for (const invalid of [undefined, null, {}, false]) assert.throws(() => createMctMovementPolicy(invalid), TypeError);
});

const launcher = await readFile(new URL('../../src/mct/runtime/production-launcher.js', import.meta.url), 'utf8');
const pathfinderIndex = launcher.indexOf('bot.loadPlugin(pathfinder);');
const policyIndex = launcher.indexOf('bot.loadPlugin(createMctMovementPolicy(Movements));');
assert(pathfinderIndex >= 0 && policyIndex > pathfinderIndex && policyIndex < launcher.indexOf('bot.loadPlugin(pvp);'));
assert.equal(launcher.includes("if (typeof Movements === 'function' && typeof bot.pathfinder?.setMovements === 'function')"), false);
scenarios.push('production-default-factory-registers-policy-after-pathfinder');
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, sdk: 'real Mineflayer plugin_loader, Pathfinder and Movements 1.20.1', checks: scenarios.length, scenarios }));
