// A direct Mineflayer-facing capability facade. The bot and GoalNear are
// injected primitives; this module imports no Mineflayer package or legacy code.

import Vec3 from 'vec3';
import { createPhysicalNearGoal } from './navigation-goal.js';
import { inspectPlacement, placementBlockFact } from './placement-inspection.js';
import { inspectCollection, resolveCollectionRequest, toolFingerprint, collectionLimits } from './collection-inspection.js';
import { createPickupTracker } from './collection-pickup.js';
import { inspectCrafting, resolveCraftingRequest, readCraftInventory, craftDeltaFacts } from './crafting-inspection.js';
import { craftingSessionFor, claimCraftingSession, releaseCraftingSession, passiveDuringCraft, craftingBusyError, bodyActionsFor, registerBodyAction, releaseBodyAction } from './crafting-session.js';
import { createSwimExecutor } from './swim-executor.js';
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (isRecord(value)) {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
};
const numberOr = (value, fallback = null) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const firstFn = (object, names) => names.map(name => ({ name, fn: object?.[name] })).find(item => typeof item.fn === 'function') ?? null;

function errorValue(error, code = 'CAPABILITY_FAILED') {
    if (isRecord(error) && typeof error.code === 'string') return { ...clone(error), message: typeof error.message === 'string' ? error.message : error.code };
    return { code, message: error instanceof Error ? error.message : String(error ?? code) };
}

function abortError(reason = 'aborted') {
    return { code: 'ABORTED', message: typeof reason === 'string' ? reason : 'capability operation aborted' };
}

function positionOf(value) {
    const position = value?.position ?? value?.pos ?? value;
    if (!position || typeof position !== 'object') return null;
    const x = numberOr(position.x);
    const y = numberOr(position.y);
    const z = numberOr(position.z);
    return x === null || y === null || z === null ? null : { x, y, z };
}

function targetOf(input = {}) {
    return input.target ?? input.destination ?? input.position ?? input.coordinates ?? input;
}

function blockNameOf(input = {}) {
    return String(input.blockType ?? input.block ?? input.item ?? input.name ?? '').trim();
}

function listenerOn(target, event, listener, cleanup) {
    if (typeof target?.on !== 'function') return false;
    target.on(event, listener);
    cleanup.push(() => {
        if (typeof target.off === 'function') target.off(event, listener);
        else target.removeListener?.(event, listener);
    });
    return true;
}

export const FACADE_CAPABILITIES = Object.freeze(['navigate', 'swim', 'wait', 'observe', 'stop', 'collect', 'craft', 'place', 'dig']);

