import assert from 'node:assert/strict';
import { createRealCapabilityDrivers, RealCapabilityDrivers } from '../../src/mct/adapters/minecraft/real-capability-drivers.js';

const calls = [];
let now = 500;
const bot = {
    entity: { position: { x: 1, y: 64, z: 2 }, health: 20 },
    health: 20,
    food: 18,
    game: { dimension: 'overworld' },
    worldTick: 42,
    inventory: { items: () => [{ name: 'oak_log', count: 3 }] },
    async goto(target) { calls.push(['navigate', target]); return { reached: target }; },
    async collect(input) { calls.push(['collect', input]); return { item: input.item, count: 3 }; },
    async dig(input) { calls.push(['dig', input]); return { target: input.target }; },
    async craft(input) { calls.push(['craft', input]); return { crafted: input.recipe }; },
    async smelt(input) { calls.push(['smelt', input]); return { smelted: input.item }; },
    async place(input) { calls.push(['place', input]); return { placed: input.block }; },
    async attack(target) { calls.push(['fight', target]); return { target }; },
    async wait(ms) { calls.push(['wait', ms]); return { waitedMs: ms }; },
    observe(input) { calls.push(['observe', input]); return { observedAt: now, health: 20 }; },
    stop(reason) { calls.push(['stop', reason]); return { stopped: true }; },
};

const drivers = createRealCapabilityDrivers({ bot, now: () => now });
assert.ok(drivers.navigate && drivers.collect && drivers.craft && drivers.smelt && drivers.place && drivers.fight && drivers.wait && drivers.observe && drivers.stop);
assert.deepEqual(await drivers.navigate({ target: { x: 3, y: 64, z: 2 } }), { reached: { x: 3, y: 64, z: 2 } });
assert.deepEqual(await drivers.collect({ item: 'oak_log' }), { item: 'oak_log', count: 3 });
assert.deepEqual(await drivers.craft({ recipe: 'wooden_pickaxe' }), { crafted: 'wooden_pickaxe' });
assert.deepEqual(await drivers.smelt({ item: 'raw_iron' }), { smelted: 'raw_iron' });
assert.deepEqual(await drivers.place({ block: 'crafting_table' }), { placed: 'crafting_table' });
assert.deepEqual(await drivers.fight({ target: 'zombie' }), { target: 'zombie' });
assert.deepEqual(await drivers.wait({ durationMs: 2 }), { waitedMs: 2 });
assert.deepEqual(await drivers.observe({ scope: 'self' }), { observedAt: 500, health: 20 });
assert.deepEqual(await drivers.stop({ reason: 'done' }), { stopped: true });
assert.deepEqual(await drivers.dig({ target: { x: 1, y: 64, z: 0 }, block: 'stone', tool: 'held' }), { target: { x: 1, y: 64, z: 0 } });
assert.deepEqual(calls.map(([name]) => name), ['navigate', 'collect', 'craft', 'smelt', 'place', 'fight', 'wait', 'observe', 'stop', 'dig']);

let cancelCalls = 0;
const slowBot = {
    goto() { return new Promise(resolve => setTimeout(() => resolve({ reached: true }), 30)); },
    stop() { cancelCalls += 1; },
};
const slow = new RealCapabilityDrivers({ bot: slowBot });
const controller = new AbortController();
const pending = slow.navigate({ target: { x: 8, y: 65, z: 8 } }, { signal: controller.signal });
controller.abort('test cancellation');
await assert.rejects(pending, error => error.code === 'ABORTED' && error.name === 'AbortError');
assert.equal(cancelCalls, 1);

assert.throws(() => new RealCapabilityDrivers({ bot: null }), /bot facade is required/);
console.log(JSON.stringify({ ok: true, capabilities: 10, calls: calls.length, abortCancelCalls: cancelCalls }));
