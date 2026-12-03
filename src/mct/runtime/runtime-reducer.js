import { copy } from '../core/base.js';
import { validateEvent } from '../core/events.js';
import { RuntimeStateMachine } from './runtime-state.js';

export function createInitialRuntimeState({ generation = 0, revision = 0 } = {}) {
    return {
        status: 'idle',
        generation,
        revision,
        pauseRequested: false,
        pauseBarrierId: null,
        pendingIntentIds: [],
        intents: {},
        activeAction: null,
        rejectedIntents: [],
        staleResults: [],
        lastEvent: null,
        fault: null,
    };
}

function appendUnique(items, value) {
    return items.includes(value) ? items : [...items, value];
}

function removeValue(items, value) {
    return items.filter(item => item !== value);
}

/**
 * Pure event reducer. It only handles serializable state and event values.
 * Runtime orchestration (ports, promises, barriers) lives in AgentRuntime.
 */
export function reduceRuntime(inputState, inputEvent) {
    const state = copy(inputState ?? createInitialRuntimeState());
    const event = validateEvent(inputEvent);
    const payload = event.payload ?? {};
    state.lastEvent = copy(event);

    switch (event.type) {
    case 'runtime.started':
        state.status = 'running';
        state.generation = payload.generation ?? state.generation + 1;
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        state.pauseRequested = false;
        state.pauseBarrierId = null;
        state.fault = null;
        break;
    case 'runtime.pause_requested':
        state.pauseRequested = true;
        state.pauseBarrierId = payload.barrierId ?? state.pauseBarrierId;
        state.status = payload.hasActiveAction ? 'pause_requested' : 'paused';
        if (!payload.hasActiveAction) state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        break;
    case 'runtime.paused':
        state.status = 'paused';
        state.pauseRequested = true;
        state.pauseBarrierId = payload.barrierId ?? state.pauseBarrierId;
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        break;
    case 'runtime.resumed':
        state.status = 'running';
        state.pauseRequested = false;
        state.pauseBarrierId = null;
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        break;
    case 'runtime.stop_requested':
        state.status = 'stopping';
        state.generation = payload.generation ?? state.generation + 1;
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        state.pauseRequested = false;
        state.pauseBarrierId = null;
        break;
    case 'runtime.stopped':
        state.status = 'stopped';
        state.activeAction = null;
        state.pendingIntentIds = [];
        state.pauseRequested = false;
        state.pauseBarrierId = null;
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        break;
    case 'runtime.faulted':
        state.status = 'faulted';
        state.fault = copy(payload.error ?? payload);
        state.revision = Math.max(state.revision, payload.revision ?? state.revision + 1);
        break;
    case 'intent.admitted': {
        const intent = copy(payload.intent);
        if (intent?.id) {
            state.intents[intent.id] = { ...intent, status: 'pending' };
            state.pendingIntentIds = appendUnique(state.pendingIntentIds, intent.id);
        }
        break;
    }
    case 'intent.cancelled':
        if (payload.intentId) {
            state.pendingIntentIds = removeValue(state.pendingIntentIds, payload.intentId);
            if (state.intents[payload.intentId]) state.intents[payload.intentId].status = 'cancelled';
        }
        break;
    case 'intent.rejected':
        if (payload.intentId) state.rejectedIntents = [...state.rejectedIntents, copy(payload)];
        break;
    case 'action.started': {
        const action = copy(payload.action);
        state.activeAction = action;
        state.pendingIntentIds = removeValue(state.pendingIntentIds, action.intentId);
        if (state.intents[action.intentId]) state.intents[action.intentId].status = 'active';
        state.revision = Math.max(state.revision, action.revision ?? state.revision);
        break;
    }
    case 'action.completed':
    case 'action.failed': {
        const actionId = payload.actionId ?? payload.action?.id;
        if (state.activeAction?.actionId === actionId) {
            const intentId = state.activeAction.intentId;
            state.activeAction = null;
            if (state.intents[intentId]) {
                state.intents[intentId].status = event.type === 'action.completed' ? 'completed' : 'cancelled';
                state.intents[intentId].result = copy(payload.result);
                if (payload.error) state.intents[intentId].error = payload.error;
            }
        }
        break;
    }
    case 'action.result_discarded':
        state.staleResults = [...state.staleResults, copy(payload)];
        break;
    default:
        break;
    }
    return state;
}

export class RuntimeReducer {
    constructor(initialState = createInitialRuntimeState()) {
        this.state = copy(initialState);
        this.stateMachine = new RuntimeStateMachine(this.state.status);
    }

    reduce(event) {
        const validated = validateEvent(event);
        if (validated.type.startsWith('runtime.')) {
            const payload = validated.payload ?? {};
            const activeAction = validated.type === 'runtime.pause_requested'
                ? Boolean(payload.hasActiveAction ?? this.state.activeAction)
                : Boolean(this.state.activeAction);
            this.stateMachine.transition(validated.type, { activeAction });
        }
        const next = reduceRuntime(this.state, validated);
        this.stateMachine.state = next.status;
        this.state = next;
        return copy(this.state);
    }

    getState() {
        return copy(this.state);
    }
}

export default RuntimeReducer;
