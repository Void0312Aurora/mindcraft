const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function clone(value) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(clone);
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = clone(item);
    return result;
}

export function text(value) {
    return typeof value === 'string' ? value.trim() : '';
}

export function stableId(value, field = 'id') {
    const result = text(value);
    if (!result || !ID_PATTERN.test(result)) {
        throw new TransportHostError('INVALID_INPUT', `${field} must be a stable non-empty identifier.`, { field });
    }
    return result;
}

export function optionalId(value, field = 'id') {
    return value === undefined || value === null ? null : stableId(value, field);
}

export function finiteInteger(value, field, { min = 0, defaultValue = null } = {}) {
    if (value === undefined || value === null) return defaultValue;
    const result = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(result) || result < min) {
        throw new TransportHostError('INVALID_INPUT', `${field} must be a safe integer >= ${min}.`, { field, value });
    }
    return result;
}

export function arrayOfStrings(value, field, { allowEmpty = true } = {}) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
        throw new TransportHostError('INVALID_INPUT', `${field} must be an array of strings.`, { field });
    }
    return [...new Set(value.map((item, index) => stableId(item, `${field}[${index}]`)))];
}

export class TransportHostError extends Error {
    constructor(code, message, details = {}, { retryable = false } = {}) {
        super(message);
        this.name = 'TransportHostError';
        this.code = code;
        this.retryable = Boolean(retryable);
        this.details = clone(details);
        Object.assign(this, this.details);
    }
}

export function asHostError(error, fallbackCode = 'INTERNAL') {
    if (error instanceof TransportHostError) return error;
    const code = typeof error?.code === 'string' ? error.code : fallbackCode;
    const retryable = ['UNAVAILABLE', 'TIMEOUT', 'LEASE_EXPIRED'].includes(code);
    return new TransportHostError(code, error?.message || String(error), {}, { retryable });
}

export function meta({ requestId, runId, revision = null, generation = null, parentIds = [], producedAt = Date.now() } = {}) {
    return {
        requestId: requestId ?? null,
        runId: runId ?? null,
        revision: revision ?? null,
        generation: generation ?? null,
        producedAt,
        parentIds: Array.isArray(parentIds) ? parentIds.filter(Boolean).map(String) : [],
    };
}

export function ok(value, context = {}) {
    return { ok: true, value: clone(value), meta: meta(context) };
}

export function fail(error, context = {}) {
    const normalized = asHostError(error);
    return {
        ok: false,
        error: {
            code: normalized.code,
            message: normalized.message,
            retryable: normalized.retryable,
            details: clone(normalized.details ?? {}),
        },
        meta: meta(context),
    };
}

export function expectRecord(value, field = 'input') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TransportHostError('INVALID_INPUT', `${field} must be an object.`, { field });
    }
    return value;
}

export function nowMs(now) {
    const value = typeof now === 'function' ? now() : now;
    return Number.isFinite(Number(value)) ? Number(value) : Date.now();
}

export const ERROR_CODES = Object.freeze([
    'INVALID_INPUT', 'NOT_FOUND', 'FORBIDDEN', 'CONFLICT', 'REVISION_CONFLICT',
    'STALE_RESULT', 'DUPLICATE', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED', 'PAUSED',
    'LEASE_EXPIRED', 'LEASE_MISMATCH', 'PRECONDITION_FAILED', 'INTERNAL',
]);
