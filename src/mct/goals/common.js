// Goals are finite, serializable facts; no executable predicates cross this boundary.
export const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
export const issue = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });
export function copy(value) {
    if (Array.isArray(value)) return value.map(copy);
    if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, copy(child)]));
    return value;
}
export function freeze(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
    return value;
}
export function jsonValue(value, path = 'value', depth = 0) {
    if (depth > 24) throw issue('INVALID_GOAL_CONTRACT', `${path} exceeds the declaration depth limit.`);
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (Array.isArray(value)) { if (value.length > 1024) throw issue('INVALID_GOAL_CONTRACT', `${path} is too large.`); value.forEach((child, i) => jsonValue(child, `${path}[${i}]`, depth + 1)); return; }
    if (record(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        if (Object.getOwnPropertySymbols(value).length || Object.keys(value).length > 128) throw issue('INVALID_GOAL_CONTRACT', `${path} must be a bounded JSON object.`);
        for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !own(descriptor, 'value')) throw issue('INVALID_GOAL_CONTRACT', `${path} must contain data properties only.`);
            jsonValue(descriptor.value, `${path}.${key}`, depth + 1);
        }
        return;
    }
    throw issue('INVALID_GOAL_CONTRACT', `${path} must contain finite JSON data only.`);
}
export function text(value, path, max = 256) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw issue('INVALID_GOAL_CONTRACT', `${path} must be a non-empty bounded string.`);
    return value.trim();
}
export function exactKeys(value, allowed, path) {
    if (!record(value)) throw issue('INVALID_GOAL_CONTRACT', `${path} must be an object.`);
    for (const key of Object.keys(value)) if (!allowed.includes(key)) throw issue('INVALID_GOAL_CONTRACT', `${path}.${key} is not a declarative field.`);
}
export function finite(value, path, { min = -Infinity, max = Infinity, integer = false } = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isSafeInteger(value)) throw issue('INVALID_GOAL_CONTRACT', `${path} is outside its numeric bounds.`);
    return value;
}
export function vector(value, path) {
    exactKeys(value, ['x', 'y', 'z'], path);
    return Object.fromEntries(['x', 'y', 'z'].map(key => [key, finite(value[key], `${path}.${key}`, { min: -30000000, max: 30000000 })]));
}
export function normalizeParticipants(values) {
    if (!Array.isArray(values) || values.length < 1 || values.length > 32) throw issue('INVALID_GOAL_CONTRACT', 'participants must have 1..32 members.');
    const participants = values.map((value, index) => text(value, `participants[${index}]`));
    if (new Set(participants).size !== participants.length || participants.some(value => ['each', 'any', 'aggregate'].includes(value))) throw issue('INVALID_GOAL_CONTRACT', 'participants must be unique, concrete subjects.');
    return participants;
}
export function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (record(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    return JSON.stringify(value);
}
export function aborted(signal) {
    if (signal?.aborted) throw issue('ABORT_ERR', 'Goal verification was cancelled.', { name: 'AbortError' });
}
