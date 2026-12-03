// Offline callback regression for the actual installed pathfinder implementation.
// VM instrumentation only seeds a route and exposes closure state; monitorMovement,
// resetPath, lock acquisition and every equip/activate/place callback run unchanged.
// No Minecraft connection, model request, package installation or world mutation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Script } from 'node:vm';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';

const require = createRequire(import.meta.url);
const installed = require.resolve('mineflayer-pathfinder');
const dependencyRequire = createRequire(installed);
const source = readFileSync(installed, 'utf8');
const anchor = "  bot.on('physicsTick', monitorMovement)";
assert.equal(source.split(anchor).length, 2, 'unique production monitor hook');
const instrumented = source.replace(anchor, `${anchor}
  bot.__placementFixture = {
    seed (goal, instructions) {
      bot.pathfinder.setGoal(goal)
      path = [{ x: 5.5, y: 64, z: 0.5, toBreak: [], toPlace: instructions.slice() }]
      pathUpdated = true
    },
    state () {
      return { building: placing, selected: placingBlock, returningPos,
        pathLength: path.length, pending: path[0]?.toPlace.length ?? 0,
        equipLocked: lockEquipItem._locked, placeLocked: lockPlaceBlock._locked,
        useLocked: lockUseBlock._locked }
    },
    locks: { equip: lockEquipItem, place: lockPlaceBlock, use: lockUseBlock }
  }`);

