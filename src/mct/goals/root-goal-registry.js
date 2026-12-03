import { EvidenceStore } from '../verification/evidence-store.js';
import { referenceValues } from '../verification/reference.js';
import { normalizeGoalContract } from './contract.js';
import { criterionRequirements, evaluateCriteria } from './predicates.js';
import { aborted, copy, exactKeys, finite, freeze, issue, record, text } from './common.js';

/** Owned by the run's sole coordination authority. open is host composition API;
 * model/wire callers receive only query/verify routes, not this object. */
export class RootGoalRegistry {
    #goals = new Map();
    #sequence = 0;
    constructor({ runId, now = () => Date.now(), evidenceStore, readWorld, serialize, captureGuard, assertGuard, publish = () => {} } = {}) {
        this.runId = text(runId, 'registry.runId');
        for (const [name, fn] of Object.entries({ now, readWorld, serialize, captureGuard, assertGuard, publish })) if (typeof fn !== 'function') throw issue('INVALID_GOAL_REGISTRY', `${name} must be a host function.`);
        if (!evidenceStore || typeof evidenceStore.appendObservedMany !== 'function') throw issue('INVALID_GOAL_REGISTRY', 'A shared authority-owned EvidenceStore is required.');
        Object.assign(this, { now, evidenceStore, readWorld, serialize, captureGuard, assertGuard, publish });
    }
    #time() { return finite(this.now(), 'registry.now', { min: 0 }); }
    #entry(id) {
        const entry = this.#goals.get(text(id, 'goalId'));
        if (!entry) throw issue('GOAL_NOT_FOUND', 'The root goal is not open.');
        return entry;
    }
    #view(entry) { return freeze(copy({ contract: entry.contract, createdAt: entry.createdAt, verificationCount: entry.verificationCount, lastVerification: entry.lastVerification })); }
    open(contract) {
        const normalized = normalizeGoalContract(contract);
        if (this.#goals.has(normalized.id)) throw issue('GOAL_ALREADY_OPEN', 'A root goal is immutable and its ID is already open.');
        const entry = { contract: normalized, createdAt: this.#time(), verificationCount: 0, lastVerification: null, committedAttempt: 0 };
        this.#goals.set(normalized.id, entry);
        const view = this.#view(entry);
        this.publish('goal.opened', { goalId: normalized.id, goalRef: { runId: this.runId, goalId: normalized.id }, goal: view });
        return view;
    }
    get(id) { const entry = this.#goals.get(String(id)); return entry ? this.#view(entry) : null; }
    list() { return freeze([...this.#goals.values()].map(entry => this.#view(entry))); }
    snapshot() { return freeze({ runId: this.runId, goals: this.list() }); }

    #prepare(source, agentId, goalRef) {
        if (!record(source) || !Array.isArray(source.evidence) || source.evidence.length > 256) throw issue('INVALID_WORLD_EVIDENCE', 'A host reader must return a bounded evidence array.');
        const sourceComplete = source.complete === true;
        return source.evidence.map(input => {
            if (!record(input)) throw issue('INVALID_WORLD_EVIDENCE', 'World evidence must contain object records.');
            const runs = referenceValues(input, 'runId');
            if (runs.some(value => value !== this.runId)) throw issue('WORLD_EVIDENCE_RUN_MISMATCH', 'World reader returned another run.');
            const payloads = [input.payload, input.data, input.value].filter(record);
            const subjects = [input.agentId, input.agent_id, input.worldSubjectId, input.world_subject_id, input.metadata?.agentId, input.metadata?.worldSubjectId,
                ...payloads.flatMap(value => [value.agentId, value.agent_id, value.worldSubjectId, value.world_subject_id])].filter(value => value != null).map(String);
            if (!subjects.length && input.subjectId != null) subjects.push(String(input.subjectId));
            if (subjects.some(value => value !== agentId)) throw issue('WORLD_EVIDENCE_SUBJECT_MISMATCH', 'World reader returned another participant.');
            for (const ref of [input.goalRef, input.metadata?.goalRef].filter(record)) if (ref.runId !== goalRef.runId || ref.goalId !== goalRef.goalId) throw issue('WORLD_EVIDENCE_GOAL_MISMATCH', 'World reader returned another root goal.');
            const metadata = { ...copy(input.metadata ?? {}), goalRef: copy(goalRef), worldSubjectId: agentId,
                sourceComplete: sourceComplete && input.metadata?.sourceComplete !== false,
                missingScopes: [...new Set([...(Array.isArray(input.metadata?.missingScopes) ? input.metadata.missingScopes : []), ...(Array.isArray(source.missingScopes) ? source.missingScopes : [])])] };
            return { ...copy(input), runId: this.runId, goalRef: copy(goalRef), agentId, worldSubjectId: agentId,
                complete: sourceComplete && input.complete === true,
                missingScopes: [...new Set([...(Array.isArray(input.missingScopes) ? input.missingScopes : []), ...(Array.isArray(source.missingScopes) ? source.missingScopes : [])])], metadata };
        });
    }

    async verify(input = {}) {
        exactKeys(input, ['goalId', 'actorId', 'signal'], 'goal verification');
        const goalId = text(input.goalId, 'goalId'), actorId = text(input.actorId, 'actorId'), signal = input.signal;
        aborted(signal);
        const snapshot = await this.serialize(async () => {
            aborted(signal);
            const entry = this.#entry(goalId);
            const contract = entry.contract;
            const guard = freeze(copy(await this.captureGuard({ participants: [...contract.participants] })));
            aborted(signal);
            return { entry, contract, guard, attempt: ++this.#sequence };
        });
        const requirements = criterionRequirements([...snapshot.contract.acceptance, ...snapshot.contract.constraints], { participants: snapshot.contract.participants });
        // The unique authority's mutation queue is deliberately not held across
        // SDK/world I/O. Changes during this interval invalidate the guard.
        const sources = await Promise.all(requirements.map(async request => {
            aborted(signal);
            const source = await this.readWorld({ ...copy(request), signal });
            aborted(signal);
            return { agentId: request.agentId, source: copy(source) };
        }));
        const goalRef = { runId: this.runId, goalId };
        const staged = sources.flatMap(({ source, agentId }) => this.#prepare(source, agentId, goalRef));
        // Preflight with the exact store normalizer, outside the shared store.
        // Bad confidence/IDs in a later participant never leave partial writes.
        new EvidenceStore().appendObservedMany(staged);
        return this.serialize(async () => {
            aborted(signal);
            if (this.#entry(goalId) !== snapshot.entry || snapshot.entry.contract !== snapshot.contract) throw issue('STALE_GOAL_VERIFICATION', 'The root contract changed during its world read.');
            if (snapshot.attempt <= snapshot.entry.committedAttempt) throw issue('STALE_GOAL_VERIFICATION', 'A newer root verification already committed.');
            const guarded = await this.assertGuard(snapshot.guard);
            if (guarded === false) throw issue('STALE_GOAL_VERIFICATION', 'World bodies or task revisions changed during the root read.');
            aborted(signal);
            const checkedAt = this.#time();
            const evidence = this.evidenceStore.appendObservedMany(staged);
            const evaluation = evaluateCriteria({ criteria: [...snapshot.contract.acceptance, ...snapshot.contract.constraints], participants: snapshot.contract.participants,
                evidence, runId: this.runId, checkedAt, maxAgeMs: snapshot.contract.maxAgeMs, mode: 'current' });
            const acceptanceIds = new Set(snapshot.contract.acceptance.map(criterion => criterion.id));
            const result = freeze({ ...copy(evaluation), id: `${this.runId}:goal-verification:${snapshot.attempt}`, goalId, goalRef, actorId,
                acceptance: copy(evaluation.criteria.filter(row => acceptanceIds.has(row.id))),
                constraints: copy(evaluation.criteria.filter(row => !acceptanceIds.has(row.id))) });
            snapshot.entry.lastVerification = result;
            snapshot.entry.verificationCount++;
            snapshot.entry.committedAttempt = snapshot.attempt;
            this.publish('goal.verification.completed', { goalId, goalRef: copy(goalRef), result: copy(result) });
            return result;
        });
    }
}
export default RootGoalRegistry;
