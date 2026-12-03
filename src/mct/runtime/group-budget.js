import { createId } from '../core/ids.js';
import { normalizeUsage } from '../adapters/model/model-gateway.js';
const issue = (code, message) => Object.assign(new Error(message), { code });
const integer = (value, name, fallback, min = 0) => { const result = value ?? fallback; if (!Number.isSafeInteger(result) || result < min) throw new TypeError(`${name} must be an integer >= ${min}.`); return result; };

/** One aggregate budget. Provider reservations are serialized across agents,
 * while actual accounting is request-ID idempotent with controller.charge(). */
export class GroupBudget {
    constructor({ maxTotalTokens = 500000, maxDecisions = 64, maxActions = 256, maxDurationMs = 600000, maxOutputTokens = 2048, now = () => Date.now() } = {}) {
        Object.assign(this, { maxTotalTokens: integer(maxTotalTokens, 'maxTotalTokens', 500000, 1), maxDecisions: integer(maxDecisions, 'maxDecisions', 64, 1), maxActions: integer(maxActions, 'maxActions', 256), maxDurationMs: integer(maxDurationMs, 'maxDurationMs', 600000, 1), maxOutputTokens: integer(maxOutputTokens, 'maxOutputTokens', 2048, 1), now });
        this._busy = false;
        this.totalTokens = 0; this.decisions = 0; this.actions = 0; this.charges = new Map(); this.reservations = new Map(); this.waiters = []; this.elapsedMs = 0; this.activeAt = null; this.reason = null; this.accountingIncomplete = false;
    }
    resume() { if (this.activeAt === null) this.activeAt = this.now(); }
    pause() { if (this.activeAt !== null) { this.elapsedMs += this.now() - this.activeAt; this.activeAt = null; } }
    get durationMs() { return this.elapsedMs + (this.activeAt === null ? 0 : this.now() - this.activeAt); }
    get exhausted() { return this.accountingIncomplete || this.reason !== null || this.totalTokens >= this.maxTotalTokens || this.durationMs >= this.maxDurationMs; }
    _assert(signal) { if (signal?.aborted) throw issue('CANCELLED', String(signal.reason ?? 'cancelled')); if (this.exhausted) throw issue('GROUP_BUDGET_EXHAUSTED', this.reason ?? 'aggregate budget exhausted'); }
    async reserve({ agentId, goalId, inputTokens = 0, signal } = {}) {
        this._assert(signal);
        if (this._busy) await new Promise((resolve, reject) => {
            const waiter = { resolve, reject, signal, abort: null };
            waiter.abort = () => { this.waiters = this.waiters.filter(item => item !== waiter); reject(issue('CANCELLED', String(signal.reason ?? 'cancelled'))); };
            signal?.addEventListener('abort', waiter.abort, { once: true }); this.waiters.push(waiter);
        });
        this._busy = true;
        // Wakeups are sequential; a waiter is released only after a reservation settles.
        try {
            this._assert(signal);
            if (this.decisions >= this.maxDecisions) { this.reason = 'decision_budget_exhausted'; throw issue('GROUP_BUDGET_EXHAUSTED', this.reason); }
            inputTokens = integer(inputTokens, 'inputTokens', 0);
            const maxTokens = Math.min(this.maxOutputTokens, this.maxTotalTokens - this.totalTokens - inputTokens);
            if (maxTokens < 1) { this.reason = 'token_reservation_exhausted'; throw issue('GROUP_BUDGET_EXHAUSTED', this.reason); }
            const reservation = Object.freeze({ requestId: createId('group-model'), agentId, goalId, inputTokens, maxTokens, reservedTokens: inputTokens + maxTokens });
            this.decisions++; this.reservations.set(reservation.requestId, reservation); return reservation;
        } catch (error) { this._wake(); throw error; }
    }
    _wake() {
        if (this.reservations.size) return;
        const waiter = this.waiters.shift();
        if (waiter) { waiter.signal?.removeEventListener('abort', waiter.abort); waiter.resolve(); }
        else this._busy = false;
    }
    charge(tokens, { agentId, goalId, requestId = null, chargeId = requestId } = {}) {
        if (!Number.isFinite(tokens) || tokens < 0) { this.accountingIncomplete = true; this.reason = 'provider_token_usage_missing'; return this.snapshot(); }
        if (chargeId && this.charges.has(chargeId)) {
            if (this.charges.get(chargeId).tokens !== tokens) { this.accountingIncomplete = true; this.reason = 'provider_usage_conflict'; }
            return this.snapshot();
        }
        this.totalTokens += tokens;
        if (chargeId) this.charges.set(chargeId, { tokens, agentId, goalId });
        if (this.totalTokens > this.maxTotalTokens) this.reason = 'provider_token_budget_exceeded';
        return this.snapshot();
    }
    complete(reservation, usage) {
        if (!this.reservations.has(reservation.requestId)) return this.snapshot();
        const normalized = normalizeUsage(usage);
        if (!Number.isFinite(normalized.totalTokens) || normalized.totalTokens < 0) { this.accountingIncomplete = true; this.reason = 'provider_token_usage_missing'; }
        else {
            this.charge(normalized.totalTokens, { ...reservation, chargeId: reservation.requestId });
            if (normalized.totalTokens > reservation.reservedTokens) this.reason = 'provider_reservation_exceeded';
        }
        this.reservations.delete(reservation.requestId); this._wake(); return this.snapshot();
    }
    consumeAction({ agentId, goalId } = {}) {
        this._assert();
        if (this.actions >= this.maxActions) { this.reason = 'action_budget_exhausted'; throw issue('GROUP_BUDGET_EXHAUSTED', this.reason); }
        this.actions++; return { agentId, goalId, action: this.actions };
    }
    snapshot() { return { maxTotalTokens: this.maxTotalTokens, maxDecisions: this.maxDecisions, maxActions: this.maxActions, maxDurationMs: this.maxDurationMs, maxOutputTokens: this.maxOutputTokens, totalTokens: this.totalTokens, decisions: this.decisions, actions: this.actions, durationMs: this.durationMs, exhausted: this.exhausted, reason: this.reason, accountingIncomplete: this.accountingIncomplete, pendingReservations: this.reservations.size }; }
}
export default GroupBudget;