export class MineflayerCapabilityFacade {
    constructor({ bot, GoalNear = null, now = () => Date.now(), defaultTimeoutMs = 30_000, maxItems = 64, placementMaxReach = 4.5 } = {}) {
        if (!bot || typeof bot !== 'object') throw new TypeError('bot facade is required.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.bot = bot;
        this.mctCapabilityFacade = true;
        this.GoalNear = GoalNear;
        this.now = now;
        this.defaultTimeoutMs = Number.isFinite(Number(defaultTimeoutMs)) && Number(defaultTimeoutMs) >= 0 ? Number(defaultTimeoutMs) : 30_000;
        this.maxItems = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : 64;
        if (!Number.isFinite(placementMaxReach) || placementMaxReach <= 0 || placementMaxReach > 6) throw new TypeError('placementMaxReach must be in (0,6]');
        this.placementMaxReach = placementMaxReach;
        this.craftingOptions = { maxCrafts: 64, maxRecipes: 32, tableReach: 4.5 };
        this.swimExecutor = createSwimExecutor({ bot, now });
        bot.mctSwimExecutor = this.swimExecutor;
        this.active = new Map();
        this.sequence = 0;
    }

    isDrained({ includeSupport = true } = {}) {
        return this.active.size === 0 && bodyActionsFor(this.bot).length === 0 && !craftingSessionFor(this.bot) && (!includeSupport || !this.swimExecutor.float);
    }

    _actionId(input = {}) {
        return String(input.actionId ?? input.id ?? `facade-action:${++this.sequence}`);
    }

    _run(capability, input, context, work) {
        const actionId = this._actionId(input);
        const startedAt = numberOr(this.now(), Date.now());
        const signal = context?.signal ?? input?.signal ?? null;
        const timeoutMs = numberOr(input.timeoutMs, this.defaultTimeoutMs);
        let cancelWork = () => {};
        let timeoutHandle = null;
        let removeAbort = () => {};
        let settled = false;
        const entry = { actionId, capability, input, cancel: reason => cancelWork(reason), signal };
        this.active.set(actionId, entry);
        const finish = (status, result = undefined, error = null) => {
            if (settled) return null;
            settled = true;
            if (timeoutHandle) clearTimeout(timeoutHandle);
            removeAbort();
            cancelWork = () => {};
            this.active.delete(actionId);
            const endedAt = numberOr(this.now(), startedAt);
            return {
                ok: status === 'succeeded',
                status,
                actionId,
                capability,
                result: clone(result),
                error: error ? errorValue(error, status === 'cancelled' ? 'ABORTED' : 'CAPABILITY_FAILED') : null,
                startedAt,
                endedAt,
                durationMs: Math.max(0, endedAt - startedAt),
            };
        };
        return new Promise(resolve => {
            const cancel = reason => {
                try { cancelWork(reason); } catch { /* best-effort cleanup */ }
                const error = abortError(reason);
                if (craftingSessionFor(this.bot)?.actionId === actionId) error.details = craftingBusyError(this.bot).details;
                else if (entry.bodyOwner && ['collect','dig'].includes(capability)) error.details = { phase: entry.bodyOwner.phase ?? null, sdkDigInvoked: entry.bodyOwner.sdkDigInvoked ?? false, requiresFreshObservation: true };
                resolve(finish('cancelled', undefined, error));
            };
            entry.cancel = cancel;
            if (signal?.aborted) return cancel(signal.reason);
            if (signal?.addEventListener) {
                const onAbort = () => cancel(signal.reason);
                signal.addEventListener('abort', onAbort, { once: true });
                removeAbort = () => signal.removeEventListener?.('abort', onAbort);
            }
            if (timeoutMs > 0) timeoutHandle = setTimeout(() => {
                try { cancelWork('timeout'); } catch { /* best-effort cleanup */ }
                resolve(finish('timed_out', undefined, { code: 'CAPABILITY_TIMEOUT', message: `operation exceeded ${timeoutMs}ms`, ...(craftingSessionFor(this.bot)?.actionId === actionId ? { details: craftingBusyError(this.bot).details } : entry.bodyOwner && ['collect', 'dig'].includes(capability) ? { details: { phase: entry.bodyOwner.phase ?? null, sdkDigInvoked: entry.bodyOwner.sdkDigInvoked ?? false, requiresFreshObservation: true } } : {}) }));
            }, timeoutMs);
            Promise.resolve().then(() => {
                if (settled) throw abortError(signal?.reason ?? 'operation_cancelled');
                if (craftingSessionFor(this.bot) && !passiveDuringCraft(capability, input)) throw craftingBusyError(this.bot);
                if (!passiveDuringCraft(capability, input) && bodyActionsFor(this.bot).some(value => ['collect', 'dig'].includes(value.capability))) throw { code: 'RESOURCE_ACTION_IN_PROGRESS', message: 'A mining action is still running or draining.', details: { actions: bodyActionsFor(this.bot).map(value => ({ actionId: value.actionId, capability: value.capability, phase: value.phase ?? null })) } };
                if (['navigate', 'swim'].includes(capability) && bodyActionsFor(this.bot).some(value => ['navigate', 'swim'].includes(value.capability))) throw { code: 'MOVEMENT_ACTION_IN_PROGRESS', message: 'Another movement action is still running or draining.', details: { actions: bodyActionsFor(this.bot).map(value => ({ actionId: value.actionId, capability: value.capability, phase: value.phase ?? null })) } };
                if (['craft', 'collect', 'dig'].includes(capability) && bodyActionsFor(this.bot).length) throw { code: 'BODY_ACTION_IN_PROGRESS', message: 'Another body action is still running or draining on this bot.', details: { actions: bodyActionsFor(this.bot).map(value => ({actionId:value.actionId,capability:value.capability})) } };
                if (!passiveDuringCraft(capability, input)) this.swimExecutor.stopFloat('new_body_action');
                entry.started = true;
                const bodyOwner = passiveDuringCraft(capability, input) ? null : { actionId, capability };
                if (bodyOwner) registerBodyAction(this.bot, bodyOwner);
                try {
                    entry.bodyOwner = bodyOwner;
                    const value = work({ signal, actionId, bodyOwner, isActive: () => !settled, setCancel: fn => { cancelWork = typeof fn === 'function' ? fn : () => {}; } });
                    return Promise.resolve(value).finally(() => { if (bodyOwner) releaseBodyAction(this.bot, bodyOwner); });
                } catch (error) { if (bodyOwner) releaseBodyAction(this.bot, bodyOwner); throw error; }
            }).then(
                value => { const result = finish('succeeded', value); if (result) resolve(result); },
                error => { const result = finish('failed', undefined, error); if (result) resolve(result); },
            );
        });
    }

    _pathfinder() {
        return this.bot.pathfinder ?? this.bot.navigation ?? null;
    }

    _goalReachedValue(value, point, range) {
        const emitted = positionOf(value?.position ?? value?.pos ?? value);
        if (!emitted) return false;
        const dx = emitted.x - point.x;
        const dy = emitted.y - point.y;
        const dz = emitted.z - point.z;
        return dx * dx + dy * dy + dz * dz <= range * range;
    }

    _goalReached(point, range) {
        const current = positionOf(this.bot.entity?.position ?? this.bot.entity ?? this.bot.position);
        if (!current) return false;
        const dx = current.x - point.x;
        const dy = current.y - point.y;
        const dz = current.z - point.z;
        return dx * dx + dy * dy + dz * dz <= range * range;
    }

    _goal(target, range) {
        const Goal = this.GoalNear ?? this.bot.mctGoalNear ?? this.bot.GoalNear ?? this._pathfinder()?.GoalNear ?? this._pathfinder()?.goals?.GoalNear;
        if (typeof Goal !== 'function') return null;
        const point = positionOf(target);
        if (!point) throw Object.assign(new Error('navigate target requires x, y, and z'), { code: 'INVALID_TARGET' });
        return createPhysicalNearGoal(Goal, point, range);
    }

    navigate(input = {}, context = {}) {
        return this._run('navigate', input, context, ({ setCancel }) => {
            const pathfinder = this._pathfinder();
            const target = targetOf(input);
            const point = positionOf(target);
            if (!point) throw Object.assign(new Error('navigate target requires x, y, and z'), { code: 'INVALID_TARGET' });
            const range = numberOr(input.range ?? input.closeness ?? input.distance, 1);
            const cleanup = [];
            const stop = reason => {
                cleanup.splice(0).forEach(fn => fn());
                try { pathfinder?.setGoal?.(null); } catch { /* best-effort goal clear */ }
                try { pathfinder?.stop?.(); } catch { /* best-effort path stop */ }
                try { this.bot.clearControlStates?.(); } catch { /* best-effort control clear */ }
                try { this.bot.stop?.(reason); } catch { /* best-effort bot stop */ }
            };
            setCancel(stop);
            const pathfinderGoto = firstFn(pathfinder, ['goto']);
            const direct = pathfinderGoto ?? firstFn(this.bot, ['navigate', 'goto', 'goTo', 'moveTo']);
            if (direct) {
                const receiver = pathfinderGoto ? pathfinder : this.bot;
                const argument = pathfinderGoto ? this._goal(target, range) ?? point : point;
                return Promise.resolve(direct.fn.call(receiver, argument, context))
                    .then(value => {
                        if (!this._goalReached(point, range)) {
                            throw Object.assign(new Error('navigation operation returned before reaching goal'), { code: 'GOAL_NOT_REACHED' });
                        }
                        return { target: point, range, value: clone(value) };
                    })
                    .catch(error => { stop('navigate_failed'); throw error; });
            }
            if (!pathfinder) throw Object.assign(new Error('bot facade has no pathfinder'), { code: 'CAPABILITY_UNAVAILABLE' });
            const goal = this._goal(target, range);
            if (!goal || typeof pathfinder.setGoal !== 'function') throw Object.assign(new Error('pathfinder requires setGoal and GoalNear'), { code: 'CAPABILITY_UNAVAILABLE' });
            return new Promise((resolve, reject) => {
                let done = false;
                const finish = (error, value) => {
                    if (done) return;
                    done = true;
                    if (error) stop('navigate_failed');
                    cleanup.splice(0).forEach(fn => fn());
                    error ? reject(error) : resolve({ target: point, range, value: clone(value) });
                };
                const reached = value => {
                    if (!this._goalReachedValue(value, point, range) && !this._goalReached(point, range)) {
                        finish(Object.assign(new Error('pathfinder reported goal reached before bot entered range'), { code: 'GOAL_NOT_REACHED' }));
                        return;
                    }
                    finish(null, value ?? { reached: true });
                };
                const failed = value => finish(errorValue(value, 'PATH_FAILED'));
                for (const event of ['goal_reached', 'goalReached', 'reached']) listenerOn(pathfinder, event, reached, cleanup);
                for (const event of ['path_reset', 'path_failed', 'pathFailed']) listenerOn(pathfinder, event, failed, cleanup);
                try {
                    const value = pathfinder.setGoal(goal);
                    if (value && typeof value.then === 'function') value.then(reached, failed);
                    else if (value === false) failed({ code: 'PATH_REJECTED', message: 'pathfinder rejected goal' });
                    else if (typeof pathfinder.on !== 'function') reached({ accepted: true });
                } catch (error) { failed(error); }
            });
        });
    }

    swim(input = {}, context = {}) {
        return this._run('swim', input, context, ({ signal, isActive, setCancel }) =>
            this.swimExecutor.run(input, { signal, isActive, setCancel }).then(result => {
                if (result.status === 'succeeded') return result;
                const code = result.reason === 'oxygen_low' ? 'SWIM_OXYGEN_LOW' : result.reason === 'health_low' ? 'SWIM_HEALTH_LOW' : result.reason === 'timeout' ? 'SWIM_TIMEOUT' : 'SWIM_FAILED';
                throw Object.assign(new Error(`Swim executor ${result.reason ?? result.status}.`), { code, details: result });
            }));
    }

    fight(input = {}, context = {}) {
        return this._run('fight', input, context, async ({ setCancel, signal }) => {
            const wanted = String(input.target ?? input.entityType ?? input.name ?? '').trim().toLowerCase();
            const entities = () => Object.values(this.bot.entities ?? {});
            const findTarget = () => {
                const candidates = entities().filter(entity => {
                    if (!entity || entity === this.bot.entity) return false;
                    if (!wanted) return true;
                    return String(entity.name ?? entity.displayName ?? entity.type ?? '').toLowerCase().includes(wanted)
                        || String(entity.type ?? '').toLowerCase() === wanted;
                });
                const origin = positionOf(this.bot.entity?.position ?? this.bot.entity);
                return candidates.sort((left, right) => {
                    const lp = positionOf(left.position);
                    const rp = positionOf(right.position);
                    const ld = origin && lp ? (lp.x - origin.x) ** 2 + (lp.y - origin.y) ** 2 + (lp.z - origin.z) ** 2 : Infinity;
                    const rd = origin && rp ? (rp.x - origin.x) ** 2 + (rp.y - origin.y) ** 2 + (rp.z - origin.z) ** 2 : Infinity;
                    return ld - rd;
                })[0] ?? null;
            };
            const target = findTarget();
            if (!target) throw Object.assign(new Error(`no fight target found: ${wanted || 'nearest'}`), { code: 'NO_TARGET' });
            if (!this.bot.pvp?.attack && typeof this.bot.attack !== 'function') {
                throw Object.assign(new Error('bot requires pvp.attack or attack'), { code: 'CAPABILITY_UNAVAILABLE' });
            }
            if (input.weapon && typeof this.bot.equip === 'function') {
                const item = this.bot.inventory?.findInventoryItem?.(input.weapon)
                    ?? (typeof this.bot.inventory?.items === 'function' ? this.bot.inventory.items().find(value => value?.name === input.weapon) : null);
                if (item) await this.bot.equip(item, 'hand');
            }
            const cleanups = [];
            let timer = null;
            let poll = null;
            let settled = false;
            const timeoutMs = Math.max(500, numberOr(input.timeoutMs ?? input.durationMs, 10_000));
            const stopAttack = reason => {
                this.bot.pvp?.stop?.();
                this.bot.pathfinder?.stop?.();
                return reason;
            };
            setCancel(stopAttack);
            const done = (resolve, value) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (poll) clearInterval(poll);
                cleanups.splice(0).forEach(cleanup => cleanup());
                this.bot.pvp?.stop?.();
                resolve(value);
            };
            return new Promise(resolve => {
                listenerOn(this.bot, 'entityGone', gone => {
                    if (gone?.id === target.id) done(resolve, { targetId: target.id, target: wanted || target.name, defeated: true });
                }, cleanups);
                listenerOn(this.bot, 'death', () => done(resolve, { targetId: target.id, target: wanted || target.name, defeated: false, endedBy: 'self_death' }), cleanups);
                if (this.bot.pvp?.attack) this.bot.pvp.attack(target);
                else this.bot.attack(target);
                poll = setInterval(() => {
                    const current = this.bot.entities?.[target.id];
                    if (!current || current.isValid === false || (Number.isFinite(Number(current.health)) && Number(current.health) <= 0)) {
                        done(resolve, { targetId: target.id, target: wanted || target.name, defeated: true });
                    }
                    if (signal?.aborted) done(resolve, { targetId: target.id, target: wanted || target.name, defeated: false, endedBy: 'cancelled' });
                }, 100);
                timer = setTimeout(() => done(resolve, { targetId: target.id, target: wanted || target.name, defeated: false, endedBy: 'timeout' }), timeoutMs);
            });
        });
    }

