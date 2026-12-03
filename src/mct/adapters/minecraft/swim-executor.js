// Explicit, bounded surface-swimming motor. The model selects the mode and
// target. This module neither searches for a shore nor plans/retries a route.
import Vec3 from 'vec3';
import { bodyActionsFor } from './crafting-session.js';

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const pointOf = value => value && ['x', 'y', 'z'].every(key => finite(value[key]) !== null)
    ? { x: value.x, y: value.y, z: value.z } : null;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const waterLike = new Set(['bubble_column', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant']);
const properties = block => block?.getProperties?.() ?? block?.properties ?? {};
const isWater = block => Boolean(block && (['water', 'flowing_water'].includes(block.name)
    || waterLike.has(block.name) || block.isWaterlogged === true || properties(block).waterlogged === true));
const executors = new WeakMap();

export function readSwimState(bot) {
    const entity = bot.entity ?? {}, position = pointOf(entity.position);
    const keys = bot.registry?.entitiesByName?.player?.metadataKeys;
    const poseIndex = Array.isArray(keys) ? keys.indexOf('pose') : -1;
    const rawPose = entity.pose ?? entity.metadata?.pose ?? (poseIndex >= 0 ? entity.metadata?.[poseIndex] : null);
    const pose = rawPose?.value ?? rawPose;
    // Mineflayer 4.33 does not update eyeHeight for the swimming pose itself.
    const eyeHeight = pose === 3 || String(pose).toLowerCase() === 'swimming' ? 0.4 : finite(entity.eyeHeight);
    const blockAt = point => {
        if (!point || typeof bot.blockAt !== 'function') return null;
        try { return bot.blockAt(new Vec3(Math.floor(point.x), Math.floor(point.y), Math.floor(point.z))); }
        catch { return null; }
    };
    let feetWater = null, headWater = null, headBlock = null;
    if (position) {
        const feet = blockAt(position);
        if (feet) feetWater = isWater(feet);
        if (eyeHeight !== null) {
            const eye = { ...position, y: position.y + eyeHeight }, block = blockAt(eye);
            headBlock = block?.name ?? null;
            if (block) {
                if (isWater(block)) {
                    const above = blockAt({ ...eye, y: Math.floor(eye.y) + 1 });
                    const level = waterLike.has(block.name) || block.isWaterlogged || properties(block).waterlogged === true
                        ? 0 : finite(properties(block).level ?? block.metadata);
                    const minimumHeight = level === null ? null : (8 - (level >= 8 ? 0 : level)) / 9;
                    if (above && isWater(above)) headWater = true;
                    else if (minimumHeight !== null && eye.y - Math.floor(eye.y) < minimumHeight) headWater = true;
                    else if (above && minimumHeight !== null) headWater = false;
                    // A missing upper block is unknown near the fluid surface.
                } else if (block.boundingBox === 'empty' || ['air', 'cave_air', 'void_air'].includes(block.name)) headWater = false;
            }
        }
    }
    if (headWater === null && typeof entity.isUnderWater === 'boolean') headWater = entity.isUnderWater;
    const oxygen = finite(bot.oxygenLevel);
    const airKey = Array.isArray(keys) ? keys.indexOf('air_supply') : -1;
    const rawAir = entity.metadata?.air_supply ?? (airKey >= 0 ? entity.metadata?.[airKey] : null);
    const air = finite(rawAir?.value ?? rawAir);
    return {
        position, health: finite(bot.health), oxygenLevel: oxygen !== null && oxygen >= 0 && oxygen <= 20 ? oxygen : null,
        airSupply: air !== null && air >= 0 ? air : null,
        inWater: typeof entity.isInWater === 'boolean' ? entity.isInWater : feetWater,
        headWater, headBlock, eyeHeight, onGround: entity.onGround === true, inLava: entity.isInLava === true,
    };
}

export class SwimExecutor {
    constructor({ bot, now = () => Date.now(), maxSamples = 512 } = {}) {
        if (!bot || typeof bot !== 'object' || typeof now !== 'function') throw new TypeError('SwimExecutor requires a bot and clock.');
        this.bot = bot; this.now = now; this.maxSamples = maxSamples;
        this.active = null; this.float = null; this.lastFloat = null;
    }
    state() {
        return {
            active: this.active ? { mode: this.active.mode, phase: this.active.phase } : null,
            float: this.float ? { startedAt: this.float.startedAt, expiresAt: this.float.expiresAt, risk: this.float.risk } : null,
            lastFloat: this.lastFloat,
        };
    }
    stopFloat(reason = 'new_body_action') {
        const active = this.float;
        if (!active) return;
        this.float = null;
        clearTimeout(active.timer);
        for (const [event, fn] of active.listeners) this.bot.removeListener(event, fn);
        if (active.ownsJump) this.bot.setControlState('jump', false);
        this.lastFloat = { reason, endedAt: this.now() };
    }
    startFloat(durationMs) {
        this.stopFloat('replaced');
        if (!durationMs) return;
        const state = { startedAt: this.now(), expiresAt: this.now() + durationMs, ownsJump: false, risk: null, listeners: [] };
        this.float = state;
        const tick = () => {
            if (this.float !== state) return;
            try {
                if (bodyActionsFor(this.bot).length || this.bot.pathfinder?.goal || this.bot.pathfinder?.isMoving?.()) return this.stopFloat('body_handoff');
                const facts = readSwimState(this.bot);
                if (facts.health !== null && facts.health <= 0) return this.stopFloat('dead');
                if (facts.inLava) return this.stopFloat('lava');
                if (facts.inWater === false && facts.onGround) return this.stopFloat('dry_ground');
                state.risk = facts.oxygenLevel === null ? 'oxygen_unknown' : facts.oxygenLevel <= 3 ? 'oxygen_low' : null;
                // Idle support owns ONLY jump. No yaw, target, horizontal input,
                // SDK movement or route choice is issued while waiting for LLM.
                const up = facts.inWater === true;
                if (up || state.ownsJump) this.bot.setControlState('jump', up);
                state.ownsJump = up;
            } catch { this.stopFloat('control_failed'); }
        };
        const end = () => this.stopFloat('life_or_connection_changed');
        for (const [event, fn] of [['physicsTick', tick], ['death', end], ['respawn', end], ['end', end]]) {
            this.bot.on(event, fn); state.listeners.push([event, fn]);
        }
        state.timer = setTimeout(() => this.stopFloat('float_budget_expired'), durationMs);
        state.timer.unref?.();
    }
    dispose() { this.active?.cancel('executor_disposed'); this.stopFloat('disposed'); }

    run(input = {}, { signal = null, isActive = () => true, setCancel = () => {} } = {}) {
        const bot = this.bot;
        if (!bot.on || typeof bot.setControlState !== 'function' || typeof bot.clearControlStates !== 'function' || typeof bot.look !== 'function') throw Object.assign(new Error('Swim requires Mineflayer controls and events.'), { code: 'SWIM_CONTROLS_UNAVAILABLE' });
        if (this.active) throw Object.assign(new Error('A swim executor is already active.'), { code: 'SWIM_BUSY' });
        const mode = input.mode ?? 'target', target = pointOf(input.target), range = input.range ?? 1;
        const timeoutMs = input.timeoutMs ?? 30000, floatAfterMs = input.floatAfterMs ?? 30000;
        const minOxygen = input.minOxygen ?? 6, minHealth = input.minHealth ?? 4;
        if (!['surface', 'target', 'exit'].includes(mode) || !target) throw Object.assign(new Error('Choose surface, target or exit with a finite numeric target.'), { code: 'INVALID_SWIM_TARGET' });
        if (!Number.isFinite(range) || range <= 0 || range > 8 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 180000 || !Number.isSafeInteger(floatAfterMs) || floatAfterMs < 0 || floatAfterMs > 60000 || !Number.isFinite(minOxygen) || minOxygen < 3 || minOxygen > 19 || !Number.isFinite(minHealth) || minHealth < 1 || minHealth > 20 || (input.requireWater !== undefined && typeof input.requireWater !== 'boolean')) throw Object.assign(new Error('Swim limits: range (0,8], timeout [1,180000], floatAfterMs [0,60000], minOxygen [3,19], minHealth [1,20].'), { code: 'INVALID_SWIM_LIMIT' });
        const initial = readSwimState(bot);
        if (!initial.position || distance(initial.position, target) > 64) throw Object.assign(new Error('Swim requires a known position and target within 64 blocks.'), { code: 'SWIM_TARGET_OUT_OF_RANGE' });
        this.stopFloat('swim_started');
        const startedAt = this.now(), samples = [], active = { mode, phase: 'starting', cancel: null };
        this.active = active;
        let enteredWater = false, exitedWater = false, sawSubmerged = false, breathingAt = null, recoveryReason = null;
        let minObservedOxygen = null, minObservedHealth = null, lastSampleAt = -Infinity, settled = false, timer, poll;
        return new Promise(resolve => {
            const snapshot = (facts, force = false) => {
                if (facts.oxygenLevel !== null) minObservedOxygen = minObservedOxygen === null ? facts.oxygenLevel : Math.min(minObservedOxygen, facts.oxygenLevel);
                if (facts.health !== null) minObservedHealth = minObservedHealth === null ? facts.health : Math.min(minObservedHealth, facts.health);
                if (force || this.now() - lastSampleAt >= 100) {
                    if (samples.length >= this.maxSamples) samples.splice(1, 1);
                    samples.push({ at: this.now(), phase: active.phase, ...facts }); lastSampleAt = this.now();
                }
            };
            const cleanup = () => {
                clearTimeout(timer); clearInterval(poll);
                for (const [event, fn] of listeners) bot.removeListener(event, fn);
                signal?.removeEventListener('abort', abort);
                try { bot.pathfinder?.setGoal?.(null); } catch { /* keep control cleanup */ }
                bot.clearControlStates();
                if (this.active === active) this.active = null;
            };
            const finish = (status, reason = null) => {
                if (settled) return;
                settled = true;
                const final = readSwimState(bot); snapshot(final, true); cleanup();
                const recoveredFailure = status === 'failed' && ['oxygen_low', 'oxygen_unknown', 'health_low'].includes(reason) && final.headWater === false;
                const supportMs = (status === 'succeeded' || recoveredFailure) && enteredWater && !final.onGround && (final.health === null || final.health > 0) ? floatAfterMs : 0;
                if (supportMs) this.startFloat(supportMs);
                resolve({ status, reason, mode, target, range, enteredWater, exitedWater, surfaced: sawSubmerged && final.headWater === false,
                    remaining: final.position ? distance(final.position, target) : null, minObservedOxygen, minObservedHealth,
                    recoveryAttempted: Boolean(recoveryReason), floatAfterMs: supportMs, startedAt, endedAt: this.now(), final, samples });
            };
            const cancel = reason => finish('cancelled', String(reason ?? 'cancelled'));
            const abort = () => cancel(signal?.reason ?? 'aborted');
            const dead = () => finish('failed', 'dead'), end = () => finish('failed', 'connection_ended'), respawn = () => finish('failed', 'life_changed');
            const tick = () => {
                if (settled) return;
                try {
                    if (signal?.aborted || !isActive()) return abort();
                    const facts = readSwimState(bot); snapshot(facts);
                    if (!facts.position) return finish('failed', 'position_unknown');
                    if (facts.health !== null && facts.health <= 0) return dead();
                    if (facts.inLava) return finish('failed', 'lava');
                    if (facts.inWater === true) enteredWater = true;
                    if (facts.headWater === true) sawSubmerged = true;
                    if (enteredWater && facts.inWater === false) exitedWater = true;
                    // No oxygen metadata is not a full air bar: use vertical
                    // movement only, then return a risk result if it stays unknown.
                    if (facts.inWater === true && facts.oxygenLevel === null && this.now() - startedAt >= 1000) recoveryReason ??= 'oxygen_unknown';
                    if (facts.inWater === true && facts.oxygenLevel !== null && facts.oxygenLevel <= minOxygen) recoveryReason ??= 'oxygen_low';
                    if (facts.health !== null && facts.health <= minHealth) recoveryReason ??= 'health_low';
                    if (facts.headWater === false) breathingAt ??= this.now(); else breathingAt = null;
                    const breathing = breathingAt !== null && this.now() - breathingAt >= 500;
                    if (recoveryReason && breathing) return finish('failed', recoveryReason);
                    const reached = distance(facts.position, target) <= range;
                    if (!recoveryReason && breathing && (!input.requireWater || enteredWater)
                        && ((mode === 'surface' && enteredWater) || (mode === 'target' && reached)
                            || (mode === 'exit' && reached && facts.onGround && facts.inWater === false))) return finish('succeeded');
                    const dx = target.x - facts.position.x, dz = target.z - facts.position.z, flat = Math.hypot(dx, dz);
                    const vertical = mode === 'surface' || Boolean(recoveryReason) || (facts.inWater === true && facts.oxygenLevel === null);
                    active.phase = recoveryReason ? 'risk_surface' : facts.inWater === true ? vertical ? 'ascending' : 'surface_swim' : 'approach';
                    Promise.resolve(bot.look(Math.atan2(-dx, -dz), 0, true)).catch(() => finish('failed', 'look_failed'));
                    bot.setControlState('forward', !vertical && flat > Math.min(range * 0.5, 0.25));
                    bot.setControlState('sprint', false); bot.setControlState('sneak', false);
                    bot.setControlState('jump', facts.inWater === true || (!vertical && facts.onGround && target.y > facts.position.y + 0.3));
                } catch (error) { finish('failed', String(error.code ?? error.message ?? 'control_failed')); }
            };
            const listeners = [['physicsTick', tick], ['death', dead], ['respawn', respawn], ['end', end]];
            for (const [event, fn] of listeners) bot.on(event, fn);
            signal?.addEventListener('abort', abort, { once: true });
            timer = setTimeout(() => finish('failed', recoveryReason ?? 'timeout'), timeoutMs);
            poll = setInterval(tick, 50);
            active.cancel = cancel; setCancel(cancel);
            if (signal?.aborted) return abort();
            // setGoal(null) clears synchronously, unlike stop()'s deferred stop.
            try { bot.pathfinder?.setGoal?.(null); bot.clearControlStates(); tick(); }
            catch { finish('failed', 'control_failed'); }
        });
    }
}
export function createSwimExecutor(options) {
    if (!executors.has(options.bot)) executors.set(options.bot, new SwimExecutor(options));
    return executors.get(options.bot);
}
export default SwimExecutor;
