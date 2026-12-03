// Offline regression checks: real A* and movement rules on a synthetic local
// block world, plus controller event ordering. No server, model or game launch.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import mcData from 'minecraft-data';
import blockLoader from 'prismarine-block';
import pf from 'mineflayer-pathfinder';
import AStar from 'mineflayer-pathfinder/lib/astar.js';
import Move from 'mineflayer-pathfinder/lib/move.js';
import { CoordinateGoal, coordinateTarget, targetDistance, applyMovementPolicy, applyTerrainPolicy, terrainNodeAllowed, useNavigationHarvestTools,
    previewPath, navigateToGoal, findSurfaceTarget, startNavigation, navigationSnapshot, cancelNavigation, describeNavigation,
} from '../../src/agent/library/navigation.js';
import { meetingTarget } from '../../src/utils/spatial_targets.js';
import { isBuried, getCaveContext } from '../../src/agent/library/world.js';
import settings from '../../src/agent/settings.js';
Object.assign(settings, { minecraft_version: '1.20.1', language: 'en' });
const { goToPosition, goToSurface } = await import('../../src/agent/library/skills.js');

const registry = mcData('1.20.1');
const Block = blockLoader(registry);
let count = 0;
async function check(name, fn) { await fn(); count++; console.log('PASS', name); }
function worldBot(blockName = (x, y, z) => y <= 63 ? 'stone' : 'air') {
    const bot = new EventEmitter();
    Object.assign(bot, {
        registry, game: { minY: -64, height: 384 }, entities: {},
        entity: { position: new Vec3(0.5, 64, 0.5), effects: {}, onGround: true },
        inventory: { items: () => [] }, modes: { isOn: () => false }, output: '', interrupt_code: false,
        blockAt(pos) {
            const p = pos.floored();
            const name = blockName(p.x, p.y, p.z);
            if (!name) return null;
            const b = Block.fromStateId(registry.blocksByName[name].defaultState, 0);
            b.position = p;
            return b;
        },
    });
    bot.pathfinder = {
        goal: null, bestHarvestTool: () => null,
        setMovements(m) { this.movements = m; },
        setGoal(g) { this.goal = g; bot.emit('goal_updated', g); },
        *getPathFromTo(movements, pos, goal, opts) {
            const start = new Move(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z), movements.countScaffoldingItems(), 0);
            const search = new AStar(start, movements, goal, opts.timeout, opts.tickTimeout, 24);
            let result;
            do { result = search.compute(); yield { result }; } while (result.status === 'partial');
        },
    };
    return bot;
}
const listeners = bot => Object.fromEntries(bot.eventNames().map(name => [name, bot.listenerCount(name)]).filter(([, n]) => n));

await check('area ignores terrain height; position requires it; zero radius identifies the standing cell', () => {
    const area = coordinateTarget(-800, 100, 32, 12, 'area');
    const position = coordinateTarget(-800, 100, 32, 12, 'position');
    assert.equal(area.y, null);
    assert.equal(new CoordinateGoal(area).isEnd(new Vec3(-800.5, 65, 32.5)), true);
    assert.equal(new CoordinateGoal(position).isEnd(new Vec3(-800.5, 65, 32.5)), false);
    const target = coordinateTarget(-1, 64, 0, 0);
    const goal = new CoordinateGoal(target);
    assert.equal(goal.isEnd(new Move(-1, 64, 0, 0, 0)), true);
    assert.equal(goal.isEnd(new Vec3(-0.1, 64, 0.9)), true);
    assert.equal(goal.isEnd(new Vec3(0.1, 64, 0.9)), false);
    assert.equal(targetDistance(new Vec3(-0.1, 64, 0.9), target), 0);
    for (const args of [[0, NaN, 0, 2], [0, 320, 0, 2], [0, 64, 0, -1], [0, 64, 0, 2, 'auto']])
        assert.throws(() => coordinateTarget(...args));
});

await check('area route preference favors the current elevation without changing arrival semantics', () => {
    const target = coordinateTarget(10, 100, 0, 2, 'area');
    target.preferred_y = 64;
    const goal = new CoordinateGoal(target);
    assert.equal(goal.isEnd(new Vec3(10.5, 40, 0.5)), true);
    assert.ok(goal.heuristic(new Vec3(10, 64, 0)) < goal.heuristic(new Vec3(10, 40, 0)));
});

