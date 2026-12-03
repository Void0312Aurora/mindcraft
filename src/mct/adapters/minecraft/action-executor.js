import { copy } from '../../core/base.js';
import { createEvent } from '../../core/events.js';
import { createId } from '../../core/ids.js';

export const MINECRAFT_CAPABILITIES = Object.freeze([
    'navigate',
    'swim',
    'collect',
    'dig',
    'craft',
    'smelt',
    'place',
    'share',
    'fight',
    'sleep',
    'observe',
    'wait',
    'stop',
]);

export const ACTION_RESULT_STATUSES = Object.freeze([
    'succeeded',
    'failed',
    'cancelled',
    'timed_out',
    'stale',
    'rejected',
]);

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nowValue(now) {
    const value = now();
    return typeof value === 'number' ? value : Date.now();
}

function errorValue(error, code = 'ACTION_FAILED') {
    if (isRecord(error) && typeof error.code === 'string' && typeof error.message === 'string') return { ...copy(error), message: error.message };
    return {
        code,
        message: error instanceof Error ? error.message : String(error ?? code),
    };
}

function tokenFor(action, context, fallback) {
    return {
        generation: action.generation ?? context.generation ?? fallback.generation,
        revision: action.revision ?? context.revision ?? fallback.revision,
    };
}

function actionCapability(action) {
    return String(action.capability ?? action.kind ?? action.type ?? '').trim();
}

/**
 * Capability adapter for the Minecraft-facing layer. Every driver is injected;
 * this module has no world, socket, bot, model, or legacy implementation import.
 */
export class ActionExecutor {
    constructor({
        drivers = {},
        capabilities = {},
        defaultTimeoutMs = 30_000,
        heartbeatMs = 0,
        now = () => Date.now(),
        onEvent = null,
        epoch = null,
    } = {}) {
        if (!isRecord(drivers)) throw new TypeError('drivers must be an object.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.drivers = drivers;
        this.defaultTimeoutMs = this._duration(defaultTimeoutMs, 'defaultTimeoutMs');
        this.heartbeatMs = this._duration(heartbeatMs, 'heartbeatMs');
        this.now = now;
        this.registry = new Map();
        this.listeners = new Set();
        this.events = [];
        this.active = null;
        this.epoch = epoch ? this._epoch(epoch) : null;
        this.explicitEpoch = Boolean(epoch);
        for (const capability of MINECRAFT_CAPABILITIES) this.registry.set(capability, { driver: capability });
        for (const [name, descriptor] of Object.entries(capabilities)) this.register(name, descriptor);
        if (onEvent) this.subscribe(onEvent);
    }

    _duration(value, field) {
        if (value === null || value === undefined) return 0;
        const result = Number(value);
        if (!Number.isFinite(result) || result < 0) throw new TypeError(`${field} must be a non-negative finite number.`);
        return result;
    }

    _epoch(value) {
        if (!isRecord(value)) throw new TypeError('epoch must be an object.');
        const generation = Number(value.generation ?? 0);
        const revision = Number(value.revision ?? 0);
        if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(revision)) throw new TypeError('epoch generation/revision must be safe integers.');
        return { generation, revision };
    }

    get capabilities() {
        return [...this.registry.keys()];
    }

    get activeAction() {
        return this.active ? copy(this.active.action) : null;
    }

