import { ContractError, copy, ensureRecord, finiteNumber, isContract, list, optionalText, record, text, timestamp } from './base.js';
import { createId, validateId } from './ids.js';

export const EVENT_TYPES = Object.freeze([
    'observation.recorded',
    'belief.updated',
    'decision.made',
    'intent.created',
    'plan.created',
    'task.created',
    'task.state_changed',
    'action.started',
    'action.completed',
    'action.failed',
    'evidence.recorded',
    'verification.completed',
]);

function eventType(value) {
    return text(value, 'type', { required: true, max: 160 });
}

export function validateEvent(input = {}) {
    ensureRecord(input, 'event');
    const type = eventType(input.type ?? input.kind);
    const parentIds = list(input.parentIds ?? input.parent_ids, 'parentIds', {
        item: (value, field) => validateId(value, field),
        unique: true,
    });
    const result = {
        id: input.id === undefined || input.id === null ? createId('event') : validateId(input.id, 'id'),
        type,
        // kind is retained as a wire-friendly alias used by existing telemetry.
        kind: type,
        at: timestamp(input.at ?? input.timestamp, 'at'),
        source: optionalText(input.source, 'source', { max: 256 }),
        payload: copy(input.payload ?? {}),
        parentIds,
        causationId: input.causationId === undefined || input.causationId === null ? null : validateId(input.causationId, 'causationId'),
        correlationId: input.correlationId === undefined || input.correlationId === null ? null : validateId(input.correlationId, 'correlationId'),
        sequence: finiteNumber(input.sequence, 'sequence', { integer: true, min: 0, defaultValue: null }),
        metadata: record(input.metadata, 'metadata'),
    };
    return result;
}

export function createEvent(typeOrInput, payload = {}, metadata = {}) {
    if (typeof typeOrInput === 'string') return validateEvent({ type: typeOrInput, payload, ...metadata });
    if (arguments.length > 1) throw new ContractError('INVALID', 'createEvent accepts either an event object or type, payload, metadata.');
    return validateEvent(typeOrInput);
}

export const assertEvent = validateEvent;
export const isEvent = value => isContract(value, validateEvent);

export function eventTypeOf(value) {
    return validateEvent(value).type;
}