await check('local cave classifier distinguishes open sky from a loaded low-roof pocket', () => {
    const surface = worldBot();
    const surfaceContext = getCaveContext(surface);
    assert.equal(surfaceContext.likelyCave, false);
    assert.ok(surfaceContext.reasons.includes('open sky above current column'));

    const cave = worldBot((x, y, z) => {
        if (y <= 63) return 'stone';
        if (y === 68) return 'stone';
        return 'air';
    });
    const caveContext = getCaveContext(cave);
    assert.equal(caveContext.likelyCave, true);
    assert.ok(caveContext.risk >= 0.55);
    assert.equal(caveContext.unknownColumns, 0);
});

await check('surface terrain policy rejects a cave pocket during route expansion', () => {
    const caveAhead = worldBot((x, y, z) => {
        if (y <= 63) return 'stone';
        if (y === 68 && x >= 1 && x <= 3 && z >= -1 && z <= 1) return 'stone';
        return 'air';
    });
    const candidate = terrainNodeAllowed(caveAhead, new Move(1, 64, 0, 0, 0), { terrain: 'surface' });
    assert.equal(candidate.allowed, false);
    assert.equal(candidate.reason, 'likely_cave');
    const movements = applyTerrainPolicy(new pf.Movements(caveAhead), caveAhead, { terrain: 'surface' });
    const start = new Move(0, 64, 0, movements.countScaffoldingItems(), 0);
    assert.equal(movements.getNeighbors(start).some(node => node.x === 1 && node.y === 64 && node.z === 0), false);
    assert.ok([...movements.navigationTerrainRejections].some(reason => reason.startsWith('likely_cave@')));
});

await check('meeting coordinate forms share navigation validation and keep prose landmarks explicit', () => {
    assert.deepEqual(meetingTarget('area(-800,32,12)'), coordinateTarget(-800, 0, 32, 12, 'area'));
    assert.deepEqual(meetingTarget('position(1,64,3,2)'), coordinateTarget(1, 64, 3, 2));
    assert.equal(meetingTarget('oak clearing').mode, 'landmark');
    for (const bad of ['area(1,,2)', 'area(1,2,-1)', 'position(1,999,2,3)', 'area(1,2,3) extra'])
        assert.throws(() => meetingTarget(bad));
});

await check('movement permissions distinguish walking, digging and building', () => {
    const bot = worldBot();
    for (const [policy, dig, build] of [['walk', false, false], ['dig', true, false], ['build', false, true], ['dig_build', true, true]]) {
        const m = applyMovementPolicy(new pf.Movements(bot), policy);
        assert.equal(m.canDig, dig);
        assert.equal(m.allow1by1towers, build);
        assert.equal(m.scafoldingBlocks.length > 0, build);
    }
    assert.throws(() => applyMovementPolicy(new pf.Movements(bot), 'auto'));
});

await check('real movement rules exclude stone without a pick; choose an eligible tool over a faster wrong tool', () => {
    const bot = worldBot();
    const m = applyMovementPolicy(new pf.Movements(bot), 'dig');
    const stone = bot.blockAt(new Vec3(0, 63, 0));
    assert.equal(m.safeToBreak(stone), false);
    assert.deepEqual([...m.navigationToolRejections], ['stone']);
    const wooden = { name: 'wooden_pickaxe', type: registry.itemsByName.wooden_pickaxe.id, count: 1, enchants: [] };
    bot.inventory.items = () => [wooden];
    const original = bot.pathfinder.bestHarvestTool;
    const restore = useNavigationHarvestTools(bot);
    assert.equal(bot.pathfinder.bestHarvestTool(stone), wooden);
    assert.equal(m.safeToBreak(stone), true);
    const ore = { canHarvest: id => id === 2, digTime: id => id === 1 ? 1 : 100 };
    const valid = { type: 2, enchants: [] };
    bot.inventory.items = () => [{ type: 1, enchants: [] }, valid];
    assert.equal(bot.pathfinder.bestHarvestTool(ore), valid);
    restore();
    assert.equal(bot.pathfinder.bestHarvestTool, original);
});

