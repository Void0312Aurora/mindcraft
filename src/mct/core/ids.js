import { ContractError, text } from './base.js';

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/;
let sequence = 0;

export const ID_PATTERN_SOURCE = ID_PATTERN.source;

export function isId(value) {
    return typeof value === 'string' && ID_PATTERN.test(value);
}

export function validateId(value, field = 'id') {
    const id = text(value, field, { required: true, max: 128 });
    if (!ID_PATTERN.test(id)) {
        throw new ContractError('INVALID_ID', `${field} must match ${ID_PATTERN_SOURCE}.`, { path: field, value });
    }
    return id;
}

export function assertId(value, field = 'id') {
    return validateId(value, field);
}

// The generated form is intentionally deterministic within one module instance.
// Hosts that need reproducible IDs can pass an explicit suffix.
export function createId(prefix = 'id', suffix = null) {
    const cleanPrefix = validateId(String(prefix), 'prefix');
    const cleanSuffix = suffix === null || suffix === undefined ? String(++sequence) : text(String(suffix), 'suffix', { required: true, max: 96 });
    const candidate = `${cleanPrefix}:${cleanSuffix}`;
    return validateId(candidate, 'id');
}

export const ID_FIELDS = Object.freeze(['id', 'sourceId', 'subjectId', 'intentId', 'planId', 'taskId', 'actionId', 'targetId', 'eventId']);
