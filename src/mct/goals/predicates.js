import { isObservedEvidence } from '../verification/evidence-store.js';
import { referenceValues } from '../verification/reference.js';
import { canonical, copy, finite, freeze, issue, normalizeParticipants, own, record } from './common.js';
import { normalizeCriteria } from './contract.js';

const scopeFor = type => type === 'block' ? 'blocks' : type;
const normalizedName = value => typeof value === 'string' ? value.replace(/^minecraft:/, '') : null;
const timestamp = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value
    : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const finiteNumber = value => typeof value === 'number' && Number.isFinite(value);
const payloadOf = item => record(item?.payload ?? item?.data ?? item?.value) ? item.payload ?? item.data ?? item.value : {};
const subjectsOf = item => {
    const payload = payloadOf(item);
    const values = [item?.worldSubjectId, item?.agentId, payload.worldSubjectId, payload.world_subject_id, payload.agentId, payload.agent_id, item?.metadata?.worldSubjectId, item?.metadata?.agentId].filter(value => value !== null && value !== undefined).map(String);
    if (!values.length && item?.subjectId != null) values.push(String(item.subjectId));
    return [...new Set(values)];
};
const participantsFor = (criterion, participants) => ['each', 'any', 'aggregate'].includes(criterion.subject) ? participants : [criterion.subject];

export function criterionRequirements(criteria, { participants, defaultSubject = null } = {}) {
    const members = normalizeParticipants(participants);
    const normalized = normalizeCriteria(criteria, { participants: members, defaultSubject });
    const rows = new Map();
    for (const criterion of normalized) for (const agentId of participantsFor(criterion, members)) {
        if (!rows.has(agentId)) rows.set(agentId, { agentId, requirements: [], blocks: [] });
        const row = rows.get(agentId), scope = scopeFor(criterion.type);
        if (!row.requirements.includes(scope)) row.requirements.push(scope);
        if (criterion.type === 'block' && !row.blocks.some(position => canonical(position) === canonical(criterion.position))) row.blocks.push(copy(criterion.position));
    }
    return freeze([...rows.values()].map(row => row.blocks.length ? row : { agentId: row.agentId, requirements: row.requirements }));
}

function factFor(item, scope, checkedAt, maxAgeMs, minConfidence) {
    const payload = payloadOf(item);
    const coverage = item.coverage?.[scope] ?? item.metadata?.coverage?.[scope] ?? payload.coverage?.[scope];
    const reasons = [];
    if (item.payloadConflict || item.referenceConflicts?.length) reasons.push('evidence_alias_conflict');
    if (coverage != null && !record(coverage)) reasons.push('coverage_invalid');
    const field = scope;
    const value = payload[field];
    if (!own(payload, field) || value == null) reasons.push('scope_unknown');
    if (record(coverage) ? coverage.complete !== true || ['unknown', 'partial'].includes(coverage.status) || coverage.truncated === true : item.complete !== true) reasons.push('scope_incomplete');
    if (record(coverage)) {
        if ((own(coverage, 'totalCount') && coverage.totalCount !== null && (!Number.isSafeInteger(coverage.totalCount) || coverage.totalCount < 0))
            || (own(coverage, 'returnedCount') && coverage.returnedCount !== null && (!Number.isSafeInteger(coverage.returnedCount) || coverage.returnedCount < 0))
            || (finiteNumber(coverage.totalCount) && Array.isArray(value) && coverage.totalCount > value.length)) reasons.push('coverage_count_incomplete');
    }
    if (item.metadata?.sourceComplete === false || item.metadata?.snapshotConsistent === false || item.metadata?.stale === true || item.missingScopes?.includes(scope) || item.missingScopes?.some(scope => ['source_incomplete', 'task_ref', 'snapshot_consistency', 'world_revision'].includes(scope))) reasons.push('source_incomplete');
    const observedAt = timestamp(record(coverage) ? coverage.observedAt : item.observedAt);
    const confidence = record(coverage) ? coverage.confidence ?? item.confidence : item.confidence;
    if (observedAt === null) reasons.push('time_unknown');
    else if (observedAt > checkedAt) reasons.push('time_future');
    else if (checkedAt - observedAt > maxAgeMs) reasons.push('time_stale');
    if (!finiteNumber(confidence) || confidence < minConfidence || confidence > 1) reasons.push('confidence_insufficient');
    const dimensions = [...new Set([item.dimension, payload.dimension, item.metadata?.dimension].filter(value => value != null).map(normalizedName))];
    if (dimensions.length !== 1 || dimensions[0] === null) reasons.push('dimension_unknown_or_conflicting');
    const worldTick = record(coverage) ? coverage.worldTick ?? item.worldTick ?? payload.worldTick : item.worldTick ?? payload.worldTick;
    const explicit = record(coverage) ? coverage.snapshotId ?? item.snapshotId ?? item.metadata?.snapshotId : item.snapshotId ?? item.metadata?.snapshotId;
    const snapshotId = explicit ?? (observedAt === null ? `undated:${item.id}` : `at:${observedAt}:tick:${worldTick ?? 'unknown'}`);
    return { item, scope, value, observedAt, worldTick, confidence, dimension: dimensions[0] ?? null, snapshotId: String(snapshotId), reasons };
}

