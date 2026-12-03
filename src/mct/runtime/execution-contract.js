import { copy } from '../core/base.js';

export class CancellationError extends Error {
    constructor(reason = 'cancelled') {
        super(String(reason));
        this.name = 'CancellationError';
        this.code = 'CANCELLED';
        this.reason = reason;
    }
}

function fallbackController() {
    const listeners = new Set();
    const signal = {
        aborted: false,
        reason: undefined,
        addEventListener(type, listener) {
            if (type === 'abort' && typeof listener === 'function') listeners.add(listener);
        },
        removeEventListener(type, listener) {
            if (type === 'abort') listeners.delete(listener);
        },
    };
    return {
        signal,
        abort(reason = 'cancelled') {
            if (signal.aborted) return;
            signal.aborted = true;
            signal.reason = reason;
            for (const listener of listeners) listener.call(signal, { type: 'abort', target: signal });
            listeners.clear();
        },
    };
}

function controllerOf(controller = null) {
    if (controller?.signal && typeof controller.abort === 'function') return controller;
    return typeof AbortController === 'function' ? new AbortController() : fallbackController();
}

/** Shared cancellation primitive for every execution port and capability driver. */
export class CancellationToken {
    constructor({ controller = null, reason = null } = {}) {
        this.controller = controllerOf(controller);
        this.listeners = new Set();
        this.reason = null;
        if (this.controller.signal.aborted) this.reason = this.controller.signal.reason ?? reason ?? 'cancelled';
        else if (reason !== null && reason !== undefined) this.cancel(reason);
    }

    get signal() {
        return this.controller.signal;
    }

    get cancelled() {
        return Boolean(this.signal.aborted);
    }

    onCancel(listener) {
        if (typeof listener !== 'function') throw new TypeError('cancel listener must be a function.');
        if (this.cancelled) {
            listener(this.reason ?? this.signal.reason ?? 'cancelled');
            return () => {};
        }
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    cancel(reason = 'cancelled') {
        if (this.cancelled) return false;
        this.reason = reason;
        this.controller.abort(reason);
        for (const listener of this.listeners) listener(reason);
        this.listeners.clear();
        return true;
    }

    throwIfCancelled() {
        if (this.cancelled) throw new CancellationError(this.reason ?? this.signal.reason ?? 'cancelled');
    }

    toJSON() {
        return { cancelled: this.cancelled, reason: copy(this.reason) };
    }
}

/** Immutable execution metadata passed from runtime to an injected capability. */
export class CapabilityContext {
    constructor({
        generation = 0,
        revision = 0,
        action = null,
        cancellationToken = null,
        signal = null,
        getState = null,
        isCurrent = null,
        heartbeat = null,
        metadata = {},
        now = () => Date.now(),
    } = {}) {
        const generationValue = Number(generation);
        const revisionValue = Number(revision);
        if (!Number.isSafeInteger(generationValue) || !Number.isSafeInteger(revisionValue)) throw new TypeError('generation and revision must be safe integers.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.generation = generationValue;
        this.revision = revisionValue;
        this.action = action === null ? null : copy(action);
        this.cancellationToken = cancellationToken instanceof CancellationToken ? cancellationToken : new CancellationToken();
        this.getState = typeof getState === 'function' ? getState : null;
        this.isCurrentCallback = typeof isCurrent === 'function' ? isCurrent : null;
        this.heartbeatCallback = typeof heartbeat === 'function' ? heartbeat : null;
        this.metadata = copy(metadata ?? {});
        this.now = now;
        if (signal?.addEventListener && signal !== this.signal) {
            if (signal.aborted) this.cancellationToken.cancel(signal.reason ?? 'cancelled');
            else signal.addEventListener('abort', () => this.cancellationToken.cancel(signal.reason ?? 'cancelled'), { once: true });
        }
        Object.freeze(this.metadata);
    }

    get signal() {
        return this.cancellationToken.signal;
    }

    get token() {
        return Object.freeze({ generation: this.generation, revision: this.revision });
    }

    get cancelled() {
        return this.cancellationToken.cancelled;
    }

    cancel(reason = 'cancelled') {
        return this.cancellationToken.cancel(reason);
    }

    isCurrent(probe = this.token) {
        if (this.isCurrentCallback) return Boolean(this.isCurrentCallback(probe));
        const state = this.getState?.();
        if (!state) return true;
        return state.generation === probe.generation && state.revision === probe.revision;
    }

    heartbeat(payload = {}) {
        if (!this.heartbeatCallback) return null;
        return this.heartbeatCallback({
            ...copy(payload),
            action: this.action,
            generation: this.generation,
            revision: this.revision,
            at: this.now(),
        });
    }

    toExecutionContext() {
        return {
            action: copy(this.action),
            generation: this.generation,
            revision: this.revision,
            signal: this.signal,
            cancellationToken: this.cancellationToken,
            getState: this.getState ?? undefined,
            isCurrent: probe => this.isCurrent(probe),
            heartbeat: payload => this.heartbeat(payload),
            metadata: copy(this.metadata),
        };
    }

    fork(overrides = {}) {
        return new CapabilityContext({
            generation: overrides.generation ?? this.generation,
            revision: overrides.revision ?? this.revision,
            action: overrides.action ?? this.action,
            cancellationToken: overrides.cancellationToken ?? this.cancellationToken,
            getState: overrides.getState ?? this.getState,
            isCurrent: overrides.isCurrent ?? this.isCurrentCallback,
            heartbeat: overrides.heartbeat ?? this.heartbeatCallback,
            metadata: overrides.metadata ?? this.metadata,
            now: overrides.now ?? this.now,
        });
    }
}

/** Minimal callable contract implemented by runtime action ports. */
export class ExecutionPort {
    constructor({ execute, cancel = null, capabilities = [] } = {}) {
        if (typeof execute !== 'function') throw new TypeError('ExecutionPort requires execute(action, context).');
        this.executeHandler = execute;
        this.cancelHandler = typeof cancel === 'function' ? cancel : null;
        this.capabilityList = [...new Set((Array.isArray(capabilities) ? capabilities : []).map(String))];
    }

    execute(action, context = {}) {
        return this.executeHandler(action, context);
    }

    cancel(request = {}) {
        if (!this.cancelHandler) return { ok: false, status: 'rejected', error: { code: 'CANCEL_UNSUPPORTED', message: 'execution port has no cancel handler' } };
        return this.cancelHandler(request);
    }

    capabilities() {
        return [...this.capabilityList];
    }
}

export function assertExecutionPort(value, field = 'executionPort') {
    if (!value || typeof value.execute !== 'function') throw new TypeError(`${field} must implement execute(action, context).`);
    return value;
}

export function isExecutionPort(value) {
    return Boolean(value && typeof value.execute === 'function');
}

export default ExecutionPort;
