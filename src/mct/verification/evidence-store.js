// Append-only registry. Only the internal appendObserved entry can confer trust.
import { matchesTaskReference, referenceKey, referenceValues, taskReference } from './reference.js';

const observedRecords = new WeakSet();
function clone(value) {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
    return value;
}
function freeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) freeze(child);
    return Object.freeze(value);
}
function copyRecord(item) {
    const result = clone(item);
    if (observedRecords.has(item)) {
        // A trusted view is immutable. Mutating a payload must not retain the
        // provenance of the source record. JSON/spread/structuredClone lose it.
        freeze(result);
        observedRecords.add(result);
    }
    return result;
}
export function isObservedEvidence(value) {
    return Boolean(value && typeof value === 'object' && observedRecords.has(value));
}
function text(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} must be a non-empty string`);
    return value.trim();
}
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
}
function normalize(input, sequence, observed) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('evidence must be an object');
    const kind = String(input.kind ?? input.type ?? input.provenance ?? 'reported').trim().toLowerCase();
    const confidence = input.confidence == null ? null : Number(input.confidence);
    if (confidence !== null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) throw new TypeError('evidence.confidence must be in [0, 1]');
    const ref = taskReference(input);
    return freeze({
        id: input.id == null ? `evidence-${sequence}` : text(String(input.id), 'evidence.id'),
        sequence,
        runId: input.runId ?? input.run_id ?? ref.runId,
        planId: input.planId ?? input.plan_id ?? ref.planId,
        taskId: input.taskId ?? input.task_id ?? ref.taskId,
        taskRef: clone(input.taskRef ?? ref),
        referenceConflicts: [...new Set([...(Array.isArray(input.referenceConflicts) ? input.referenceConflicts : []), ...['runId', 'planId', 'taskId'].filter(field => referenceValues(input, field).length > 1)])],
        payloadConflict: input.payloadConflict === true || new Set([input.payload, input.data, input.value].filter(value => value !== null && typeof value === 'object').map(canonical)).size > 1,
        agentId: input.agentId ?? input.agent_id ?? null,
        worldSubjectId: input.worldSubjectId ?? input.world_subject_id ?? null,
        dimension: input.dimension ?? null,
        kind,
        type: kind,
        provenance: String(input.provenance ?? input.source ?? kind).trim().toLowerCase(),
        source: input.source == null ? null : String(input.source),
        subjectId: input.subjectId ?? input.subject_id ?? input.subject ?? null,
        observationIds: (input.observationIds ?? input.observation_ids ?? []).map(String),
        parentIds: (input.parentIds ?? input.parent_ids ?? []).map(String),
        observedAt: input.observedAt ?? input.observed_at ?? input.at ?? null,
        worldTick: input.worldTick ?? input.world_tick ?? null,
        snapshotId: input.snapshotId ?? input.snapshot_id ?? input.metadata?.snapshotId ?? null,
        complete: typeof input.complete === 'boolean' ? input.complete : null,
        missingScopes: clone(input.missingScopes ?? input.metadata?.missingScopes ?? []),
        coverage: clone(input.coverage ?? input.metadata?.coverage ?? null),
        specRevision: input.specRevision ?? input.taskSpecRevision ?? input.metadata?.specRevision ?? null,
        planRevision: input.planRevision ?? input.metadata?.planRevision ?? null,
        payload: clone(input.payload ?? input.data ?? input.value ?? null),
        data: clone(input.data ?? input.payload ?? input.value ?? {}),
        value: clone(input.value ?? input.payload ?? input.data ?? null),
        confidence,
        status: input.status ?? 'recorded',
        metadata: clone(input.metadata ?? {}),
        trust: observed ? 'observed' : 'reported',
        independent: observed,
    });
}

export class EvidenceStore {
    #items = [];
    #ids = new Set();
    #appendBatch(items, observed) {
        if (!Array.isArray(items)) throw new TypeError('evidence must be an array');
        const staged = items.map((item, index) => normalize(item, this.#items.length + index, observed));
        const ids = new Set(this.#ids);
        for (const item of staged) {
            if (ids.has(item.id)) throw Object.assign(new Error(`duplicate evidence id: ${item.id}`), { code: 'DUPLICATE_EVIDENCE_ID' });
            ids.add(item.id);
        }
        // All normalization, validation and duplicate checks finish before any
        // append, sequence advance or provenance capability is made visible.
        for (const item of staged) {
            if (observed) observedRecords.add(item);
            this.#items.push(item);
            this.#ids.add(item.id);
        }
        return staged.map(copyRecord);
    }
    #append(evidence, observed) { return this.#appendBatch([evidence], observed)[0]; }
    // append/add/appendMany are ingestion of reports, regardless of client fields.
    append(evidence) { return this.#append(evidence, false); }
    add(evidence) { return this.append(evidence); }
    appendReported(evidence) { return this.#append(evidence, false); }
    // Caller authentication belongs to the authority, never to source/trust text.
    appendObserved(evidence) { return this.#append(evidence, true); }
    appendObservedMany(items) { return this.#appendBatch(items, true); }
    appendReportedMany(items) { return this.#appendBatch(items, false); }
    forTask(taskIdOrRef, options = {}) {
        const ref = typeof taskIdOrRef === 'object' && taskIdOrRef !== null
            ? taskReference({ taskRef: taskIdOrRef })
            : { runId: options.runId ?? null, planId: options.planId ?? null, taskId: String(taskIdOrRef ?? '') };
        const items = this.#items.filter(item => matchesTaskReference(item, ref));
        if (ref.taskId && (!ref.planId || !ref.runId)) {
            const refs = new Set(items.map(item => referenceKey(taskReference(item))));
            if (refs.size > 1) throw Object.assign(new Error('Ambiguous taskId; provide runId and planId.'), { code: 'AMBIGUOUS_TASK_REF' });
        }
        return items.map(copyRecord);
    }
    appendMany(items) { return this.appendReportedMany(items); }
    get(id) { const item = this.#items.find(entry => entry.id === id); return item ? copyRecord(item) : null; }
    all() { return this.#items.map(copyRecord); }
    list() { return this.all(); }
    independent(items = this.#items) { return items.filter(isObservedEvidence).map(copyRecord); }
    hasIndependentSupport(ids = []) { return this.#items.some(item => (!ids.length || ids.includes(item.id)) && isObservedEvidence(item)); }
    canVerify(ids = []) { return this.hasIndependentSupport(ids); }
    assertInvariants() {
        const ids = new Set();
        this.#items.forEach((item, index) => {
            if (item.sequence !== index) throw new Error(`evidence sequence invariant failed at ${index}`);
            if (ids.has(item.id)) throw new Error(`duplicate evidence id: ${item.id}`);
            ids.add(item.id);
            if (item.independent !== isObservedEvidence(item) || (item.trust === 'observed') !== isObservedEvidence(item)) throw new Error(`evidence trust invariant failed: ${item.id}`);
        });
        return true;
    }
    verifyInvariants() { return this.assertInvariants(); }
    get size() { return this.#items.length; }
    snapshot() { return Object.freeze({ size: this.size, items: Object.freeze(this.#items.map(copyRecord)) }); }
}
export default EvidenceStore;