    sleep(input = {}, context = {}) {
        return this._run('sleep', input, context, async ({ setCancel }) => {
            if (typeof this.bot.sleep !== 'function') throw Object.assign(new Error('bot requires sleep'), { code: 'CAPABILITY_UNAVAILABLE' });
            const bed = input.bedPosition && typeof this.bot.blockAt === 'function'
                ? this.bot.blockAt(input.bedPosition)
                : this.bot.findBlock?.({
                    matching: block => String(block?.name ?? '').endsWith('_bed'),
                    maxDistance: input.maxDistance ?? 16,
                });
            if (!bed) throw Object.assign(new Error('no bed found'), { code: 'NO_BED' });
            setCancel(reason => {
                this.bot.wake?.();
                return reason;
            });
            await this.bot.sleep(bed);
            return {
                bed: positionOf(bed.position ?? bed),
                sleeping: Boolean(this.bot.isSleeping ?? true),
            };
        });
    }

    wait(input = {}, context = {}) {
        return this._run('wait', input, context, ({ setCancel }) => {
            const durationMs = numberOr(input.durationMs ?? input.ms ?? input.duration, 0);
            if (durationMs < 0) throw new TypeError('wait duration must be non-negative');
            const method = firstFn(this.bot, ['wait']);
            if (method) return Promise.resolve(method.fn.call(this.bot, durationMs, context)).then(value => ({ durationMs, value: clone(value) }));
            if (input.useSleep === true || input.mode === 'sleep') {
                const sleep = firstFn(this.bot, ['sleep']);
                if (sleep) return Promise.resolve(sleep.fn.call(this.bot, context)).then(value => ({ durationMs, value: clone(value), mode: 'sleep' }));
            }
            return new Promise(resolve => {
                const handle = setTimeout(() => resolve({ durationMs }), durationMs);
                setCancel(() => clearTimeout(handle));
            });
        });
    }

