import { createId } from '../core/ids.js';
import { copy } from '../core/base.js';
import { EventQueue } from './event-queue.js';
import { RuntimeReducer, createInitialRuntimeState } from './runtime-reducer.js';
import { IntentScheduler } from './intent-scheduler.js';

function defer() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

function normalizeIntent(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('intent must be an object.');
    const goal = String(input.goal ?? input.objective ?? '').trim();
    if (!goal) throw new TypeError('intent.goal must be a non-empty string.');
    const choice = input.choice ?? input.action ?? null;
    const choiceObject = choice && typeof choice === 'object' && !Array.isArray(choice) ? copy(choice) : null;
    const capability = String(input.capability ?? choiceObject?.capability ?? choiceObject?.action ?? choiceObject?.kind ?? choiceObject?.type ?? '').trim() || null;
    return {
        id: input.id ?? createId('intent'),
        goal,
        capability,
        action: choiceObject,
        choice: choiceObject,
        priority: Number.isFinite(input.priority) ? input.priority : 0,
        constraints: Array.isArray(input.constraints) ? copy(input.constraints) : [],
        metadata: input.metadata && typeof input.metadata === 'object' ? copy(input.metadata) : {},
        createdAt: input.createdAt ?? Date.now(),
    };
}

function isNonOkResult(result) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
    if (result.ok === false) return true;
    return typeof result.status === 'string' && result.status !== 'succeeded';
}

function resultError(result) {
    if (result?.error?.message) return result.error.message;
    if (result?.error) return String(result.error);
    return `action_${result?.status ?? 'failed'}`;
}

function normalizeAction(action, intent, token) {
    const capability = String(action.capability ?? intent.capability ?? action.kind ?? 'wait').trim() || 'wait';
    const input = action.input ?? action.params ?? intent.action?.input ?? intent.action?.params
        ?? (action.type && action.type !== 'intent.execute' && action.durationTicks !== undefined
            ? { durationMs: Math.max(0, Number(action.durationTicks) * 50) }
            : { goal: intent.goal });
    return {
        ...copy(action),
        id: action.id ?? createId('action'),
        actionId: action.actionId ?? action.id ?? createId('action'),
        intentId: intent.id,
        capability,
        kind: action.kind === 'intent.execute' ? capability : String(action.kind ?? capability),
        input: copy(input),
        generation: token.generation,
        revision: token.revision,
    };
}

/**
 * Pure-memory runtime shell. Ports are callbacks supplied by the caller;
 * this module itself has no world, transport, model, or game dependency.
 */
export class AgentRuntime {
    constructor({ actionPort = null, queue = null, reducer = null, scheduler = null, admission = null, clock = Date } = {}) {
        this.queue = queue ?? new EventQueue({ clock });
        this.reducer = reducer ?? new RuntimeReducer(createInitialRuntimeState());
        this.scheduler = scheduler ?? new IntentScheduler({ admission });
        this.actionPort = actionPort ?? { execute: async () => ({ ok: true }) };
        if (typeof this.actionPort.execute !== 'function') throw new TypeError('actionPort.execute must be a function.');
        this.clock = clock;
        this.listeners = new Set();
        this.barriers = new Map();
        this.pumpScheduled = false;
        this._actionPromise = null;
        this._execution = null;
    }

    get state() {
        return this.reducer.getState();
    }

