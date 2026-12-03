// Deterministic reduction of append-only observations into immutable beliefs.

function clone(value) {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
}

function freeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
    for (const child of Object.values(value)) freeze(child);
    return Object.freeze(value);
}

function numberOr(value, fallback) {
    const result = Number(value);
    return Number.isFinite(result) ? result : fallback;
}

function eventTime(event) {
    const value = event?.observedAt ?? event?.at ?? event?.timestamp;
    if (typeof value === 'number') return value;
    const parsed = Date.parse(value ?? '');
    return Number.isFinite(parsed) ? parsed : null;
}

function eventValue(event) {
    if (event && Object.prototype.hasOwnProperty.call(event, 'value') && event.value !== undefined) return event.value;
    if (event && Object.prototype.hasOwnProperty.call(event, 'payload')) return event.payload;
    return event?.data;
}

function beliefKey(event) {
    const subject = event.subject ?? event.subjectId ?? event.subject_id ?? event.payload?.subject ?? event.payload?.subjectId ?? '';
    const predicate = event.predicate ?? event.key ?? event.payload?.predicate ?? event.payload?.key ?? event.type ?? event.kind ?? 'observation';
    return subject ? `${subject}:${predicate}` : String(predicate);
}

function sameValue(left, right) {
    try {
        return JSON.stringify(left) === JSON.stringify(right);
    } catch {
        return left === right;
    }
}

export class BeliefReducer {
    constructor({ freshnessTtlMs = 30000, now = () => Date.now(), minimumConfidence = 0 } = {}) {
        this.freshnessTtlMs = freshnessTtlMs;
        this.now = now;
        this.minimumConfidence = minimumConfidence;
    }

    reduce(input = []) {
        const events = Array.isArray(input) ? input : (typeof input.all === 'function' ? input.all() : []);
        const current = numberOr(this.now(), Date.now());
        const beliefs = new Map();
        for (const event of events) {
            if (!event || typeof event !== 'object') continue;
            const key = beliefKey(event);
            const observedAt = eventTime(event);
            const explicitFreshnessMs = Number(event.freshnessMs ?? event.freshness_ms);
            const ageMs = Number.isFinite(explicitFreshnessMs)
                ? Math.max(0, explicitFreshnessMs)
                : (observedAt === null ? null : Math.max(0, current - observedAt));
            const freshness = event.freshness === null || event.freshness === undefined
                ? (ageMs === null ? null : Math.max(0, Math.min(1, 1 - ageMs / this.freshnessTtlMs)))
                : numberOr(event.freshness, null);
            const confidence = event.confidence === null || event.confidence === undefined ? null : numberOr(event.confidence, null);
            const accepted = (confidence === null || confidence >= this.minimumConfidence)
                && (freshness === null || freshness > 0);
            const prior = beliefs.get(key);
            if (prior && prior.sequence > (event.sequence ?? -1)) continue;
            const conflicts = prior && !sameValue(prior.value, eventValue(event))
                ? [...prior.conflicts, prior.sourceObservationIds[prior.sourceObservationIds.length - 1], event.id].filter(Boolean)
                : (prior?.conflicts ?? []);
            const status = !accepted ? (freshness !== null && freshness <= 0 ? 'stale' : 'unknown')
                : (conflicts.length ? 'contradicted' : 'current');
            beliefs.set(key, {
                id: `${key}:${event.id ?? event.sequence ?? 'latest'}`,
                key,
                subject: event.subject ?? event.subjectId ?? event.payload?.subject ?? null,
                predicate: event.predicate ?? event.key ?? event.type ?? event.kind ?? key,
                name: event.key ?? event.payload?.key ?? key,
                value: clone(eventValue(event)),
                sourceObservationIds: [...(prior?.sourceObservationIds ?? []), event.id].filter(Boolean),
                sourceEventId: event.id ?? null,
                sequence: event.sequence ?? null,
                observedAt: event.observedAt ?? event.at ?? null,
                validUntil: ageMs === null ? null : current + Math.max(0, this.freshnessTtlMs - ageMs),
                ageMs,
                freshness,
                freshnessMs: ageMs,
                confidence,
                accepted,
                status,
                conflicts,
            });
        }
        const result = {};
        for (const [key, belief] of beliefs) result[key] = freeze(belief);
        return freeze(result);
    }

    reduceList(input = []) {
        return Object.values(this.reduce(input));
    }

    latest(input, key) {
        return this.reduce(input)[key] ?? null;
    }
}

export function reduceBeliefs(input, options) {
    return new BeliefReducer(options).reduce(input);
}

export default BeliefReducer;