    observe(input = {}, context = {}) {
        return this._run('observe', input, context, () => {
            if (input.scope === 'placement') return this.inspectPlacement(input);
            if (input.scope === 'crafting') return this.inspectCrafting(input);
            if (input.scope === 'collection') return this.inspectCollection(input);
            const method = firstFn(this.bot, ['observe', 'snapshot', 'readState']);
            if (method) return Promise.resolve(method.fn.call(this.bot, input, context));
            const entity = this.bot.entity ?? this.bot.player ?? {};
            const position = positionOf(typeof this.bot.getPosition === 'function' ? this.bot.getPosition() : entity.position ?? entity);
            let block = null;
            const blockPosition = input.blockPosition ?? input.position ?? null;
            if (blockPosition && typeof this.bot.blockAt === 'function') {
                const value = this.bot.blockAt(blockPosition);
                block = value ? { name: value.name ?? value.type ?? null, type: value.type ?? null, position: positionOf(value.position ?? blockPosition), properties: clone(value.properties ?? {}) } : null;
            }
            const inventory = typeof this.bot.getInventory === 'function' ? this.bot.getInventory() : this.bot.inventory;
            const items = typeof inventory?.items === 'function' ? inventory.items() : inventory?.items ?? inventory?.slots ?? [];
            return {
                observedAt: this.now(),
                position,
                dimension: this.bot.game?.dimension ?? this.bot.dimension ?? null,
                health: numberOr(this.bot.health ?? entity.health),
                food: numberOr(this.bot.food ?? entity.food),
                inventory: (Array.isArray(items) ? items : Object.values(items ?? {})).slice(0, input.maxItems ?? this.maxItems).map(clone),
                block,
                worldTick: this.bot.worldTick ?? this.bot.time?.age ?? this.bot.time?.worldAge ?? null,
                navigation: clone(this.bot.navigation ?? this._pathfinder()?.navigation ?? null),
            };
        });
    }

