// Deterministic evaluation over authority-ingested evidence, never client trust labels.
import { isObservedEvidence } from './evidence-store.js';
import { evidencePayload, matchesTaskReference, referenceValues } from './reference.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const array = value => Array.isArray(value) ? value : [];
const clone = value => Array.isArray(value) ? value.map(clone) : record(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) : value;
function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); } return value; }
const typeOf = item => String(item?.kind ?? item?.type ?? '').trim().toLowerCase().replace('world-state', 'world_state');
const dimension = value => value == null ? null : String(value).replace(/^minecraft:/, '');
const present = value => value !== undefined && value !== null && value !== '';
function timestamp(value) { if (!present(value)) return null; const n = typeof value === 'number' ? value : Date.parse(value); return Number.isFinite(n) && n >= 0 ? n : null; }
const observedTime = item => timestamp(item?.observedAt ?? item?.observed_at ?? item?.at ?? item?.timestamp);
function stable(value) { if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`; if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`; return JSON.stringify(value); }
const equal = (a, b) => stable(a) === stable(b);
const SCOPES = new Set(['world_state', 'position', 'dimension', 'inventory', 'blocks', 'entities', 'health', 'food', 'navigation', 'time', 'world_tick']);
const TYPES = new Set([...SCOPES, 'observation', 'barrier', 'action_result', 'error', 'reported', 'plan_report']);
const scopeForKey = key => ({ worldTick: 'world_tick', world_tick: 'world_tick', hunger: 'food' }[key] ?? (SCOPES.has(key) ? key : null));
const fieldForScope = scope => ({ time: 'worldTick', world_tick: 'worldTick' }[scope] ?? scope);
function listInput(input) { return Array.isArray(input) ? input : (typeof input?.all === 'function' ? input.all() : []); }