await check('real A* reaches a horizontal destination without climbing to an invented y', async () => {
    const bot = worldBot((x, y, z) => Math.abs(x) > 8 || Math.abs(z) > 8 ? null : y <= 63 ? 'stone' : 'air');
    const m = applyMovementPolicy(new pf.Movements(bot), 'walk');
    const area = new CoordinateGoal(coordinateTarget(5, 100, 0, 1, 'area'));
    const result = await previewPath(bot, m, area, { budgetMs: 500 });
    assert.equal(result.status, 'success');
    assert.ok(result.route_points > 0);
    const wrongHeight = new CoordinateGoal(coordinateTarget(5, 100, 0, 1));
    const failure = await previewPath(bot, m, wrongHeight, { budgetMs: 500 });
    assert.equal(failure.status, 'noPath');
    assert.equal(m.canDig, false);
    assert.equal(m.scafoldingBlocks.length, 0);
});

await check('preview advances through partial slices and releases its generator, including interruption', async () => {
    const bot = worldBot();
    let slices = 0, releases = 0;
    bot.pathfinder.getPathFromTo = function* () {
        try {
            slices++; yield { result: { status: 'partial', path: [] } };
            slices++; yield { result: { status: 'partial', path: [] } };
            slices++; yield { result: { status: 'success', path: [1] } };
        } finally { releases++; }
    };
    assert.equal((await previewPath(bot, {}, {})).status, 'success');
    assert.equal(slices, 3);
    assert.equal(releases, 1);
    bot.pathfinder.getPathFromTo = function* () {
        try { bot.interrupt_code = true; yield { result: { status: 'partial', path: [] } }; }
        finally { releases++; }
    };
    await assert.rejects(previewPath(bot, {}, {}), /cancelled/);
    assert.equal(releases, 2);
});

await check('empty partial remains pending; empty timeout/noPath are failures and clean owned navigation', async () => {
    for (const status of ['timeout', 'noPath', 'success']) {
        const bot = worldBot();
        const baseline = listeners(bot);
        const goal = new CoordinateGoal(coordinateTarget(5, 64, 0, 0));
        const action = navigateToGoal(bot, goal);
        bot.emit('path_update', { status: 'partial', path: [] });
        assert.equal(bot.pathfinder.goal, goal);
        bot.emit('path_update', { status, path: [] });
        await assert.rejects(action, /not reach|did not satisfy/);
        assert.equal(bot.pathfinder.goal, null);
        assert.deepEqual(listeners(bot), baseline);
    }
});

await check('bounded navigation recovery returns a failure instead of hanging forever', async () => {
    const bot = worldBot();
    const baseline = listeners(bot);
    const goal = new CoordinateGoal(coordinateTarget(5, 64, 0, 0));
    const action = navigateToGoal(bot, goal, undefined, { timeoutMs: 20 });
    await assert.rejects(action, /timed out/);
    assert.equal(bot.pathfinder.goal, null);
    assert.deepEqual(listeners(bot), baseline);
});

await check('arrival requires the shared target predicate; an already reached target needs no path', async () => {
    const bot = worldBot();
    const goal = new CoordinateGoal(coordinateTarget(5, 64, 0, 0));
    const action = navigateToGoal(bot, goal);
    bot.emit('goal_reached', goal);
    await assert.rejects(action, /did not satisfy/);
    const next = navigateToGoal(bot, goal);
    bot.entity.position = new Vec3(5.5, 64, 0.5);
    bot.emit('goal_reached', goal);
    await next;
    assert.equal(bot.pathfinder.goal, null, 'successful navigation releases its owned goal');
    await navigateToGoal(bot, goal);
    assert.equal(bot.pathfinder.goal, null);
    bot.entity.position = new Vec3(0.5, 64, 0.5);
    const emptySuccess = navigateToGoal(bot, goal);
    bot.entity.position = new Vec3(5.5, 64, 0.5);
    bot.emit('path_update', { status: 'success', path: [] });
    await emptySuccess;
    assert.equal(bot.pathfinder.goal, null, 'an empty reached route also releases its owned goal');
    assert.deepEqual(listeners(bot), {});
});