    inspectCrafting(input = {}) {
        return inspectCrafting({ bot: this.bot, input, now: this.now, ...this.craftingOptions });
    }

    async craft(input = {}, context = {}) {
        return this._run('craft', input, context, async ({ setCancel, isActive, signal, actionId }) => {
            const checkActive = () => { if (!isActive() || signal?.aborted) throw abortError(signal?.reason); };
            const resolve = (request, owner = null) => {
                checkActive();
                const resolved = resolveCraftingRequest({ bot: this.bot, input: request, now: this.now, ...this.craftingOptions, executionOwner: owner });
                const inspection = resolved.inspection;
                if (!inspection.ok) throw { ...inspection.error, inspection };
                if (!resolved.recipe) throw { code: 'RECIPE_SELECTION_REQUIRED', message: 'Choose an explicit recipeId from the catalog; no first recipe was selected.', field: 'recipeId', received: input.recipeId ?? null, allowed: 'current catalog recipeId', inspection };
                if (this.bot.currentWindow) throw { code: 'WINDOW_BUSY', message: 'Another window is open; no window was closed automatically.', details: { type: this.bot.currentWindow.type ?? null } };
                return resolved;
            };
            if (typeof this.bot.craft !== 'function') throw { code: 'CAPABILITY_UNAVAILABLE', message: 'bot requires craft' };
            const initial = resolve(input);
            const owner = { actionId, sdkInFlight: false, completedCrafts: 0, attemptedCrafts: 0, requestedCrafts: initial.inspection.crafts };
            if (!claimCraftingSession(this.bot, owner)) throw craftingBusyError(this.bot);
            // Do not close an in-flight SDK crafting window on cancellation:
            // the SDK may otherwise redirect remaining clicks into inventory.
            setCancel(() => {});
            const steps = [];
            let attempt = null;
            try {
                for (let index = 0; index < initial.inspection.crafts; index++) {
                    const request = { ...input, crafts: initial.inspection.crafts - index, dimension: initial.inspection.dimension };
                    delete request.count; delete request.amount;
                    const current = resolve(request, owner);
                    const before = readCraftInventory(this.bot);
                    checkActive();
                    attempt = { before, recipe: current.recipe, repetition: index + 1, sdkReturned: false };
                    owner.attemptedCrafts++; owner.sdkInFlight = true;
                    try { await this.bot.craft(current.recipe, 1, current.tableBlock); attempt.sdkReturned = true; }
                    finally { owner.sdkInFlight = false; }
                    checkActive();
                    const changes = craftDeltaFacts(this.bot, current.recipe, before, readCraftInventory(this.bot));
                    const dimension = String(this.bot.game?.dimension ?? this.bot.dimension ?? '').replace(/^minecraft:/, '');
                    if (dimension !== initial.inspection.dimension || !changes.length || changes.some(change => change.actual !== change.expected)) {
                        throw { code: 'CRAFT_NOT_CONFIRMED', message: 'SDK returned without the expected local inventory delta in the same dimension. Re-observe; no batch was retried.',
                            details: { completedCrafts: owner.completedCrafts, attemptedCrafts: index + 1, changes, dimension, expectedDimension: initial.inspection.dimension } };
                    }
                    owner.completedCrafts++; steps.push({ repetition: index + 1, changes }); attempt = null;
                }
                return { item: initial.inspection.item, recipeId: input.recipeId, crafts: owner.completedCrafts, expectedOutput: initial.inspection.selectedRecipe.output,
                    dimension: initial.inspection.dimension, steps, confirmation: 'local_inventory_delta', taskVerified: false };
            } catch (error) {
                const observedInventory = readCraftInventory(this.bot);
                const changes = attempt ? craftDeltaFacts(this.bot, attempt.recipe, attempt.before, observedInventory) : [];
                const matches = changes.length > 0 && changes.every(change => change.actual === change.expected);
                const effectStatus = matches ? (attempt.sdkReturned ? 'local_delta_observed_after_failed_confirmation' : 'local_delta_observed_after_sdk_error') : changes.some(change => change.actual !== null && change.actual !== 0) ? 'partial_local_delta_observed' : 'no_local_delta_observed';
                throw { ...errorValue(error, 'CRAFT_EXECUTION_FAILED'), details: { ...(error?.details ?? {}), completedCrafts: owner.completedCrafts, confirmedCrafts: owner.completedCrafts, attemptedCrafts: owner.attemptedCrafts, requestedCrafts: initial.inspection.crafts, confirmedSteps: steps, lastAttempt: attempt ? { repetition: attempt.repetition, sdkReturned: attempt.sdkReturned, effectStatus, changes } : null, retryRequiresFreshObservation: true, observedInventory } };
            } finally { releaseCraftingSession(this.bot, owner); }
        });
    }

