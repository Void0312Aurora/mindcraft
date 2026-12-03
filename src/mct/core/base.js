// Runtime-neutral primitives shared by the MCT domain contracts.
// This module deliberately depends on no host, game, clock, or persistence API.

export class ContractError extends TypeError {
    constructor(code, message, { path = null, value = undefined } = {}) {
        super(message);
        this.name = 'ContractError';
        this.code = code;
        if (path !== null) this.path = path;
        if (value !== undefined) this.value = value;
    }
}

export const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);

export function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A small clone implementation keeps contracts independent of structuredClone,
// which is not available in every JavaScript host.
export function copy(value) {
    if (Array.isArray(value)) return value.map(copy);
    if (isRecord(value)) {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = copy(item);
        return result;
    }
    return value;
}

export function text(value, field, { required = false, max = 256 } = {}) {
    const result = typeof value === 'string' ? value.trim() : '';
    if (required && !result) throw new ContractError('REQUIRED', `${field} must be a non-empty string.`, { path: field });
    if (result.length > max) throw new ContractError('INVALID', `${field} exceeds ${max} characters.`, { path: field });
    return result;
}

export function optionalText(value, field, options = {}) {
    if (value === undefined || value === null) return null;
    return text(value, field, options);
}

export function finiteNumber(value, field, { integer = false, min = -Infinity, max = Infinity, defaultValue = null } = {}) {
    if (value === undefined || value === null) return defaultValue;
    const result = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(result) || (integer && !Number.isSafeInteger(result)) || result < min || result > max) {
        throw new ContractError('INVALID', `${field} must be a finite ${integer ? 'safe integer' : 'number'} in [${min}, ${max}].`, { path: field, value });
    }
    return result;
}

export function confidence(value, field = 'confidence', defaultValue = null) {
    return finiteNumber(value, field, { min: 0, max: 1, defaultValue });
}

export function timestamp(value, field = 'at', defaultValue = null) {
    if (value === undefined || value === null) return defaultValue;
    if (typeof value === 'string') {
        const result = value.trim();
        if (!result) throw new ContractError('INVALID', `${field} must be a timestamp.`, { path: field });
        return result;
    }
    return finiteNumber(value, field, { min: 0 });
}

export function list(value, field, { item = null, defaultValue = [], unique = false } = {}) {
    if (value === undefined || value === null) return [...defaultValue];
    if (!Array.isArray(value)) throw new ContractError('INVALID', `${field} must be an array.`, { path: field });
    const values = value.map((entry, index) => item ? item(entry, `${field}[${index}]`) : copy(entry));
    if (!unique) return values;
    return [...new Map(values.map(entry => [typeof entry === 'string' ? entry : JSON.stringify(entry), entry])).values()];
}

export function record(value, field, defaultValue = {}) {
    if (value === undefined || value === null) return copy(defaultValue);
    if (!isRecord(value)) throw new ContractError('INVALID', `${field} must be an object.`, { path: field });
    return copy(value);
}

export function ensureRecord(value, name) {
    if (!isRecord(value)) throw new ContractError('INVALID', `${name} must be an object.`, { path: name });
    return value;
}

export function validateContract(value, validator, name) {
    try {
        return validator(value);
    } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError('INVALID', `${name} is invalid: ${error.message}`);
    }
}

export function assertContract(value, validator, name) {
    return validateContract(value, validator, name);
}

export function isContract(value, validator) {
    try {
        validator(value);
        return true;
    } catch {
        return false;
    }
}
