import {
    TransportHostError,
    asHostError,
    clone,
    fail,
    finiteInteger,
    nowMs,
    ok,
    optionalId,
    stableId,
} from './common.js';

function normalizeEvent(input, runId, sequence, now) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new TransportHostError('INVALID_INPUT', 'event must be an object.');
    }
    const eventRunId = input.runId ?? input.run_id ?? runId;
    if (eventRunId !== runId) {
        throw new TransportHostError('CONFLICT', `Event belongs to run ${eventRunId}, not ${runId}.`, { expectedRunId: runId, actualRunId: eventRunId });
    }
    const id = stableId(input.id ?? `event:${runId}:${sequence}`, 'event.id');
    return {
        id,
        runId,
        sequence,
        type: String(input.type ?? input.kind ?? 'runtime.unknown'),
        kind: String(input.kind ?? input.type ?? 'runtime.unknown'),
        at: input.at ?? input.timestamp ?? nowMs(now),
        source: String(input.source ?? 'mct.transport-host'),
        payload: clone(input.payload ?? {}),
        parentIds: Array.isArray(input.parentIds ?? input.parent_ids)
            ? [...(input.parentIds ?? input.parent_ids)].filter(Boolean).map(String)
            : [],
        causationId: optionalId(input.causationId ?? input.causation_id, 'causationId'),
        correlationId: optionalId(input.correlationId ?? input.correlation_id, 'correlationId'),
        revision: input.revision ?? null,
        metadata: clone(input.metadata ?? {}),
    };
}

/** Append-only event projection and bounded run-scoped snapshot host. */
export class EventSnapshotHost {
    constructor({ runId = 'run:transport-smoke', now = () => Date.now(), maxEvents = 2000, maxPayloadBytes = 128 * 1024, status = 'created' } = {}) {
        this.runId = stableId(runId, 'runId');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.now = now;
        this.maxEvents = finiteInteger(maxEvents, 'maxEvents', { min: 1, defaultValue: 2000 });
        this.maxPayloadBytes = finiteInteger(maxPayloadBytes, 'maxPayloadBytes', { min: 1024, defaultValue: 128 * 1024 });
        this.status = String(status);
        this.sequence = 0;
        this.events = [];
        this.byId = new Map();
        this.listeners = new Set();
    }

    setStatus(status) {
        this.status = String(status);
        return this.status;
    }

    _checkRun(runId) {
        if (runId !== undefined && runId !== null && runId !== this.runId) {
            throw new TransportHostError('CONFLICT', `Snapshot belongs to run ${runId}, not ${this.runId}.`, { expectedRunId: this.runId, actualRunId: runId });
        }
    }

    _bounded(event) {
        const encoded = JSON.stringify(event.payload ?? {});
        if (encoded.length <= this.maxPayloadBytes) return event;
        throw new TransportHostError('INVALID_INPUT', `Event payload exceeds ${this.maxPayloadBytes} bytes.`, { eventId: event.id, maxPayloadBytes: this.maxPayloadBytes });
    }

    publish(input, context = {}) {
        try {
            const candidateId = input?.id ?? null;
            if (candidateId && this.byId.has(candidateId)) {
                const existing = this.byId.get(candidateId);
                const comparable = { ...clone(input), runId: this.runId };
                if (JSON.stringify({ ...existing, sequence: undefined }) === JSON.stringify({ ...comparable, sequence: undefined })) {
                    return ok({ accepted: true, duplicate: true, sequence: existing.sequence, event: existing }, { runId: this.runId, requestId: context.requestId, revision: context.revision, parentIds: existing.parentIds });
                }
                throw new TransportHostError('DUPLICATE', `Event ${candidateId} already exists with different payload.`, { eventId: candidateId, sequence: existing.sequence });
            }
            const event = this._bounded(normalizeEvent(input, this.runId, this.sequence + 1, this.now));
            this.sequence = event.sequence;
            this.events.push(event);
            this.byId.set(event.id, event);
            while (this.events.length > this.maxEvents) {
                const removed = this.events.shift();
                this.byId.delete(removed.id);
            }
            const output = { accepted: true, duplicate: false, sequence: event.sequence, event: clone(event) };
            for (const listener of [...this.listeners]) {
                try { listener(clone(event)); } catch { /* a projection subscriber cannot break the host */ }
            }
            return ok(output, { runId: this.runId, requestId: context.requestId, revision: event.revision, parentIds: event.parentIds });
        } catch (error) {
            return fail(asHostError(error), { runId: this.runId, requestId: context.requestId, revision: context.revision });
        }
    }

    publishBatch(events, context = {}) {
        if (!Array.isArray(events)) return fail(new TransportHostError('INVALID_INPUT', 'events must be an array.'), { runId: this.runId, requestId: context.requestId });
        const results = [];
        for (const event of events) {
            const result = this.publish(event, context);
            results.push(result);
            if (!result.ok) return result;
        }
        return ok(results.map(result => result.value), { runId: this.runId, requestId: context.requestId });
    }

    snapshot({ runId = this.runId, after = 0, limit = 2000, types = null } = {}) {
        this._checkRun(runId);
        const start = finiteInteger(after, 'after', { min: 0, defaultValue: 0 });
        const count = finiteInteger(limit, 'limit', { min: 1, defaultValue: 2000 });
        const typeFilter = types === null || types === undefined ? null : new Set(Array.isArray(types) ? types.map(String) : [String(types)]);
        const firstSequence = this.events[0]?.sequence ?? this.sequence + 1;
        const reset = start > 0 && start < firstSequence - 1;
        const effectiveAfter = reset ? firstSequence - 1 : start;
        const selected = this.events
            .filter(event => event.sequence > effectiveAfter)
            .filter(event => !typeFilter || typeFilter.has(event.type) || typeFilter.has(event.kind))
            .slice(0, count)
            .map(clone);
        const last = selected.at(-1)?.sequence ?? effectiveAfter;
        return {
            schema_version: 'mct-runtime/v1',
            run_id: this.runId,
            status: this.status,
            sequence: this.sequence,
            first_sequence: firstSequence,
            next_sequence: last < this.sequence ? last + 1 : null,
            reset,
            dropped_events: Math.max(0, firstSequence - start - 1),
            events: selected,
        };
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    close() {
        this.listeners.clear();
        return { flushed: true, runId: this.runId, sequence: this.sequence };
    }

    eventLog() { return this.events.map(clone); }
}

export default EventSnapshotHost;