    inspectCollection(input = {}) {
        return inspectCollection({ bot: this.bot, input, now: this.now });
    }

    collect(input = {}, context = {}) { return this._mine('collect', input, context); }

    _mine(capability, input, context) {
        return this._run(capability, input, context, async ({ setCancel, isActive, signal, bodyOwner }) => {
            const checkActive = () => { if (!isActive() || signal?.aborted) throw abortError(signal?.reason); };
            const ready = request => {
                checkActive();
                const resolved = resolveCollectionRequest({ bot: this.bot, input: { ...request, operation: capability }, now: this.now, executionOwner: bodyOwner });
                const inspection = resolved.inspection;
                if (!inspection.ok) throw { ...inspection.error, inspection };
                if (inspection.selectionRequired) throw { code: 'TOOL_SELECTION_REQUIRED', field: 'tool/toolSlot', message: 'Choose hand, held, an unambiguous tool name or an observed inventory slot.', inspection };
                return resolved;
            };
            if (typeof this.bot.dig !== 'function' || typeof this.bot.lookAt !== 'function') throw { code: 'CAPABILITY_UNAVAILABLE', message: 'Explicit mining requires dig and lookAt.' };
            const first = ready(input).inspection;
            if (typeof (input.block ?? input.blockType ?? input.expectedBlock) !== 'string' || !(input.block ?? input.blockType ?? input.expectedBlock).trim()) throw { code: 'BLOCK_EXPECTATION_REQUIRED', field: 'block', message: 'State the block type observed at the explicit target.', inspection: first };
            const pickup = input.pickup;
            const waitMs = input.pickupWaitMs ?? collectionLimits().maxPickupWaitMs;
            if (capability === 'collect' && (!isRecord(pickup) || typeof pickup.item !== 'string' || !this.bot.registry?.itemsByName?.[pickup.item.replace(/^minecraft:/, '')] || !Number.isSafeInteger(pickup.minCount) || pickup.minCount < 1 || pickup.minCount > 64 || !Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > collectionLimits().maxPickupWaitMs)) throw { code: 'INVALID_PICKUP_CRITERION', field: 'pickup/pickupWaitMs', message: 'Choose a registered pickup item, minCount in [1,64], and wait in [0,2000]ms.' };
            let tracker = null, sdkDigInvoked = false;
            const target = first.target;
            const currentBlock = () => { try { return placementBlockFact(this.bot.blockAt(new Vec3(target.x, target.y, target.z)), target); } catch { return null; } };
            const dimension = () => String(this.bot.game?.dimension ?? this.bot.dimension ?? '').replace(/^minecraft:/, '');
            setCancel(() => { tracker?.cancel(); if (sdkDigInvoked) this.bot.stopDigging?.(); });
            try {
                bodyOwner.phase = 'equip';
                const selected = ready(input);
                if (input.tool === 'hand') {
                    if (this.bot.heldItem) {
                        if (typeof this.bot.setQuickBarSlot !== 'function') throw { code: 'CAPABILITY_UNAVAILABLE', message: 'Selecting the requested empty hotbar slot requires setQuickBarSlot.' };
                        this.bot.setQuickBarSlot(input.handSlot);
                    }
                } else if (input.tool !== 'held') {
                    if (typeof this.bot.equip !== 'function') throw { code: 'CAPABILITY_UNAVAILABLE', message: 'Equip is required for the selected tool.' };
                    await this.bot.equip(selected.toolItem, 'hand');
                }
                checkActive();
                const request = { ...input, target, block: first.block.name, dimension: first.dimension, tool: 'held' };
                delete request.toolSlot;
                if (first.block.stateId !== null) request.stateId = first.block.stateId;
                const recheck = () => {
                    const value = ready(request);
                    if (toolFingerprint(this.bot.heldItem) !== first.selectedTool.fingerprint) throw { code: 'TOOL_CHANGED', message: 'Held tool content differs from the selected tool; no substitute was used.', details: { expected: first.selectedTool.fingerprint, actual: toolFingerprint(this.bot.heldItem) } };
                    return value;
                };
                recheck(); bodyOwner.phase = 'look';
                await this.bot.lookAt(new Vec3(target.x + .5, target.y + .5, target.z + .5), true);
                checkActive(); const current = recheck();
                if (capability === 'collect') tracker = createPickupTracker({ bot: this.bot, target, pickup: { ...pickup, item: pickup.item.replace(/^minecraft:/, '') }, waitMs, now: this.now });
                checkActive(); bodyOwner.phase = 'dig'; sdkDigInvoked = true; bodyOwner.sdkDigInvoked = true;
                // No internal lookAt await: cancellation cannot start a late dig.
                await this.bot.dig(current.block, 'ignore');
                checkActive(); const after = currentBlock();
                if (dimension() !== first.dimension || !after || !['air','cave_air','void_air'].includes(after.name)) throw { code: 'BREAK_NOT_CONFIRMED', message: 'The selected block was not observed removed in the same dimension.', details: { after, dimension: dimension() } };
                bodyOwner.phase = 'pickup';
                const pickupResult = tracker ? await tracker.wait() : null;
                checkActive();
                if (tracker && !pickupResult.confirmed) throw { code: 'PICKUP_NOT_CONFIRMED', message: 'Block removal, item drop and self inventory gain are distinct. No chase or retry was started.', details: { blockRemoved: true, pickup: pickupResult } };
                return { target, block: first.block, after, dimension: first.dimension, tool: first.selectedTool, blockRemoved: true, pickup: pickupResult,
                    confirmation: tracker ? 'local_break_with_correlated_pickup' : 'local_break_observed', taskVerified: false };
            } catch (error) {
                const after = currentBlock();
                throw { ...errorValue(error, 'COLLECTION_EXECUTION_FAILED'), details: { ...(error?.details ?? {}), phase: bodyOwner.phase ?? null, sdkDigInvoked, after,
                    blockRemoved: dimension() === first.dimension && after ? ['air','cave_air','void_air'].includes(after.name) : null, pickup: tracker?.snapshot() ?? null, requiresFreshObservation: true } };
            } finally { tracker?.cleanup(); }
        });
    }

