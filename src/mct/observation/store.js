// Pure in-memory observation log. No host, clock, network, or persistence dependencies.

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
    if (Array.isArray(value)) return value.map(clone);
    if (isRecord(value)) {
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

function requiredText(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${field} must be a non-empty string`);
    return value.trim();
}

function boundedNumber(value, field, { min = 0, max = 1, fallback = null } = {}) {
    if (value === undefined || value === null) return fallback;
    const result = Number(value);
    if (!Number.isFinite(result) || result < min || result > max) throw new TypeError(`${field} must be a finite number in [${min}, ${max}]`);
    return result;
}

function normalizeEvent(input, sequence) {
    if (!isRecord(input)) throw new TypeError('observation event must be an object');
    const type = requiredText(input.type ?? input.kind ?? 'observation', 'event.type');
    const runId = input.runId ?? input.run_id ?? null;
    const id = input.id === undefined || input.id === null
        ? (runId ? `${runId}:${sequence}` : `observation-${sequence}`)
        : requiredText(String(input.id), 'event.id');
    const at = input.observedAt ?? input.observed_at ?? input.at ?? input.timestamp ?? null;
    if (at !== null && at !== undefined && typeof at !== 'string' && (!Number.isFinite(Number(at)) || Number(at) < 0)) {
        throw new TypeError('event.observedAt must be an ISO string or non-negative number');
    }
    const parentIds = Array.isArray(input.parentIds ?? input.parent_ids) ? [...(input.parentIds ?? input.parent_ids)].map(String) : [];
    const payload = clone(input.payload ?? input.data ?? input.value ?? {});
    const subject = input.subject ?? input.subjectId ?? input.subject_id ?? null;
    const event = {
        id,
        runId,
        agentId: input.agentId ?? input.agent_id ?? null,
        type,
        kind: type,
        sequence,
        observedAt: at,
        at,
        worldTick: input.worldTick ?? input.world_tick ?? null,
        source: input.source === undefined || input.source === null ? null : (typeof input.source === 'object' ? clone(input.source) : String(input.source)),
        subject: subject === null || subject === undefined ? null : String(subject),
        subjectId: subject === null || subject === undefined ? null : String(subject),
        key: input.key ?? input.predicate ?? null,
        predicate: input.predicate ?? input.key ?? null,
        payload,
        data: clone(input.data ?? payload),
        value: clone(input.value),
        parentIds,
        freshnessMs: input.freshnessMs ?? input.freshness_ms ?? null,
        confidence: boundedNumber(input.confidence, 'event.confidence'),
        freshness: boundedNumber(input.freshness, 'event.freshness'),
        metadata: clone(input.metadata ?? {}),
    };
    return freeze(event);
}

export class ObservationStore {
    #events = [];
    #ids = new Set();
    #nextSequence = 0;

    append(event) {
        const candidate = normalizeEvent(event, this.#nextSequence);
        if (this.#ids.has(candidate.id)) throw new Error(`duplicate observation id: ${candidate.id}`);
        this.#events.push(candidate);
        this.#ids.add(candidate.id);
        this.#nextSequence += 1;
        return clone(candidate);
    }

    appendMany(events) {
        if (!Array.isArray(events)) throw new TypeError('events must be an array');
        return events.map(event => this.append(event));
    }

    add(event) {
        return this.append(event);
    }

    get(id) {
        const event = this.#events.find(item => item.id === id);
        return event ? clone(event) : null;
    }

    all() {
        return this.#events.map(clone);
    }

    events() {
        return this.all();
    }

    query(predicate = () => true) {
        if (typeof predicate !== 'function') throw new TypeError('predicate must be a function');
        return this.#events.filter(predicate).map(clone);
    }

    latest({ subject = null, key = null, type = null } = {}) {
        for (let index = this.#events.length - 1; index >= 0; index -= 1) {
            const event = this.#events[index];
            if (subject !== null && event.subject !== subject) continue;
            if (key !== null && event.key !== key) continue;
            if (type !== null && event.type !== type) continue;
            return clone(event);
        }
        return null;
    }

    get size() {
        return this.#events.length;
    }

    snapshot() {
        return Object.freeze({ size: this.size, nextSequence: this.#nextSequence, events: Object.freeze(this.#events.map(clone)) });
    }

    assertInvariants() {
        const ids = new Set();
        for (let index = 0; index < this.#events.length; index += 1) {
            const event = this.#events[index];
            if (event.sequence !== index) throw new Error(`observation sequence invariant failed at ${index}`);
            if (ids.has(event.id)) throw new Error(`observation id invariant failed: ${event.id}`);
            if (event.parentIds.includes(event.id)) throw new Error(`observation parent self-reference invariant failed: ${event.id}`);
            if (new Set(event.parentIds).size !== event.parentIds.length) throw new Error(`observation parent uniqueness invariant failed: ${event.id}`);
            ids.add(event.id);
        }
        if (this.#nextSequence !== this.#events.length) throw new Error('observation nextSequence invariant failed');
        return true;
    }

    verifyInvariants() {
        return this.assertInvariants();
    }
}

export function createObservationStore(options) {
    return new ObservationStore(options);
}

export default ObservationStore;
