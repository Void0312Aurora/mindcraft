// Canonical evidence/task addressing. Values are not authentication assertions.
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const evidencePayload = item => {
    const value = item?.payload ?? item?.data ?? item?.value;
    return record(value) ? value : {};
};
const present = value => value !== null && value !== undefined && value !== '';
const text = value => present(value) ? String(value) : null;

export function referenceValues(item, field) {
    const payloads = [item?.payload, item?.data, item?.value].filter(record);
    const snake = field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
    const locations = [item?.taskRef, item, ...payloads.flatMap(value => [value.taskRef, value]), item?.metadata?.taskRef, item?.metadata];
    const values = locations.flatMap(value => record(value) ? [value[field], value[snake]] : []).filter(present).map(String);
    // Old records address a task by subject alone. Never treat the world player
    // subject as an additional task ID when an explicit task address exists.
    if (field === 'taskId' && values.length === 0) {
        const subject = item?.subjectId ?? item?.subject;
        if (present(subject)) values.push(String(subject));
    }
    return [...new Set(values)];
}

export function taskReference(item = {}, fallback = {}) {
    const result = {};
    for (const field of ['runId', 'planId', 'taskId']) {
        result[field] = referenceValues(item, field)[0] ?? text(fallback[field]);
    }
    return result;
}

export function matchesTaskReference(item, reference) {
    if (Array.isArray(item?.referenceConflicts) && item.referenceConflicts.length) return false;
    return ['runId', 'planId', 'taskId'].every(field => {
        const values = referenceValues(item, field);
        if (values.length > 1) return false;
        if (!present(reference?.[field])) return true;
        return values.length === 1 && values[0] === String(reference[field]);
    });
}

export function referenceKey(reference) {
    return JSON.stringify(['runId', 'planId', 'taskId'].map(field => text(reference?.[field])));
}