    inspectPlacement(input = {}) {
        return inspectPlacement({ bot: this.bot, input, now: this.now, maxReach: this.placementMaxReach });
    }

    async place(input = {}, context = {}) {
        return this._run('place', input, context, async ({ setCancel, isActive, signal }) => {
            const checkActive = () => { if (!isActive() || signal?.aborted) throw abortError(signal?.reason); };
            const requireReady = request => {
                checkActive();
                const inspection = this.inspectPlacement(request);
                if (!inspection.ok) throw { ...inspection.error, inspection };
                return inspection;
            };
            if (typeof this.bot.placeBlock !== 'function' || typeof this.bot.equip !== 'function') {
                throw { code: 'CAPABILITY_UNAVAILABLE', message: 'bot requires placeBlock and equip' };
            }
            const first = requireReady(input);
            setCancel(() => { this.bot.stopDigging?.(); });
            const items = typeof this.bot.inventory?.items === 'function' ? this.bot.inventory.items() : [];
            const item = items.find(value => value?.name === first.blockType && value.count > 0);
            if (!item) throw { code: 'MISSING_ITEM', message: 'Requested item changed before equip.', field: 'blockType', received: first.blockType, allowed: { minimumCount: 1 } };
            await this.bot.equip(item, 'hand');
            // Equip yields: re-read destination, selected face, reach, inventory and
            // dimension. A preview is never an execution permit.
            const current = requireReady({ ...input, dimension: first.dimension, referencePosition: first.selectedReference.position });
            const target = current.target;
            const selected = current.selectedReference;
            const reference = this.bot.blockAt(new Vec3(selected.position.x, selected.position.y, selected.position.z));
            checkActive();
            await this.bot.placeBlock(reference, new Vec3(selected.face.x, selected.face.y, selected.face.z));
            checkActive();
            const actual = placementBlockFact(this.bot.blockAt(new Vec3(target.x, target.y, target.z)), target);
            const dimension = String(this.bot.game?.dimension ?? this.bot.dimension ?? '').replace(/^minecraft:/, '');
            if (dimension !== current.dimension || actual?.name !== current.blockType) {
                throw { code: 'PLACEMENT_NOT_CONFIRMED', message: 'Placement returned without the requested block observed at the target in the same dimension.',
                    field: 'target', received: actual, allowed: { blockType: current.blockType, dimension: current.dimension }, details: { dimension } };
            }
            return { blockType: current.blockType, position: target, reference: selected.position, face: selected.face, block: actual, dimension, confirmation: 'block_observed', taskVerified: false };
        });
    }