await check('cleanup runs after upstream event assignment and never clears another owner\'s goal', async () => {
    const bot = worldBot();
    let stalePath = false;
    const setGoal = bot.pathfinder.setGoal;
    bot.pathfinder.setGoal = function(g) { setGoal.call(this, g); if (!g) stalePath = false; };
    const goal = new CoordinateGoal(coordinateTarget(5, 64, 0, 0));
    const action = navigateToGoal(bot, goal);
    bot.emit('path_update', { status: 'timeout', path: [1] });
    stalePath = true; // mirrors pathfinder's assignment after emit(path_update)
    await assert.rejects(action);
    assert.equal(stalePath, false);
    const next = navigateToGoal(bot, goal);
    const replacement = {};
    bot.pathfinder.setGoal(replacement);
    await assert.rejects(next, /target changed/);
    assert.equal(bot.pathfinder.goal, replacement);
});

await check('agent cancellation records reason/next intent and releases navigation listeners', async () => {
    const bot = worldBot();
    const baseline = listeners(bot);
    const target = coordinateTarget(5, 64, 0, 0);
    const tracker = startNavigation(bot, target, 'walk');
    const action = navigateToGoal(bot, new CoordinateGoal(target));
    cancelNavigation(bot, 'The ground ahead is unsafe', 'Inspect another route');
    cancelNavigation(bot, 'generic controller stop');
    await assert.rejects(action, /cancelled/);
    tracker.finish('cancelled');
    assert.equal(navigationSnapshot(bot).cancellation.reason, 'The ground ahead is unsafe');
    assert.equal(navigationSnapshot(bot).cancellation.next_intent, 'Inspect another route');
    assert.deepEqual(listeners(bot), baseline);
});

await check('own progress, inventory delta and search resets remain serializable after finish', () => {
    const bot = worldBot();
    const tracker = startNavigation(bot, coordinateTarget(20, 100, 0, 2, 'area'), 'build');
    bot.entity.position.x = 4.5;
    bot.inventory.items = () => [{ name: 'dirt', count: 8 }];
    bot.emit('physicsTick');
    bot.emit('path_reset', 'block_updated');
    bot.emit('path_update', { status: 'partial', path: [], context: bot });
    const state = navigationSnapshot(bot);
    assert.equal(state.progress, 4);
    assert.equal(state.remaining_distance, 16);
    assert.equal(state.inventory_delta.dirt, 8);
    assert.equal(state.reset_counts.block_updated, 1);
    assert.match(describeNavigation(bot), /partial means unfinished/);
    assert.doesNotThrow(() => JSON.stringify(state));
    tracker.finish('failed', new Error('test failure'));
    assert.equal(navigationSnapshot(bot).active, false);
    assert.deepEqual(listeners(bot), {});
    assert.doesNotThrow(() => JSON.stringify(navigationSnapshot(bot)));
});

await check('surface selection rejects tree crowns and unknown columns, rather than a covered cave floor', () => {
    const bot = worldBot((x, y, z) => {
        if (x !== 0 || z !== 0) return null;
        if (y === 75) return 'oak_leaves';
        if (y === 70) return 'grass_block'; // exposed ground under a leaf canopy
        if (y === 64) return 'stone';
        return 'air';
    });
    assert.equal(findSurfaceTarget(bot).y, 71);
    bot.blockAt = () => null;
    assert.equal(findSurfaceTarget(bot), null);
    for (const obstruction of ['oak_log', 'water', 'oak_slab', 'cactus']) {
        const blocked = worldBot((x, y, z) => x || z ? null : y === 70 ? obstruction : y === 63 ? 'stone' : 'air');
        assert.equal(findSurfaceTarget(blocked), null, `${obstruction} is not a supported exposed standing cell`);
    }
    const roof = worldBot((x, y, z) => x || z ? null : y === 80 || y === 63 ? 'stone' : 'air');
    assert.equal(findSurfaceTarget(roof).y, 81, 'covered cave floor is not the exposed top');
    const grass = worldBot((x, y, z) => x || z ? null : y === 64 ? 'grass' : y === 63 ? 'grass_block' : 'air');
    assert.equal(findSurfaceTarget(grass).y, 64, 'non-colliding grass permits headroom');
});

