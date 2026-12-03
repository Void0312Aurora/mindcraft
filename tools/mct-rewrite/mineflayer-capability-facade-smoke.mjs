import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    MineflayerCapabilityFacade,
    capabilityFacadeFactory,
    createMineflayerCapabilityDrivers,
    driverFactory,
} from '../../src/mct/adapters/minecraft/mineflayer-capability-facade.js';

let now = 100;
let stopCalls = 0;
class GoalNear {
    constructor(x, y, z, range) { this.x = x; this.y = y; this.z = z; this.range = range; }
}
const pathfinder = new EventEmitter();
pathfinder.setGoal = goal => {
    pathfinder.goal = goal;
    setTimeout(() => pathfinder.emit('goal_reached', goal), 2);
};
pathfinder.stop = () => { stopCalls += 1; };
const bot = {
    pathfinder,
    entity: { position: { x: 1, y: 64, z: 2 }, health: 20 },
    game: { dimension: 'overworld' },
    health: 20,
    food: 18,
    inventory: { items: () => [{ name: 'oak_log', count: 3 }] },
    blockAt(position) { return { name: 'oak_log', type: 'wood', position, properties: { axis: 'y' } }; },
    stop() { stopCalls += 1; },
};

const facade = capabilityFacadeFactory({ bot, GoalNear, now: () => now, defaultTimeoutMs: 1000 });
assert.ok(facade instanceof MineflayerCapabilityFacade);
const navigated = await facade.navigate({ target: { x: 8, y: 65, z: 9 }, range: 2 });
assert.equal(navigated.status, 'succeeded');
assert.deepEqual(navigated.result.target, { x: 8, y: 65, z: 9 });
assert.equal(pathfinder.goal.range, 2);

const waited = await facade.wait({ durationMs: 1 });
assert.equal(waited.status, 'succeeded');
assert.equal(waited.result.durationMs, 1);
const observed = await facade.observe({ blockPosition: { x: 2, y: 64, z: 2 } });
assert.equal(observed.status, 'succeeded');
assert.equal(observed.result.block.name, 'oak_log');
assert.equal(observed.result.inventory[0].name, 'oak_log');

const slowPathfinder = new EventEmitter();
slowPathfinder.setGoal = () => {};
slowPathfinder.stop = () => { stopCalls += 1; };
const abortFacade = new MineflayerCapabilityFacade({ bot: { pathfinder: slowPathfinder, stop() { stopCalls += 1; } }, GoalNear, defaultTimeoutMs: 1000 });
const controller = new AbortController();
const pending = abortFacade.navigate({ target: { x: 1, y: 64, z: 1 } }, { signal: controller.signal });
await new Promise(resolve => setTimeout(resolve, 0));
controller.abort('cancelled by smoke');
const cancelled = await pending;
assert.equal(cancelled.status, 'cancelled');
assert.equal(cancelled.error.code, 'ABORTED');
assert.ok(stopCalls >= 2, 'abort should stop pathfinder and bot cleanup');

const composed = createMineflayerCapabilityDrivers({ bot, GoalNear });
assert.ok(composed.facade instanceof MineflayerCapabilityFacade);
assert.equal(typeof composed.drivers.navigate, 'function');
const alias = driverFactory({ facade, bot });
assert.equal(typeof alias.drivers.observe, 'function');
const observedViaDriver = await alias.drivers.observe({ blockPosition: { x: 3, y: 64, z: 3 } });
assert.equal(observedViaDriver.status, 'succeeded');

console.log(JSON.stringify({ ok: true, navigate: navigated.status, wait: waited.status, observe: observed.status, cancel: cancelled.status }));