    get eventLog() {
        return this.events.map(copy);
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    register(capability, descriptor = {}) {
        const name = String(capability ?? '').trim();
        if (!name) throw new TypeError('capability must be a non-empty string.');
        const value = typeof descriptor === 'function' ? { execute: descriptor } : descriptor;
        if (!isRecord(value)) throw new TypeError(`descriptor for ${name} must be an object or function.`);
        this.registry.set(name, { ...value });
        return this;
    }

    unregister(capability) {
        this.registry.delete(String(capability));
        return this;
    }

    updateEpoch(epoch) {
        this.epoch = this._epoch(epoch);
        this.explicitEpoch = true;
        return { ...this.epoch };
    }

    setEpoch(epoch) {
        return this.updateEpoch(epoch);
    }

    _emit(type, payload) {
        const event = createEvent(type, payload, {
            id: createId('action-event'),
            at: nowValue(this.now),
            source: 'mct.action-executor',
        });
        this.events.push(event);
        for (const listener of this.listeners) listener(copy(event));
        return event;
    }

    _resolveHandler(capability, descriptor) {
        if (typeof descriptor.execute === 'function') return descriptor.execute;
        const driverName = descriptor.driver ?? capability;
        const driver = this.drivers[driverName];
        if (typeof driver === 'function') return driver;
        if (driver && typeof driver.execute === 'function') return driver.execute.bind(driver);
        return null;
    }

    _resolveCancel(capability, descriptor) {
        if (typeof descriptor.cancel === 'function') return descriptor.cancel;
        const driverName = descriptor.driver ?? capability;
        const driver = this.drivers[driverName];
        if (driver && typeof driver.cancel === 'function') return driver.cancel.bind(driver);
        const named = this.drivers[`${driverName}.cancel`];
        return typeof named === 'function' ? named : null;
    }

    _context(entry) {
        return Object.freeze({
            action: copy(entry.action),
            generation: entry.token.generation,
            revision: entry.token.revision,
            signal: entry.controller.signal,
            heartbeat: () => this.heartbeat(entry.action.actionId),
            getEpoch: () => (this.epoch ? { ...this.epoch } : null),
        });
    }

    _isStale(entry) {
        if (typeof entry.context?.isCurrent === 'function' && !entry.context.isCurrent(entry.token)) return true;
        const current = typeof entry.context?.getState === 'function' ? entry.context.getState() : null;
        if (current && (current.generation !== undefined || current.revision !== undefined)) {
            if (current.generation !== entry.token.generation || current.revision !== entry.token.revision) return true;
        }
        return Boolean(this.epoch)
            && (this.epoch.generation !== entry.token.generation || this.epoch.revision !== entry.token.revision);
    }

    _immediateResult(action, status, error = null, result = undefined, token = null) {
        const at = nowValue(this.now);
        const normalizedStatus = ACTION_RESULT_STATUSES.includes(status) ? status : 'failed';
        const value = {
            ok: normalizedStatus === 'succeeded',
            status: normalizedStatus,
            actionId: action?.actionId ?? action?.id ?? null,
            capability: actionCapability(action ?? {}),
            generation: token?.generation ?? action?.generation ?? null,
            revision: token?.revision ?? action?.revision ?? null,
            result: copy(result),
            error: error ? errorValue(error) : null,
            startedAt: at,
            endedAt: at,
            durationMs: 0,
            stale: normalizedStatus === 'stale',
        };
        this._emit('action.result', value);
        return value;
    }

    async _runPrecondition(entry, descriptor) {
        if (typeof descriptor.precondition !== 'function') return { ok: true };
        try {
            const value = await descriptor.precondition(copy(entry.action.input ?? {}), this._context(entry));
            if (value === false || (isRecord(value) && (value.ok === false || value.accepted === false))) {
                return { ok: false, error: errorValue(isRecord(value) ? value.error ?? value.reason : 'precondition_failed', 'PRECONDITION_FAILED') };
            }
            return { ok: true };
        } catch (error) {
            return { ok: false, error: errorValue(error, 'PRECONDITION_ERROR') };
        }
    }

    _clearTimers(entry) {
        if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
        if (entry.heartbeatHandle) clearInterval(entry.heartbeatHandle);
        entry.timeoutHandle = null;
        entry.heartbeatHandle = null;
    }

    _callCancel(entry, reason) {
        const cancel = this._resolveCancel(entry.capability, entry.descriptor);
        if (!cancel) return;
        Promise.resolve(cancel(copy(entry.action.input ?? {}), {
            ...this._context(entry),
            actionId: entry.action.actionId,
            reason,
        })).catch(() => {});
    }

    _finish(entry, status, { result = undefined, error = null, stale = false } = {}) {
        if (entry.settled) return entry.result;
        entry.settled = true;
        this._clearTimers(entry);
        let finalStatus = status;
        let finalError = error;
        let finalStale = stale;
        if (!['cancelled', 'timed_out', 'rejected'].includes(status) && this._isStale(entry)) {
            finalStatus = 'stale';
            finalStale = true;
            finalError = { code: 'STALE_RESULT', message: 'generation_or_revision_is_stale' };
        }
        const endedAt = nowValue(this.now);
        const startedAt = entry.startedAt;
        entry.result = {
            ok: finalStatus === 'succeeded',
            status: finalStatus,
            actionId: entry.action.actionId,
            intentId: entry.action.intentId ?? entry.action.input?.intentId ?? entry.context?.intentId ?? null,
            taskId: entry.action.taskId ?? entry.action.input?.taskId ?? entry.context?.taskId ?? null,
            capability: entry.capability,
            generation: entry.token.generation,
            revision: entry.token.revision,
            result: copy(result),
            error: finalError ? errorValue(finalError) : null,
            startedAt,
            endedAt,
            durationMs: Math.max(0, endedAt - startedAt),
            stale: finalStale || finalStatus === 'stale',
        };
        if (this.active === entry) this.active = null;
        this._emit('action.result', entry.result);
        entry.resolve(entry.result);
        return entry.result;
    }

    async _start(entry, handler) {
        const check = await this._runPrecondition(entry, entry.descriptor);
        if (entry.settled) return;
        if (!check.ok) {
            this._finish(entry, 'rejected', { error: check.error });
            return;
        }
        entry.startedAt = nowValue(this.now);
        this._emit('action.started', {
            actionId: entry.action.actionId,
            intentId: entry.action.intentId ?? entry.action.input?.intentId ?? entry.context?.intentId ?? null,
            taskId: entry.action.taskId ?? entry.action.input?.taskId ?? entry.context?.taskId ?? null,
            capability: entry.capability,
            generation: entry.token.generation,
            revision: entry.token.revision,
        });
        const timeoutMs = this._duration(entry.action.timeoutMs ?? entry.action.input?.timeoutMs ?? entry.descriptor.timeoutMs ?? this.defaultTimeoutMs, 'timeoutMs');
        const heartbeatMs = this._duration(entry.action.heartbeatMs ?? entry.descriptor.heartbeatMs ?? this.heartbeatMs, 'heartbeatMs');
        if (timeoutMs > 0) {
            entry.timeoutHandle = setTimeout(() => {
                if (entry.settled) return;
                entry.controller.abort('timeout');
                this._callCancel(entry, 'timeout');
                this._finish(entry, 'timed_out', { error: { code: 'ACTION_TIMEOUT', message: `action exceeded ${timeoutMs}ms` } });
            }, timeoutMs);
        }
        if (heartbeatMs > 0) {
            entry.heartbeatHandle = setInterval(() => this.heartbeat(entry.action.actionId), heartbeatMs);
            entry.heartbeatHandle?.unref?.();
        }
        try {
            const input = copy(entry.action.input ?? {});
            if (input.timeoutMs === undefined && entry.action.timeoutMs !== undefined) input.timeoutMs = entry.action.timeoutMs;
            if (input.heartbeatMs === undefined && entry.action.heartbeatMs !== undefined) input.heartbeatMs = entry.action.heartbeatMs;
            const value = await handler(input, this._context(entry));
            this._finish(entry, 'succeeded', { result: value });
        } catch (error) {
            this._finish(entry, 'failed', { error });
        }
    }

    execute(actionInput = {}, context = {}) {
        if (!isRecord(actionInput)) return Promise.resolve(this._immediateResult({}, 'rejected', { code: 'INVALID_ACTION', message: 'action must be an object' }));
        const capability = actionCapability(actionInput);
        const action = {
            ...copy(actionInput),
            actionId: actionInput.actionId ?? actionInput.id ?? createId('action'),
            capability,
            input: copy(actionInput.input ?? actionInput.params ?? {}),
        };
        const descriptor = this.registry.get(capability);
        if (!descriptor) return Promise.resolve(this._immediateResult(action, 'rejected', { code: 'UNKNOWN_CAPABILITY', message: `unknown capability: ${capability}` }));
        if (this.active) return Promise.resolve(this._immediateResult(action, 'rejected', { code: 'ACTION_ACTIVE', message: 'one active action is allowed' }));
        const handler = this._resolveHandler(capability, descriptor);
        if (!handler) return Promise.resolve(this._immediateResult(action, 'rejected', { code: 'DRIVER_UNAVAILABLE', message: `driver unavailable for ${capability}` }));
        const fallbackEpoch = this.epoch ?? { generation: 0, revision: 0 };
        const token = tokenFor(action, context, fallbackEpoch);
        if (!this.epoch && !this.explicitEpoch) this.epoch = { ...token };
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        const entry = {
            action,
            capability,
            descriptor,
            context,
            token,
            controller: new AbortController(),
            resolve,
            result: null,
            startedAt: nowValue(this.now),
            timeoutHandle: null,
            heartbeatHandle: null,
            settled: false,
        };
        this.active = entry;
        this._start(entry, handler).catch(error => this._finish(entry, 'failed', { error }));
        return promise;
    }

    heartbeat(actionId = null) {
        const entry = this.active;
        if (!entry || (actionId && entry.action.actionId !== actionId)) return null;
        return this._emit('action.heartbeat', {
            actionId: entry.action.actionId,
            capability: entry.capability,
            generation: entry.token.generation,
            revision: entry.token.revision,
            at: nowValue(this.now),
        });
    }

    cancel({ actionId = null, reason = 'cancelled' } = {}) {
        const entry = this.active;
        if (!entry || (actionId && entry.action.actionId !== actionId)) {
            return this._immediateResult({ actionId }, 'rejected', { code: 'ACTION_NOT_ACTIVE', message: 'action is not active' });
        }
        entry.controller.abort(reason);
        this._callCancel(entry, reason);
        return this._finish(entry, 'cancelled', { error: { code: 'ACTION_CANCELLED', message: String(reason) } });
    }

    dispose() {
        if (this.active) this.cancel({ actionId: this.active.action.actionId, reason: 'executor_disposed' });
        this.listeners.clear();
    }
}

export default ActionExecutor;
