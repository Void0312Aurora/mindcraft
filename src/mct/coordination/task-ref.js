// Canonical identity for every coordination operation. IDs are not delimiter encoded.
export function taskRef(input, runId = null, { taskRequired = true } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new TypeError('A structured task reference is required.'), { code: 'TASK_REF_REQUIRED' });
    const ref = { runId: input.runId ?? runId, planId: input.planId, ...(taskRequired ? { taskId: input.taskId } : {}) };
    for (const [field, value] of Object.entries(ref)) {
        if (typeof value !== 'string' || !value.trim()) throw Object.assign(new TypeError(`${field} is required.`), { code: 'TASK_REF_REQUIRED', field });
    }
    if (runId && ref.runId !== runId) throw Object.assign(new Error('Reference belongs to another run.'), { code: 'RUN_MISMATCH' });
    return Object.freeze(ref);
}
export const taskRefKey = ref => JSON.stringify([ref.runId, ref.planId, ref.taskId]);
export function requireCoordinationResult(result) {
    if (!result || result.ok !== true) throw Object.assign(new Error(result?.error?.message ?? 'Coordination request failed.'), result?.error ?? { code: 'COORDINATION_FAILED' });
    return result.value;
}