    dig(input = {}, context = {}) { return this._mine('dig', input, context); }

    _primitive(capability, names, input, context) {
        return this._run(capability, input, context, ({ setCancel }) => {
            const method = firstFn(this.bot, names);
            if (!method) throw Object.assign(new Error(`bot facade has no ${names.join(' or ')}`), { code: 'CAPABILITY_UNAVAILABLE' });
            const cancel = firstFn(this.bot, ['stop', 'cancelTask', `cancel${capability[0].toUpperCase()}${capability.slice(1)}`]);
            setCancel(reason => cancel?.fn.call(this.bot, reason, context));
            return Promise.resolve(method.fn.call(this.bot, input, context));
        });
    }

    stop(input = {}, context = {}) {
        const reason = input.reason ?? 'stop_requested';
        this.swimExecutor.stopFloat(reason);
        for (const entry of [...this.active.values()]) entry.cancel(reason);
        this._pathfinder()?.stop?.();
        const method = firstFn(this.bot, ['stop', 'cancel', 'stopAll']);
        return Promise.resolve(method ? method.fn.call(this.bot, reason, context) : { stopped: false, reason });
    }

    cancel({ actionId = null, reason = 'cancelled' } = {}) {
        this.swimExecutor.stopFloat(reason);
        const entries = actionId ? [this.active.get(String(actionId))].filter(Boolean) : [...this.active.values()];
        if (!entries.length) return { ok: false, status: 'rejected', error: { code: 'ACTION_NOT_ACTIVE', message: 'no active facade operation' } };
        entries.forEach(entry => entry.cancel(reason));
        return { ok: true, status: 'cancelled', actionId: actionId ?? null, reason };
    }

    execute(action = {}, context = {}) {
        const capability = String(action.capability ?? action.kind ?? '').trim();
        const method = this[capability];
        if (typeof method !== 'function') return Promise.resolve({ ok: false, status: 'rejected', error: { code: 'UNKNOWN_CAPABILITY', message: capability } });
        return method.call(this, action.input ?? action.params ?? action, context);
    }

    dispose() {
        this.cancel({ reason: 'facade_disposed' });
        this.swimExecutor.dispose();
    }
}

export function createMineflayerCapabilityFacade(options) {
    return new MineflayerCapabilityFacade(options);
}

export const capabilityFacadeFactory = createMineflayerCapabilityFacade;

export function createMineflayerCapabilityDrivers({ bot, facade = null, ...options } = {}) {
    const resolvedFacade = facade ?? capabilityFacadeFactory({ bot, ...options });
    return {
        facade: resolvedFacade,
        drivers: {
            navigate: resolvedFacade.navigate.bind(resolvedFacade),
            swim: resolvedFacade.swim.bind(resolvedFacade),
            wait: resolvedFacade.wait.bind(resolvedFacade),
            observe: resolvedFacade.observe.bind(resolvedFacade),
            stop: resolvedFacade.stop.bind(resolvedFacade),
            collect: resolvedFacade.collect.bind(resolvedFacade),
            craft: resolvedFacade.craft.bind(resolvedFacade),
            place: resolvedFacade.place.bind(resolvedFacade),
            dig: resolvedFacade.dig.bind(resolvedFacade),
        },
    };
}

export const driverFactory = createMineflayerCapabilityDrivers;

export default MineflayerCapabilityFacade;