function selectFacts(criteria, participants, evidence, { runId, checkedAt, maxAgeMs, minConfidence }) {
    const needs = criterionRequirements(criteria, { participants });
    const selected = new Map();
    for (const request of needs) {
        const groups = new Map();
        for (const item of evidence) {
            if (!isObservedEvidence(item) || !['world_state', 'world-state'].includes(item.kind ?? item.type)) continue;
            const runs = referenceValues(item, 'runId');
            if (runs.length !== 1 || runs[0] !== runId) continue;
            const subjects = subjectsOf(item);
            if (subjects.length !== 1 || subjects[0] !== request.agentId) continue;
            const payload = payloadOf(item);
            for (const scope of request.requirements) {
                if (!own(payload, scope) && !(item.coverage?.[scope] ?? item.metadata?.coverage?.[scope] ?? payload.coverage?.[scope])) continue;
                const fact = factFor(item, scope, checkedAt, maxAgeMs, minConfidence);
                const key = canonical([fact.dimension, fact.snapshotId]);
                if (!groups.has(key)) groups.set(key, { key, snapshotId: fact.snapshotId, dimension: fact.dimension, at: fact.observedAt, facts: new Map() });
                const group = groups.get(key);
                group.at = group.at === null || fact.observedAt === null ? null : Math.max(group.at, fact.observedAt);
                if (!group.facts.has(scope)) group.facts.set(scope, []);
                group.facts.get(scope).push(fact);
            }
        }
        const ordered = [...groups.values()].sort((a, b) => (b.at ?? Infinity) - (a.at ?? Infinity) || a.key.localeCompare(b.key));
        const active = ordered[0] ?? null;
        if (active) {
            const activeFacts = [...active.facts.values()].flat();
            const ticks = new Set(activeFacts.map(row => row.worldTick).filter(value => value != null).map(String));
            if (ticks.size > 1) for (const fact of activeFacts) fact.reasons.push('snapshot_tick_conflict');
            const simultaneous = ordered.filter(group => group.at === active.at);
            for (const scope of request.requirements) {
                const tied = simultaneous.flatMap(group => group.facts.get(scope) ?? []);
                // Scope-specific comparison is completed at predicate level, so
                // unrelated fields (or other block positions) never conflict.
                const rows = active.facts.get(scope) ?? [];
                for (const row of rows) row.simultaneous = tied;
            }
        }
        selected.set(request.agentId, active);
    }
    return selected;
}