function expectedAddress(task, claim, context) {
    const ref = {}, inconsistent = [];
    for (const field of ['runId', 'planId', 'taskId']) {
        const values = [context.taskRef?.[field], task?.taskRef?.[field], task?.metadata?.taskRef?.[field], claim.taskRef?.[field], task?.[field], task?.metadata?.[field], claim[field], context[field]];
        if (field === 'taskId' && task?.id) values.push(task.id);
        const unique = [...new Set(values.filter(present).map(String))];
        ref[field] = unique[0] ?? null;
        if (unique.length > 1) inconsistent.push(field);
    }
    return { ref, inconsistent };
}
function scopeProblem(item, req, ref, task, context) {
    if (!matchesTaskReference(item, ref)) return 'task_scope_mismatch';
    const payload = evidencePayload(item);
    const expectedSubject = req.subjectId ?? req.subject ?? context.subjectId ?? context.agentId ?? task?.subjectId ?? task?.assignee ?? null;
    const subjects = [item.worldSubjectId, payload.worldSubjectId, payload.world_subject_id, item.agentId, payload.agentId, item.metadata?.worldSubjectId, item.metadata?.agentId].filter(present).map(String);
    if (!subjects.length && present(item.subjectId) && item.subjectId !== ref.taskId) subjects.push(String(item.subjectId));
    if (new Set(subjects).size > 1 || (present(expectedSubject) && (!subjects.length || subjects.some(value => value !== String(expectedSubject))))) return 'subject_mismatch';
    const expectedDimension = dimension(req.dimension ?? context.dimension ?? task?.dimension ?? task?.metadata?.dimension);
    const dimensions = [item.dimension, payload.dimension, item.metadata?.dimension].filter(present).map(dimension);
    if (new Set(dimensions).size > 1 || (expectedDimension && (!dimensions.length || dimensions.some(value => value !== expectedDimension)))) return 'dimension_mismatch';
    for (const field of ['specRevision', 'planRevision']) {
        const expected = context[field] ?? (field === 'specRevision' ? context.taskSpecRevision : null) ?? task?.[field] ?? (field === 'specRevision' ? task?.taskSpecRevision : null);
        if (expected == null) continue;
        const values = [item[field], item.metadata?.[field], payload[field], field === 'specRevision' ? item.metadata?.taskSpecRevision : null].filter(present);
        if (!values.length || values.some(value => String(value) !== String(expected))) return `${field}_mismatch`;
    }
    return null;
}
function normalizeRequirement(value) {
    const req = typeof value === 'string' ? { type: value } : record(value) ? clone(value) : null;
    if (!req) return { error: 'invalid_acceptance', original: clone(value) };
    req.type = typeOf({ type: req.type ?? 'world_state' });
    if (!TYPES.has(req.type) || own(req, 'predicate')) return { error: 'unsupported_acceptance', original: clone(value) };
    if (own(req, 'key') && (typeof req.key !== 'string' || !req.key)) return { error: 'invalid_acceptance', original: clone(value) };
    if (['equals', 'min', 'max'].some(key => own(req, key)) && !own(req, 'key')) return { error: 'invalid_acceptance', original: clone(value) };
    if (own(req, 'match') && (!record(req.match) || Object.keys(req.match).length === 0)) return { error: 'invalid_acceptance', original: clone(value) };
    for (const key of ['min', 'max', 'maxAgeMs', 'minConfidence']) if (own(req, key) && (typeof req[key] !== 'number' || !Number.isFinite(req[key]))) return { error: 'invalid_acceptance', original: clone(value) };
    if ((own(req, 'maxAgeMs') && req.maxAgeMs <= 0) || (own(req, 'minConfidence') && (req.minConfidence < 0 || req.minConfidence > 1))) return { error: 'invalid_acceptance', original: clone(value) };
    if (own(req, 'requiredScopes') && !Array.isArray(req.requiredScopes)) return { error: 'invalid_acceptance', original: clone(value) };
    const scopes = [...array(req.requiredScopes), ...(req.scope ? [req.scope] : [])].map(String);
    if (req.type !== 'world_state' && SCOPES.has(req.type)) scopes.push(req.type);
    if (req.key && scopeForKey(req.key)) scopes.push(scopeForKey(req.key));
    for (const key of Object.keys(req.match ?? {})) if (scopeForKey(key)) scopes.push(scopeForKey(key));
    req.scopes = [...new Set(scopes)];
    if (req.scopes.some(scope => !SCOPES.has(scope))) return { error: 'unsupported_scope', original: clone(value) };
    return { req, original: clone(value) };
}
function relevant(req, item) {
    if (typeOf(item) !== req.type) return false;
    const keys = [...(req.key ? [req.key] : []), ...Object.keys(req.match ?? {})];
    return keys.length === 0 || keys.some(key => own(evidencePayload(item), key));
}
function matching(req, item) {
    const payload = evidencePayload(item);
    const keys = [...(req.key ? [req.key] : []), ...Object.keys(req.match ?? {})];
    if (keys.some(key => !own(payload, key) || payload[key] == null)) return 'unknown';
    if (own(req, 'equals') && !equal(payload[req.key], req.equals)) return 'false';
    for (const key of ['min', 'max']) if (own(req, key)) {
        const actual = payload[req.key];
        if (typeof actual !== 'number' || !Number.isFinite(actual)) return 'unknown';
        if (key === 'min' ? actual < req[key] : actual > req[key]) return 'false';
    }
    if (Object.entries(req.match ?? {}).some(([key, value]) => !equal(payload[key], value))) return 'false';
    return 'true';
}
function projection(req, item) {
    const payload = evidencePayload(item);
    const keys = [...(req.key ? [req.key] : []), ...Object.keys(req.match ?? {})];
    return keys.length ? Object.fromEntries(keys.map(key => [key, payload[key]])) : payload;
}
function candidate(item, req, checkedAt, options) {
    const problems = [], payload = evidencePayload(item);
    const coverage = item.coverage ?? item.metadata?.coverage ?? {};
    const fieldCoverages = req.scopes.filter(scope => scope !== 'world_state').map(scope => ({ scope, value: coverage?.[scope] }));
    if (item.payloadConflict === true) problems.push('payload_alias_conflict');
    if (item.metadata?.stale === true || item.metadata?.sourceComplete === false) problems.push('evidence_incomplete');
    const missing = array(item.missingScopes ?? item.metadata?.missingScopes);
    if (fieldCoverages.length) {
        for (const { scope, value } of fieldCoverages) {
            const field = fieldForScope(scope);
            if (!own(payload, field) || payload[field] == null) problems.push('scope_not_observed');
            if (record(value) ? value.complete !== true : item.complete !== true) problems.push('evidence_incomplete');
            if (missing.includes(scope)) problems.push('evidence_incomplete');
        }
    } else if (item.complete !== true || missing.length) problems.push('evidence_incomplete');
    const times = fieldCoverages.length
        ? fieldCoverages.map(({ value }) => record(value) ? timestamp(value.observedAt) : observedTime(item)) : [observedTime(item)];
    const confidences = fieldCoverages.length
        ? fieldCoverages.map(({ value }) => record(value) ? value.confidence ?? item.confidence : item.confidence) : [item.confidence];
    const observedAt = times.some(value => value === null) ? null : Math.min(...times);
    const confidence = confidences.some(value => typeof value !== 'number' || !Number.isFinite(value)) ? null : Math.min(...confidences);
    const maxAgeMs = Math.min(options.maxAgeMs, req.maxAgeMs ?? options.maxAgeMs);
    const ageMs = observedAt === null ? null : checkedAt - observedAt;
    if (ageMs === null) problems.push('evidence_time_unknown');
    else if (ageMs < -options.maxFutureSkewMs) problems.push('evidence_from_future');
    else if (ageMs > maxAgeMs) problems.push('evidence_stale');
    if (confidence === null || confidence < Math.max(options.minConfidence, req.minConfidence ?? 0)) problems.push('evidence_confidence');
    const snapshotKeys = fieldCoverages.map(({ value }, index) => {
        const explicit = value?.snapshotId ?? item.snapshotId ?? item.metadata?.snapshotId;
        if (present(explicit)) return String(explicit);
        const tick = value?.worldTick ?? item.worldTick ?? payload.worldTick;
        return present(tick) ? `tick:${tick}:at:${times[index]}` : times[index] === null ? `unknown:${item.id}` : `at:${times[index]}`;
    });
    if (new Set(snapshotKeys).size > 1) problems.push('snapshot_inconsistent');
    let snapshotId = snapshotKeys[0] ?? item.snapshotId ?? item.metadata?.snapshotId ?? null;
    if (!snapshotId) {
        const tick = item.worldTick ?? payload.worldTick;
        snapshotId = present(tick) ? `tick:${tick}:at:${observedAt}` : observedAt === null ? `unknown:${item.id}` : `at:${observedAt}`;
    }
    const ticks = fieldCoverages.length ? fieldCoverages.map(({ value }) => value?.worldTick ?? item.worldTick ?? payload.worldTick).filter(present) : [item.worldTick ?? payload.worldTick].filter(present);
    if (new Set(ticks.map(String)).size > 1) problems.push('snapshot_inconsistent');
    return { item, observedAt, ageMs, confidence, snapshotId: String(snapshotId), worldTick: ticks[0] ?? null, problems: [...new Set(problems)], truth: matching(req, item) };
}