class FixtureMovements {
    constructor() { this.allowFreeMotion = false; this.emptyBlocks = new Set(); }
    clearCollisionIndex() {}
    getScaffoldingItem() { return { name: 'dirt', type: 1 }; }
}
class FixturePhysics {
    canStraightLine() { return false; }
    canSprintJump() { return false; }
    canWalkJump() { return false; }
}
const imported = { exports: {} };
new Script(instrumented, { filename: installed }).runInNewContext({
    module: imported, exports: imported.exports,
    require: name => name === './lib/movements' ? FixtureMovements
        : name === './lib/physics' ? FixturePhysics
            : name === 'perf_hooks' ? { performance: { now: () => 0 } }
                : dependencyRequire(name),
    console: { error() {} },
});
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};
const drain = async () => {
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
};
const goal = name => ({ name, isValid: () => true, hasChanged: () => false, isEnd: () => false });
const instruction = (x = 1, extra = {}) => ({ x, y: 63, z: 0, dx: 0, dy: 1, dz: 0, ...extra });
function fixture() {
    const bot = new EventEmitter();
    const calls = { equip: [], place: [], activate: [], controls: [], resets: [], phantom: [] };
    Object.assign(bot, {
        registry: { blocksByName: { water: { id: 1 }, lava: { id: 2 }, ladder: { id: 3 }, vine: { id: 4 } } },
        entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true },
        inventory: { items: () => [] },
        world: { setBlockStateId: (...args) => calls.phantom.push(args) },
        blockAt: position => ({ name: 'stone', type: 1, position, shapes: [[0, 0, 0, 1, 1, 1]] }),
        clearControlStates() {},
        setControlState: (...args) => calls.controls.push(args),
        look() {}, stopDigging() {},
        equip(...args) { const pending = deferred(); calls.equip.push({ args, ...pending }); return pending.promise; },
        placeBlock(...args) { const pending = deferred(); calls.place.push({ args, ...pending }); return pending.promise; },
        activateBlock(...args) { const pending = deferred(); calls.activate.push({ args, ...pending }); return pending.promise; },
    });
    imported.exports.pathfinder(bot);
    bot.pathfinder.LOSWhenPlacingBlocks = false;
    bot.on('path_reset', reason => calls.resets.push(reason));
    const seam = bot.__placementFixture;
    return { bot, calls, seam, tick: () => bot.emit('physicsTick'),
        seed: (name, blocks = [instruction()]) => { const nextGoal = goal(name); seam.seed(nextGoal, blocks); return nextGoal; } };
}
const unlocked = f => {
    const s = f.seam.state();
    assert.equal(s.equipLocked, false, 'equip lock released');
    assert.equal(s.placeLocked, false, 'place lock released');
    assert.equal(s.useLocked, false, 'activation lock released');
};
const checks = [];
async function check(name, body) { await body(); checks.push(name); console.log('PASS', name); }
const unhandled = [];
const onUnhandled = error => unhandled.push(error);
process.on('unhandledRejection', onUnhandled);
try {
    await check('delayed equip/place across physics ticks keeps one operation and writes no phantom block', async () => {
        const f = fixture(); f.seed('first'); f.tick();
        for (let i = 0; i < 8; i++) {
            f.tick();
            assert.deepEqual(f.calls.resets, [], 'an in-flight operation is not a lock failure');
        }
        assert.equal(f.calls.equip.length, 1);
        assert.equal(f.seam.state().building, true);
        assert.deepEqual(f.calls.resets, []);
        f.calls.equip[0].resolve(); await drain();
        assert.equal(f.calls.place.length, 1);
        for (let i = 0; i < 8; i++) {
            f.tick();
            assert.deepEqual(f.calls.resets, [], 'an in-flight operation is not a lock failure');
        }
        assert.equal(f.calls.equip.length, 1);
        assert.equal(f.calls.place.length, 1);
        assert.deepEqual(f.calls.resets, []);
        f.calls.place[0].resolve(); await drain();
        assert.equal(f.seam.state().building, false);
        assert.deepEqual(f.calls.phantom, []); unlocked(f);
    });
    await check('equip rejection exits building and releases its locks', async () => {
        const f = fixture(); f.seed('equip failure'); f.tick();
        f.calls.equip[0].reject(new Error('equip rejected')); await drain();
        assert.equal(f.seam.state().building, false);
        assert.equal(f.calls.place.length, 0);
        assert.ok(f.calls.resets.includes('equip_error')); unlocked(f);
    });
    await check('activation rejection after repeated ticks exits building without lock-busy reset', async () => {
        const f = fixture(); f.seed('door', [instruction(1, { useOne: true })]); f.tick();
        for (let i = 0; i < 8; i++) f.tick();
        assert.equal(f.calls.activate.length, 1);
        assert.deepEqual(f.calls.resets, []);
        f.calls.activate[0].reject(new Error('activation rejected')); await drain();
        assert.equal(f.seam.state().building, false);
        assert.ok(f.calls.resets.includes('use_block_error')); unlocked(f);
    });
    await check('place rejection exits building and releases its locks', async () => {
        const f = fixture(); f.seed('place failure'); f.tick();
        f.calls.equip[0].resolve(); await drain();
        f.calls.place[0].reject(new Error('place rejected')); await drain();
        assert.equal(f.seam.state().building, false);
        assert.ok(f.calls.resets.includes('place_error')); unlocked(f);
    });
    await check('a busy equip/place/use lock waits and never releases another owner', async () => {
        for (const kind of ['equip', 'place', 'use']) {
            const f = fixture(); f.seed(kind, [instruction(1, kind === 'use' ? { useOne: true } : {})]);
            const lock = f.seam.locks[kind]; assert.equal(lock.tryAcquire(), true);
            f.tick(); await drain();
            for (let i = 0; i < 4; i++) f.tick();
            assert.equal(lock._locked, true, `${kind} lock still belongs to holder`);
            assert.deepEqual(f.calls.resets, [], `${kind} busy does not reset`);
            assert.equal(f.calls.equip.length + f.calls.activate.length, 0);
            lock.release(); f.tick();
            if (kind === 'use') f.calls.activate[0].resolve();
            else { f.calls.equip[0].resolve(); await drain(); f.calls.place[0].resolve(); }
            await drain(); assert.equal(f.seam.state().building, false); unlocked(f);
        }
    });
    await check('setGoal(null) invalidates a delayed equip before it can place', async () => {
        const f = fixture(); f.seed('cancelled'); f.tick();
        f.bot.pathfinder.setGoal(null);
        f.calls.equip[0].resolve(); await drain();
        assert.equal(f.calls.place.length, 0);
        assert.equal(f.bot.pathfinder.goal, null);
        assert.equal(f.seam.state().building, false);
        assert.deepEqual(f.calls.phantom, []); unlocked(f);
    });
    await check('a replacement goal waits for old equip and ignores its late resolution or rejection', async () => {
        for (const reject of [false, true]) {
            const f = fixture(); f.seed('old'); f.tick();
            const next = f.seed('new', [instruction(9)]); f.tick();
            assert.equal(f.calls.equip.length, 1, 'old operation keeps lock until settled');
            const before = f.calls.resets.length;
            if (reject) f.calls.equip[0].reject(new Error('late equip failure'));
            else f.calls.equip[0].resolve();
            await drain();
            assert.equal(f.calls.resets.length, before, 'stale equip never resets new goal');
            assert.equal(f.bot.pathfinder.goal, next);
            assert.equal(f.calls.place.length, 0);
            f.tick(); assert.equal(f.calls.equip.length, 2);
            f.calls.equip[1].resolve(); await drain();
            assert.equal(f.calls.place[0].args[0].position.x, 9);
            f.calls.place[0].resolve(); await drain(); unlocked(f);
        }
    });
    await check('late place success/failure cannot reset a new goal, restore old returnPos or clear its controls', async () => {
        for (const reject of [false, true]) {
            const f = fixture(); f.seed('old', [instruction(1, { returnPos: new Vec3(99, 64, 99) })]); f.tick();
            f.calls.equip[0].resolve(); await drain();
            f.bot.pathfinder.LOSWhenPlacingBlocks = true;
            const next = f.seed('new', [instruction(9)]); f.tick();
            const before = { resets: f.calls.resets.length, controls: f.calls.controls.length, state: f.seam.state() };
            if (reject) f.calls.place[0].reject(new Error('late place failure'));
            else f.calls.place[0].resolve();
            await drain();
            assert.equal(f.calls.resets.length, before.resets);
            assert.equal(f.calls.controls.length, before.controls);
            assert.equal(f.bot.pathfinder.goal, next);
            assert.equal(f.seam.state().returningPos, null);
            assert.equal(f.seam.state().pending, before.state.pending, 'stale callback does not consume the new route');
            assert.equal(f.seam.state().selected, before.state.selected, 'new selected instruction stays owned');
            assert.equal(f.seam.state().building, before.state.building, 'stale callback does not clear new building state');
            f.bot.pathfinder.LOSWhenPlacingBlocks = false; f.tick();
            assert.equal(f.calls.equip.length, 2);
            f.calls.equip[1].resolve(); await drain();
            f.calls.place[1].resolve(); await drain(); unlocked(f);
        }
    });
    await check('late activation success/failure does not consume or reset a replacement route', async () => {
        for (const reject of [false, true]) {
            const f = fixture(); f.seed('old door', [instruction(1, { useOne: true }), instruction(2)]); f.tick();
            const next = f.seed('new door', [instruction(9, { useOne: true })]); f.tick();
            const before = { resets: f.calls.resets.length, state: f.seam.state() };
            if (reject) f.calls.activate[0].reject(new Error('late activation failure'));
            else f.calls.activate[0].resolve();
            await drain();
            assert.equal(f.bot.pathfinder.goal, next);
            assert.equal(f.calls.resets.length, before.resets);
            assert.equal(f.seam.state().pending, before.state.pending);
            assert.equal(f.seam.state().selected, before.state.selected);
            assert.equal(f.seam.state().building, before.state.building);
            f.tick(); assert.equal(f.calls.activate.length, 2);
            assert.equal(f.calls.activate[1].args[0].position.x, 9);
            f.calls.activate[1].resolve(); await drain(); unlocked(f);
        }
    });
    await check('stop during equip invalidates continuation and exits building', async () => {
        const f = fixture(); f.seed('stop'); f.tick(); f.bot.pathfinder.stop();
        f.calls.equip[0].resolve(); await drain();
        assert.equal(f.calls.place.length, 0);
        assert.equal(f.seam.state().building, false);
        assert.equal(f.bot.pathfinder.goal, null); unlocked(f);
    });
    await check('successful consecutive door instructions preserve the current owner', async () => {
        const f = fixture(); f.seed('two doors', [instruction(1, { useOne: true }), instruction(2, { useOne: true })]);
        f.tick(); f.calls.activate[0].resolve(); await drain();
        assert.equal(f.seam.state().building, true);
        assert.equal(f.seam.state().selected.x, 2);
        f.tick(); f.calls.activate[1].resolve(); await drain();
        assert.equal(f.seam.state().building, false); unlocked(f);
    });
    await check('an old callback cannot unlock or clear a different new operation already in flight', async () => {
        for (const oldKind of ['use', 'place']) for (const reject of [false, true]) {
            const f = fixture();
            f.seed('old', [instruction(1, oldKind === 'use' ? { useOne: true } : {})]); f.tick();
            if (oldKind === 'place') { f.calls.equip[0].resolve(); await drain(); }
            const next = f.seed('new', [instruction(9, oldKind === 'place' ? { useOne: true } : {})]); f.tick();
            const before = { resets: f.calls.resets.length, state: f.seam.state(),
                equip: f.calls.equip.length, activate: f.calls.activate.length };
            const oldPending = oldKind === 'use' ? f.calls.activate[0] : f.calls.place[0];
            if (reject) oldPending.reject(new Error('old operation rejected')); else oldPending.resolve();
            await drain();
            assert.equal(f.bot.pathfinder.goal, next);
            assert.equal(f.calls.resets.length, before.resets);
            assert.equal(f.seam.state().selected, before.state.selected);
            assert.equal(f.seam.state().building, true);
            if (oldKind === 'use') {
                assert.equal(f.seam.state().equipLocked, true);
                assert.equal(f.seam.state().placeLocked, true);
            } else assert.equal(f.seam.state().useLocked, true);
            f.tick();
            assert.equal(f.calls.equip.length, before.equip);
            assert.equal(f.calls.activate.length, before.activate);
            if (oldKind === 'use') {
                f.calls.equip[0].resolve(); await drain(); f.calls.place[0].resolve();
            } else f.calls.activate[0].resolve();
            await drain(); assert.equal(f.seam.state().building, false); unlocked(f);
        }
    });
    await check('resetting the same goal object still invalidates an older placement generation', async () => {
        const f = fixture(); const sameGoal = f.seed('same object'); f.tick();
        f.seam.seed(sameGoal, [instruction(9)]); f.tick();
        const before = f.calls.resets.length;
        f.calls.equip[0].resolve(); await drain();
        assert.equal(f.bot.pathfinder.goal, sameGoal);
        assert.equal(f.calls.resets.length, before);
        assert.equal(f.calls.place.length, 0);
        f.tick(); f.calls.equip[1].resolve(); await drain();
        assert.equal(f.calls.place[0].args[0].position.x, 9);
        f.calls.place[0].resolve(); await drain(); unlocked(f);
    });
    await check('a missing reference after equip reliably exits building', async () => {
        const f = fixture(); f.seed('reference unloaded'); f.tick(); f.bot.blockAt = () => null;
        f.calls.equip[0].resolve(); await drain();
        assert.equal(f.seam.state().building, false);
        assert.equal(f.calls.place.length, 0);
        assert.ok(f.calls.resets.includes('place_ref_missing')); unlocked(f);
    });
    await check('synchronous equip/activate/place exceptions follow the same cleanup as rejection', async () => {
        for (const phase of ['equip', 'activate', 'place']) {
            const f = fixture();
            f.bot[phase === 'equip' ? 'equip' : phase === 'activate' ? 'activateBlock' : 'placeBlock'] = () => {
                throw new Error('synchronous ' + phase);
            };
            f.seed(phase, [instruction(1, phase === 'activate' ? { useOne: true } : {})]); f.tick();
            if (phase === 'place') f.calls.equip[0].resolve();
            await drain();
            assert.equal(f.seam.state().building, false); unlocked(f);
        }
    });
    await drain(); assert.deepEqual(unhandled, [], 'no unhandled callback rejection');
    console.log(JSON.stringify({ ok: true, checks: checks.length, environment: 'offline; installed production pathfinder callbacks with VM route injection' }));
} finally {
    process.off('unhandledRejection', onUnhandled);
}