const rangeTruth = (value, criterion) => (criterion.min === undefined || value >= criterion.min) && (criterion.max === undefined || value <= criterion.max);
const unknown = (reason, details = {}) => ({ truth: 'unknown', reasons: [reason], ...details });
function itemDamage(item) {
    const candidates = [item.durabilityUsed, item.Damage, item.damage, item.nbt?.value?.Damage?.value].filter(value => value !== undefined && value !== null);
    if (!candidates.length || candidates.some(value => !finiteNumber(value) || value < 0) || new Set(candidates).size !== 1) return null;
    return candidates[0];
}
function predicateValue(criterion, value) {
    switch (criterion.type) {
    case 'inventory': {
        if (!Array.isArray(value)) return unknown('inventory_unknown');
        let count = 0;
        for (const item of value) {
            if (!record(item) || normalizedName(item.name ?? item.item ?? item.type) === null) return unknown('inventory_item_unknown');
            if (normalizedName(item.name ?? item.item ?? item.type) !== criterion.item) continue;
            if (!Number.isSafeInteger(item.count) || item.count < 0) return unknown('inventory_count_unknown');
            if (criterion.maxDamage !== undefined) {
                const damage = itemDamage(item);
                if (damage === null) return unknown('inventory_damage_unknown');
                if (damage > criterion.maxDamage) continue;
            }
            count += item.count;
            if (!Number.isSafeInteger(count)) return unknown('inventory_count_overflow');
        }
        return { truth: rangeTruth(count, criterion) ? 'true' : 'false', reasons: [], actual: count };
    }
    case 'position': {
        if (!record(value) || !['x', 'y', 'z'].every(key => finiteNumber(value[key]))) return unknown('position_unknown');
        const distance = Math.hypot(...['x', 'y', 'z'].map(key => value[key] - criterion.target[key]));
        return { truth: distance <= criterion.radius ? 'true' : 'false', reasons: [], actual: copy(value), distance };
    }
    case 'health': case 'food':
        return finiteNumber(value) && value >= 0 ? { truth: rangeTruth(value, criterion) ? 'true' : 'false', reasons: [], actual: value } : unknown(`${criterion.type}_unknown`);
    case 'block': {
        if (!Array.isArray(value)) return unknown('blocks_unknown');
        const atPosition = value.filter(item => record(item) && record(item.position) && ['x', 'y', 'z'].every(key => item.position[key] === criterion.position[key]));
        if (!atPosition.length) return unknown('block_position_not_observed');
        const names = [...new Set(atPosition.map(item => normalizedName(item.name ?? item.block)))];
        if (names.includes(null)) return unknown('block_name_unknown');
        if (names.length !== 1) return unknown('block_conflict');
        return { truth: names[0] === criterion.block ? 'true' : 'false', reasons: [], actual: names[0] };
    }
    default: return unknown('predicate_unsupported');
    }
}
function subjectResult(criterion, agentId, group) {
    const rows = group?.facts.get(scopeFor(criterion.type)) ?? [];
    const evidenceIds = [...new Set(rows.map(row => row.item.id))];
    const base = { agentId, evidenceIds, snapshotId: group?.snapshotId ?? null };
    if (!rows.length) return { ...base, ...unknown('required_evidence_missing') };
    const problems = [...new Set(rows.flatMap(row => row.reasons))];
    if (problems.length) return { ...base, truth: 'unknown', reasons: problems };
    if (group.dimension !== criterion.dimension) return { ...base, truth: 'false', reasons: ['dimension_mismatch'], actualDimension: group.dimension };
    const values = rows.map(row => predicateValue(criterion, row.value));
    const tied = [...new Set(rows.flatMap(row => row.simultaneous ?? rows))].filter(row => row.reasons.length === 0).map(row => ({ ...predicateValue(criterion, row.value), dimension: row.dimension }));
    const signatures = new Set(tied.map(value => canonical({ actual: value.actual ?? null, truth: value.truth, dimension: value.dimension })));
    if (signatures.size > 1) return { ...base, ...unknown('snapshot_fact_conflict') };
    if (values.some(value => value.truth === 'unknown')) return { ...base, truth: 'unknown', reasons: [...new Set(values.flatMap(value => value.reasons))] };
    const actual = values[0];
    return { ...base, ...actual, reasons: actual.truth === 'false' ? ['predicate_not_satisfied'] : [] };
}