export class VerificationPolicy {
    constructor({ now = () => Date.now(), minConfidence = 0.5, maxAgeMs = 30000, maxFutureSkewMs = 0, requireIndependentEvidence = true, verifier = 'VerificationPolicy' } = {}) {
        if (typeof now !== 'function') throw new TypeError('now must be a function');
        if (!Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) throw new TypeError('minConfidence must be in [0, 1]');
        if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || !Number.isFinite(maxFutureSkewMs) || maxFutureSkewMs < 0) throw new TypeError('invalid evidence age bounds');
        Object.assign(this, { now, minConfidence, maxAgeMs, maxFutureSkewMs, requireIndependentEvidence: Boolean(requireIndependentEvidence), verifier: String(verifier) });
        this.sequence = 0;
    }
    evaluate({ task = null, claim = {}, worldState = null, observations = [], evidence = null, evidenceStore = null, context = {} } = {}) {
        const checkedAt = this.now();
        if (!Number.isFinite(checkedAt)) throw new TypeError('clock must return a finite timestamp');
        claim = record(claim) ? claim : {};
        context = record(context) ? context : {};
        const { ref: taskRef, inconsistent } = expectedAddress(task, claim, context);
        const observationList = listInput(observations);
        // Do not clone first: only store-produced object identity carries trust.
        const evidenceList = listInput(evidence ?? evidenceStore);
        const supplied = array(claim.evidenceIds ?? claim.evidence_ids).map(String);
        const selected = supplied.length ? evidenceList.filter(item => supplied.includes(String(item.id))) : evidenceList;
        const selectedIds = new Set(selected.map(item => String(item.id)));
        const absentIds = supplied.filter(id => !selectedIds.has(id));
        const claimType = typeOf({ type: claim.type ?? claim.kind ?? 'task' });
        const acceptanceInput = task?.acceptance ?? claim.acceptance ?? task?.criteria ?? claim.criteria;
        const acceptance = Array.isArray(acceptanceInput) ? acceptanceInput : [];
        const synthetic = !task && claimType === 'world_state' && acceptance.length === 0;
        const requirements = (synthetic ? ['world_state'] : acceptance).map(normalizeRequirement);
        const worldRequested = claimType === 'world_state' || requirements.some(row => row.req?.type === 'world_state');
        const independent = selected.filter(isObservedEvidence);
        const scoped = selected.filter(item => matchesTaskReference(item, taskRef));
        // No configuration flag turns reports into verification witnesses.
        const trusted = scoped.filter(isObservedEvidence);
        const reasons = [], checks = [], missing = [], criterionResults = [], conflictItems = new Map();
        const add = (name, passed, detail = {}) => { checks.push({ name, passed: Boolean(passed), detail: clone(detail) }); if (!passed) reasons.push(name); };
        add('claim_present', true, { type: claimType });
        add('task_scope', inconsistent.length === 0, { taskRef, inconsistent });
        add('evidence_references_present', absentIds.length === 0, { missingEvidenceIds: absentIds });
        add('acceptance_present', requirements.length > 0, { required: requirements.length });
        if (!requirements.length) reasons.push('acceptance_missing');
        if (selected.length && !independent.length) reasons.push('reported_evidence_not_sufficient_alone');
        if (!selected.length) reasons.push('evidence_missing');
        const groups = new Map(), exclusions = [];
        for (let index = 0; index < requirements.length; index++) {
            const { req, error } = requirements[index];
            if (error) { reasons.push(error); continue; }
            for (const item of trusted) {
                if (!relevant(req, item)) continue;
                const issue = scopeProblem(item, req, taskRef, task, context);
                if (issue) { exclusions.push({ evidenceId: item.id, criterion: index, reason: issue }); continue; }
                const value = candidate(item, req, checkedAt, this);
                const groupKey = JSON.stringify([referenceValues(item, 'runId')[0] ?? null, dimension(evidencePayload(item).dimension ?? item.dimension), value.snapshotId]);
                if (!groups.has(groupKey)) groups.set(groupKey, { key: groupKey, snapshotId: value.snapshotId, at: value.observedAt, rows: requirements.map(() => []) });
                const group = groups.get(groupKey);
                group.at = group.at === null || value.observedAt === null ? null : Math.max(group.at, value.observedAt);
                group.rows[index].push(value);
            }
        }
        // Never cherry-pick an old successful snapshot after a newer relevant
        // snapshot disproves it. Unordered/undated relevant input is inconclusive.
        const active = [...groups.values()].sort((a, b) => (b.at ?? Infinity) - (a.at ?? Infinity) || a.key.localeCompare(b.key))[0] ?? null;
        const activeRows = active?.rows.flat() ?? [];
        if (new Set(activeRows.map(row => row.worldTick).filter(present).map(String)).size > 1) for (const row of activeRows) row.problems.push('snapshot_inconsistent');
        const simultaneous = active ? [...groups.values()].filter(group => group.at === active.at) : [];
        // Different snapshot IDs do not order contradictory samples from the
        // same instant. Do not break that tie by array order or snapshot name.
        for (let index = 0; index < requirements.length; index++) {
            const req = requirements[index].req;
            if (!req) continue;
            const samples = simultaneous.flatMap(group => group.rows[index]).filter(row => row.problems.length === 0);
            const subjects = new Map();
            for (const row of samples) {
                const key = JSON.stringify([typeOf(row.item), row.item.worldSubjectId ?? row.item.agentId ?? row.item.subjectId ?? null]);
                if (!subjects.has(key)) subjects.set(key, []);
                subjects.get(key).push(row);
            }
            for (const rows of subjects.values()) if (new Set(rows.map(row => stable(projection(req, row.item)))).size > 1) for (const row of rows) conflictItems.set(row.item.id, row.item);
        }
        const used = new Map();
        let uncertain = false, falseCriterion = false;
        for (let index = 0; index < requirements.length; index++) {
            const { req, error, original } = requirements[index];
            const rows = active?.rows[index] ?? [];
            for (const row of rows) used.set(row.item.id, row);
            let truth = 'unknown', diagnostic = error ?? (rows.length ? null : groups.size > 1 ? 'snapshot_inconsistent' : 'required_evidence_missing');
            if (rows.length) {
                const valid = rows.filter(row => row.problems.length === 0);
                const bySubject = new Map();
                for (const row of valid) {
                    const subject = row.item.worldSubjectId ?? row.item.agentId ?? evidencePayload(row.item).worldSubjectId ?? row.item.subjectId ?? null;
                    const key = JSON.stringify([typeOf(row.item), subject]);
                    if (!bySubject.has(key)) bySubject.set(key, []);
                    bySubject.get(key).push(row);
                }
                for (const same of bySubject.values()) {
                    if (new Set(same.map(row => stable(projection(req, row.item)))).size > 1) for (const row of same) conflictItems.set(row.item.id, row.item);
                }
                if (conflictItems.size) diagnostic = 'evidence_conflict';
                else if (valid.length && valid.every(row => row.truth === 'true')) truth = 'true';
                else if (valid.some(row => row.truth === 'false')) { truth = 'false'; diagnostic = 'predicate_not_satisfied'; }
                else diagnostic = rows.flatMap(row => row.problems)[0] ?? 'required_value_unknown';
            }
            if (truth !== 'true') { missing.push(clone(original)); if (truth === 'false') falseCriterion = true; else uncertain = true; }
            criterionResults.push({ requirement: clone(original), truth, reason: diagnostic, evidenceIds: rows.map(row => row.item.id), snapshotId: active?.snapshotId ?? null });
            if (diagnostic && truth !== 'true') reasons.push(diagnostic);
        }
        const usedRows = [...used.values()];
        const worldStateAccepted = !worldRequested || usedRows.some(row => typeOf(row.item) === 'world_state' && isObservedEvidence(row.item) && row.problems.length === 0);
        add('world_state_accepted', worldStateAccepted, { required: worldRequested, taskRef });
        if (!worldStateAccepted) reasons.push('world_state_acceptance_missing');
        add('acceptance_predicates', missing.length === 0 && requirements.length > 0, { required: requirements.length, missing: missing.length });
        if (missing.length) reasons.push('acceptance_missing');
        const ages = usedRows.map(row => row.ageMs);
        const confidenceValues = usedRows.map(row => row.confidence);
        const worstAgeMs = ages.length && ages.every(value => value !== null) ? Math.max(...ages) : null;
        const confidence = confidenceValues.length && confidenceValues.every(value => value !== null) ? Math.min(...confidenceValues) : null;
        add('confidence_threshold', usedRows.length > 0 && usedRows.every(row => !row.problems.includes('evidence_confidence')), { confidence, threshold: this.minConfidence });
        add('freshness_threshold', usedRows.length > 0 && usedRows.every(row => !row.problems.some(value => ['evidence_stale', 'evidence_time_unknown', 'evidence_from_future'].includes(value))), { worstRequiredAgeMs: worstAgeMs, maxAgeMs: this.maxAgeMs });
        add('required_evidence_integrity', usedRows.length > 0 && usedRows.every(row => row.problems.length === 0), { problems: [...new Set(usedRows.flatMap(row => row.problems))] });
        add('evidence_complete', usedRows.length > 0 && usedRows.every(row => !row.problems.some(value => ['evidence_incomplete', 'scope_not_observed', 'snapshot_inconsistent'].includes(value))));
        add('independent_evidence', usedRows.length > 0 && usedRows.every(row => isObservedEvidence(row.item) || (!this.requireIndependentEvidence && !worldRequested)), { selected: selected.length, independent: independent.length });
        add('coherent_snapshot', Boolean(active) && criterionResults.every(row => row.evidenceIds.length > 0) && !usedRows.some(row => row.problems.includes('snapshot_inconsistent')), { snapshotId: active?.snapshotId ?? null, candidateSnapshots: groups.size });
        if (conflictItems.size) reasons.push('evidence_conflict');
        const uniqueReasons = [...new Set(reasons)];
        const verified = uniqueReasons.length === 0;
        const ids = [...used.keys()];
        return freeze({
            resultId: `verification-${checkedAt}-${++this.sequence}`,
            taskId: taskRef.taskId, taskRef,
            specRevision: context.specRevision ?? context.taskSpecRevision ?? task?.specRevision ?? task?.taskSpecRevision ?? null,
            planRevision: context.planRevision ?? task?.planRevision ?? null,
            status: verified ? 'verified' : falseCriterion && !uncertain && !conflictItems.size ? 'unverified' : 'inconclusive',
            verified, passed: verified, claim: clone(claim), claimType, claimValue: clone(claim.value ?? claim.expected ?? claim.payload ?? null), worldState: clone(worldState),
            worldStateAccepted, confidence, freshness: worstAgeMs === null ? null : Math.max(0, Math.min(1, 1 - Math.max(0, worstAgeMs) / this.maxAgeMs)),
            missing, criteria: criterionResults, conflicts: [...conflictItems.values()].map(clone),
            observationIds: observationList.map(item => item.id).filter(Boolean), evidenceIds: ids, usedEvidenceIds: ids,
            snapshotId: active?.snapshotId ?? null, reasons: uniqueReasons, checks, context: clone(context), checkedAt, verifier: this.verifier,
            audit: { policy: this.verifier, evaluatedAt: checkedAt, observationCount: observationList.length, evidenceCount: evidenceList.length, independentEvidenceCount: independent.length, selectedEvidenceIds: selected.map(item => item.id), excludedEvidence: exclusions, candidateSnapshots: groups.size },
        });
    }
    check(task, evidence, options = {}) { return this.evaluate({ ...options, task, claim: options.claim ?? { type: 'task', taskId: task?.id }, evidence }); }
    verify(input) { return this.evaluate(input); }
}
export function verify(input, options) { return new VerificationPolicy(options).evaluate(input); }
export default VerificationPolicy;
