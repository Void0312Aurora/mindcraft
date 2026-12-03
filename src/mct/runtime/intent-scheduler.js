import { copy } from '../core/base.js';

/** Deterministic in-memory priority scheduler for admitted intents. */
export class IntentScheduler {
    constructor({ admission = null } = {}) {
        this.admission = admission;
    }

    admit(state, intent) {
        if (typeof this.admission === 'function') return this.admission(copy(intent), copy(state));
        if (!state || state.status !== 'running') return { accepted: false, reason: `runtime_${state?.status ?? 'unknown'}` };
        if (state.pauseRequested) return { accepted: false, reason: 'pause_requested' };
        if (state.intents?.[intent.id]) return { accepted: false, reason: 'duplicate_intent' };
        return { accepted: true };
    }

    select(state) {
        if (!state || state.activeAction || state.status !== 'running' || state.pauseRequested) return null;
        return (state.pendingIntentIds ?? [])
            .map(id => state.intents?.[id])
            .filter(Boolean)
            .sort((left, right) => Number(right.priority ?? 0) - Number(left.priority ?? 0)
                || Number(left.createdAt ?? 0) - Number(right.createdAt ?? 0))[0] ?? null;
    }

    hasPending(state) {
        return Boolean(this.select({ ...state, activeAction: null }));
    }
}

export default IntentScheduler;