/** Evaluates facts at checkedAt. Historical means retain this receipt, not a
 * freshness waiver: every later precondition/hold/root check needs fresh facts. */
export function evaluateCriteria({ criteria, participants, defaultSubject = null, evidence = [], runId, checkedAt,
    maxAgeMs = 5000, minConfidence = 0.5, mode = 'current' } = {}) {
    const members = normalizeParticipants(participants);
    const normalized = normalizeCriteria(criteria, { participants: members, defaultSubject });
    if (typeof runId !== 'string' || !runId) throw issue('INVALID_GOAL_EVALUATION', 'runId is required.');
    finite(checkedAt, 'checkedAt', { min: 0 }); finite(maxAgeMs, 'maxAgeMs', { min: 1 }); finite(minConfidence, 'minConfidence', { min: 0, max: 1 });
    if (!['current', 'historical', 'precondition', 'hold'].includes(mode)) throw issue('INVALID_GOAL_EVALUATION', 'Unknown criterion evaluation mode.');
    const items = Array.isArray(evidence) ? evidence : typeof evidence?.all === 'function' ? evidence.all() : [];
    const selected = selectFacts(normalized, members, items, { runId, checkedAt, maxAgeMs, minConfidence });
    const results = normalized.map(criterion => {
        // An aggregate's bounds apply to the sum, not to each member's count.
        const subjectCriterion = criterion.subject === 'aggregate' ? { ...criterion, min: undefined, max: undefined } : criterion;
        const subjects = participantsFor(criterion, members).map(agentId => subjectResult(subjectCriterion, agentId, selected.get(agentId)));
        let truth, reasons = [], actual;
        if (criterion.subject === 'any') truth = subjects.some(row => row.truth === 'true') ? 'true' : subjects.some(row => row.truth === 'unknown') ? 'unknown' : 'false';
        else if (criterion.subject === 'aggregate') {
            if (subjects.some(row => row.truth === 'unknown')) truth = 'unknown';
            else if (subjects.some(row => row.reasons.includes('dimension_mismatch'))) truth = 'false';
            else {
                actual = subjects.reduce((sum, row) => sum + row.actual, 0);
                truth = rangeTruth(actual, criterion) ? 'true' : 'false';
            }
        } else truth = subjects.some(row => row.truth === 'false') ? 'false' : subjects.some(row => row.truth === 'unknown') ? 'unknown' : 'true';
        if (truth !== 'true') reasons = [...new Set(subjects.flatMap(row => row.reasons))];
        if (truth === 'false' && !reasons.length) reasons.push('predicate_not_satisfied');
        return { id: criterion.id, type: criterion.type, subject: criterion.subject, dimension: criterion.dimension, truth, passed: truth === 'true', reasons,
            ...(actual !== undefined ? { actual } : {}), subjects, evidenceIds: [...new Set(subjects.flatMap(row => row.evidenceIds))] };
    });
    const truth = results.some(row => row.truth === 'false') ? 'false' : results.some(row => row.truth === 'unknown') ? 'unknown' : 'true';
    const reasons = [...new Set(results.flatMap(row => row.reasons))];
    return freeze({ verified: truth === 'true', passed: truth === 'true', status: truth === 'true' ? 'verified' : truth === 'false' ? 'unverified' : 'inconclusive', truth,
        checkedAt, mode, criteria: results, evidenceIds: [...new Set(results.flatMap(row => row.evidenceIds))], reasons });
}

export class PredicateRegistry {
    normalize(criteria, options = {}) { return normalizeCriteria(Array.isArray(criteria) ? criteria : [criteria], options); }
    evaluate(input) { return evaluateCriteria(input); }
    requirements(criteria, options) { return criterionRequirements(criteria, options); }
}
