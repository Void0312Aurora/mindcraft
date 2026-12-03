const clone = value => value === undefined ? undefined : structuredClone(value);
export function goalIdentity(input, fallback = null) {
    const id = typeof input === 'string' ? input : input?.id ?? input?.goalId ?? fallback;
    if (typeof id !== 'string' || !id.trim() || id.length > 256) throw new TypeError('An explicit host-opened goal ID is required.');
    return id.trim();
}
// A controller never creates, derives or rewrites root predicates. The host owns
// GoalRegistry validation and freezes the original contract before run().
export function normalizeGoalContract(input, { goalId = null } = {}) {
    const id = goalIdentity(input, goalId);
    return typeof input === 'object' && input !== null ? { ...clone(input), id } : { id };
}
export function normalizeGoalOptions(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('goal controller options must be an object.');
    const integer = (value, field, fallback, max, min = 1) => { const result = value ?? fallback; if (!Number.isSafeInteger(result) || result < min || result > max) throw new TypeError(`${field} must be an integer in [${min}, ${max}].`); return result; };
    const beliefDetail = input.beliefDetail ?? 'summary';
    if (!['summary', 'full'].includes(beliefDetail)) throw new TypeError('beliefDetail must be summary or full.');
    return {
        maxDecisions: integer(input.maxDecisions, 'maxDecisions', 64, 1000),
        maxDurationMs: integer(input.maxDurationMs, 'maxDurationMs', 600000, 3600000),
        modelTimeoutMs: integer(input.modelTimeoutMs, 'modelTimeoutMs', 60000, 300000),
        toolTimeoutMs: integer(input.toolTimeoutMs, 'toolTimeoutMs', 15000, 60000),
        actionTimeoutMs: integer(input.actionTimeoutMs, 'actionTimeoutMs', 30000, 180000),
        maxWaitMs: integer(input.maxWaitMs, 'maxWaitMs', 30000, 60000, 0),
        maxTotalTokens: integer(input.maxTotalTokens, 'maxTotalTokens', 500000, 10000000),
        historyLimit: integer(input.historyLimit, 'historyLimit', 16, 64),
        maxTaskRows: integer(input.maxTaskRows, 'maxTaskRows', 256, 4096),
        maxInboxMessages: integer(input.maxInboxMessages, 'maxInboxMessages', 64, 256),
        maxTerrainCells: integer(input.maxTerrainCells, 'maxTerrainCells', 256, 1024),
        maxNoteCharacters: integer(input.maxNoteCharacters, 'maxNoteCharacters', 4096, 16384),
        beliefDetail,
    };
}