    get activeAction() {
        return this.state.activeAction;
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    _emit(type, payload = {}) {
        const event = this.queue.push(type, payload, { source: 'mct.runtime' });
        const state = this.reducer.reduce(event);
        for (const listener of this.listeners) listener(event, state);
        return state;
    }

    start() {
        const state = this.state;
        if (state.status === 'running') return state;
        const generation = state.generation + 1;
        this._emit('runtime.started', { generation, revision: state.revision + 1 });
        this._schedulePump();
        return this.state;
    }

    admitIntent(input) {
        const intent = normalizeIntent(input);
        const state = this.state;
        const admission = this.scheduler.admit(state, intent);
        const accepted = admission.accepted;
        if (!accepted) {
            this._emit('intent.rejected', {
                intentId: intent.id,
                reason: admission.reason ?? 'rejected',
            });
            return { accepted: false, intentId: intent.id, reason: this.state.lastEvent.payload.reason };
        }
        this._emit('intent.admitted', { intent });
        this._schedulePump();
        return { accepted: true, intentId: intent.id };
    }

    submitIntent(input) {
        return this.admitIntent(input);
    }

    _schedulePump() {
        if (this.pumpScheduled) return;
        this.pumpScheduled = true;
        queueMicrotask(() => {
            this.pumpScheduled = false;
            this._pump();
        });
    }

    _nextIntent() {
        return this.scheduler.select(this.state);
    }

    _pump() {
        const state = this.state;
        if (state.status !== 'running' || state.pauseRequested || state.activeAction) return;
        const intent = this._nextIntent();
        if (!intent) return;
        const token = { generation: state.generation, revision: state.revision + 1 };
        const actionSpec = intent.action ?? intent.choice ?? {};
        const action = normalizeAction({
            ...copy(actionSpec),
            capability: intent.capability ?? actionSpec.capability ?? actionSpec.action ?? actionSpec.kind ?? 'wait',
            kind: actionSpec.kind ?? intent.capability ?? 'intent.execute',
            input: actionSpec.input ?? actionSpec.params ?? { goal: intent.goal },
        }, intent, token);
        this._emit('action.started', { action });
        const actionAtStart = this.state.activeAction;
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const context = Object.freeze({
            generation: token.generation,
            revision: token.revision,
            signal: controller?.signal ?? null,
            getState: () => this.state,
        });
        const execution = { action: actionAtStart, token, controller, settled: false, cancelled: false };
        this._execution = execution;
        this._actionPromise = Promise.resolve()
            .then(() => this.actionPort.execute(copy(action), context))
            .then(result => this._settleAction(actionAtStart, token, result, null))
            .catch(error => this._settleAction(actionAtStart, token, null, error));
    }

    _interruptActiveAction(reason) {
        const execution = this._execution;
        if (!execution || execution.settled) return false;
        execution.cancelled = true;
        execution.controller?.abort(reason);
        if (typeof this.actionPort.cancel === 'function') {
            Promise.resolve(this.actionPort.cancel({
                actionId: execution.action.actionId,
                intentId: execution.action.intentId,
                generation: execution.token.generation,
                revision: execution.token.revision,
                reason,
                signal: execution.controller?.signal ?? null,
            })).catch(() => {});
        }
        this._settleAction(execution.action, execution.token, null, new Error(reason), { interrupted: true });
        return true;
    }

    _settleAction(action, token, result, error, { interrupted = false } = {}) {
        const execution = this._execution;
        const state = this.state;
        const current = state.activeAction;
        const fresh = Boolean(current)
            && current.actionId === action.actionId
            && token.generation === state.generation
            && token.revision === current.revision;
        const interruptedCurrent = Boolean(current)
            && current.actionId === action.actionId
            && token.generation === state.generation;
        if (fresh && !interrupted) {
            if (error) {
                const detail = { code: error.code ?? 'ACTION_FAILED', message: error.message ?? String(error), ...(error.result ? { result: copy(error.result) } : {}) };
                this._emit('action.failed', { actionId: action.actionId, intentId: action.intentId, error: detail.message, result: { ok: false, status: 'failed', error: detail } });
            } else if (isNonOkResult(result)) {
                this._emit('action.failed', {
                    actionId: action.actionId,
                    intentId: action.intentId,
                    error: resultError(result),
                    result: copy(result),
                    resultStatus: result.status ?? 'failed',
                    stale: result.status === 'stale' || result.stale === true,
                });
            } else {
                this._emit('action.completed', {
                    actionId: action.actionId,
                    intentId: action.intentId,
                    result: copy(result),
                });
            }
        } else if (interrupted && interruptedCurrent) {
            this._emit('action.failed', {
                actionId: action.actionId,
                intentId: action.intentId,
                error: error?.message ?? 'action_interrupted',
                interrupted: true,
            });
        } else {
            this._emit('action.result_discarded', {
                actionId: action.actionId,
                intentId: action.intentId,
                token,
                currentGeneration: state.generation,
                currentRevision: state.revision,
                reason: 'stale_generation_or_revision',
                result: copy(result),
                error: error?.message ?? null,
            });
            // A stale action that is still the active slot must release it so
            // pause barriers cannot remain open forever.
            if (current?.actionId === action.actionId) {
                this._emit('action.failed', { actionId: action.actionId, intentId: action.intentId, error: 'stale_result_discarded', stale: true });
            }
        }
        if (execution?.action?.actionId === action.actionId) {
            execution.settled = true;
            this._execution = null;
        }
        if (this.state.pauseRequested && !this.state.activeAction) this._completePauseBarrier();
        this._actionPromise = null;
        this._schedulePump();
        return this.state;
    }

    cancelIntent(intentId, reason = 'intent_cancelled') {
        const state = this.state;
        const intent = state.intents[intentId];
        if (!intent || ['completed', 'cancelled'].includes(intent.status)) return false;
        if (state.activeAction?.intentId === intentId) this._interruptActiveAction(reason);
        this._emit('intent.cancelled', { intentId, reason });
        return true;
    }

    cancelActiveAction(reason = 'action_cancelled') {
        return this._interruptActiveAction(reason);
    }

    pause() {
        const state = this.state;
        if (state.status === 'paused') return Promise.resolve(state);
        if (state.status !== 'running' && state.status !== 'pause_requested') return Promise.reject(new Error(`Cannot pause while ${state.status}.`));
        if (state.pauseBarrierId && this.barriers.has(state.pauseBarrierId)) return this.barriers.get(state.pauseBarrierId).promise;
        const barrierId = createId('pause');
        const deferred = defer();
        this.barriers.set(barrierId, deferred);
        this._emit('runtime.pause_requested', {
            barrierId,
            hasActiveAction: Boolean(state.activeAction),
            revision: state.revision + 1,
        });
        if (this.state.activeAction) this._interruptActiveAction('pause_requested');
        if (!this.state.activeAction) this._completePauseBarrier();
        return deferred.promise;
    }

    pauseBarrier() {
        return this.pause();
    }

    _completePauseBarrier() {
        const barrierId = this.state.pauseBarrierId;
        if (this.state.status !== 'paused') {
            this._emit('runtime.paused', { barrierId, revision: this.state.revision + 1 });
        }
        const barrier = barrierId ? this.barriers.get(barrierId) : null;
        if (barrier) {
            this.barriers.delete(barrierId);
            barrier.resolve(this.state);
        }
    }

    resume() {
        this.reducer.stateMachine.assertCan('runtime.resumed');
        this._emit('runtime.resumed', { revision: this.state.revision + 1 });
        this._schedulePump();
        return this.state;
    }

    stop() {
        const state = this.state;
        if (state.status === 'stopped') return state;
        if (state.activeAction) this._interruptActiveAction('runtime_stopped');
        this._emit('runtime.stop_requested', { generation: this.state.generation + 1, revision: this.state.revision + 1 });
        this._emit('runtime.stopped', { generation: this.state.generation, revision: this.state.revision + 1 });
        for (const deferred of this.barriers.values()) deferred.resolve(this.state);
        this.barriers.clear();
        return this.state;
    }
}

export default AgentRuntime;