await check('local burial detection is limited to a solid feet/head cell or a sealed pocket', () => {
    const buried = worldBot((x, y, z) => y === 64 ? 'stone' : y <= 63 ? 'stone' : 'air');
    assert.equal(isBuried(buried), true);
    const open = worldBot((x, y, z) => y <= 63 ? 'stone' : 'air');
    assert.equal(isBuried(open), false);
});

await check('dynamic goals finish on the owned predicate without goal_reached', async () => {
    const bot = worldBot();
    const baseline = listeners(bot);
    let dynamic = null;
    let reachedEvents = 0;
    bot.pathfinder.setGoal = function(g, isDynamic) {
        if (g) dynamic = isDynamic;
        this.goal = g;
        bot.emit('goal_updated', g);
    };
    const onReached = () => { reachedEvents++; };
    bot.on('goal_reached', onReached);
    const goal = new CoordinateGoal(coordinateTarget(5, 64, 0, 0));
    const action = navigateToGoal(bot, goal, undefined, { dynamic: true, timeoutMs: 100 });
    bot.emit('physicsTick');
    assert.equal(bot.pathfinder.goal, goal, 'a tick before arrival must keep moving');
    bot.entity.position.x = 5.5;
    bot.emit('physicsTick');
    await action;
    assert.equal(dynamic, true);
    assert.equal(reachedEvents, 0);
    assert.equal(bot.pathfinder.goal, null);
    bot.off('goal_reached', onReached);
    assert.deepEqual(listeners(bot), baseline);
});

await check('unfinished previews preserve the chosen policy; definitive noPath never starts movement', async () => {
    for (const status of ['partial', 'timeout', 'noPath']) {
        const bot = worldBot();
        let executionStarts = 0;
        bot.pathfinder.getPathFromTo = function* (movements) {
            assert.equal(movements.canDig, false);
            assert.deepEqual(movements.scafoldingBlocks, []);
            yield { result: { status, path: [] } };
        };
        const setGoal = bot.pathfinder.setGoal;
        bot.pathfinder.setGoal = function(g) {
            setGoal.call(this, g);
            if (g) {
                executionStarts++;
                assert.equal(this.movements.canDig, false);
                assert.deepEqual(this.movements.scafoldingBlocks, []);
                queueMicrotask(() => {
                    bot.entity.position.x = 5.5;
                    bot.emit('goal_reached', g);
                    this.goal = null;
                });
            }
        };
        assert.equal(await goToPosition(bot, 5, 100, 0, 0, 'area', 'walk'), status !== 'noPath');
        assert.equal(executionStarts, status === 'noPath' ? 0 : 1);
        assert.equal(bot.navigation.outcome, status === 'noPath' ? 'failed' : 'reached');
        assert.deepEqual(listeners(bot), {});
    }
});

await check('position skill returns failure for terminal search errors; surface propagates failure and restores tools', async () => {
    const bot = worldBot();
    bot.pathfinder.getPathFromTo = function* () { yield { result: { status: 'success', path: [1] } }; };
    const setGoal = bot.pathfinder.setGoal;
    bot.pathfinder.setGoal = function(g) {
        setGoal.call(this, g);
        if (g) queueMicrotask(() => bot.emit('path_update', { status: 'timeout', path: [] }));
    };
    const original = bot.pathfinder.bestHarvestTool;
    assert.equal(await goToPosition(bot, 5, 100, 0, 2, 'area', 'walk'), false);
    assert.ok(bot.navigation, bot.output);
    assert.equal(bot.navigation.outcome, 'failed');
    assert.equal(bot.pathfinder.goal, null);
    assert.equal(bot.pathfinder.bestHarvestTool, original);
    bot.entity.position.y = 50;
    assert.equal(await goToSurface(bot), false);
    assert.match(bot.output, /Could not reach the selected surface/);
    assert.deepEqual(listeners(bot), {});
});

console.log(JSON.stringify({ ok: true, checks: count, environment: 'offline; real A* on synthetic blocks' }));
