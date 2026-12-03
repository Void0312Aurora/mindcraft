// Read-only test diagnostics. These facts never enter the controller or verifier.
export function entityValue(raw, agentId) {
    const prefix = `${agentId} has the following entity data:`;
    if (typeof raw !== 'string' || !raw.startsWith(prefix)) throw new Error('Unexpected independent entity evidence prefix.');
    return raw.slice(prefix.length).trim();
}
export function serverPosition(raw, agentId) {
    const number = '([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?)[dD]';
    const match = entityValue(raw, agentId).match(new RegExp(`^\\[\\s*${number}\\s*,\\s*${number}\\s*,\\s*${number}\\s*\\]$`));
    if (!match) throw new Error('Independent Pos is not a complete three-double vector.');
    const point = Object.fromEntries(['x', 'y', 'z'].map((key, index) => [key, Number(match[index + 1])]));
    if (!Object.values(point).every(Number.isFinite)) throw new Error('Independent Pos contains unknown values.');
    return point;
}
export function serverHealth(raw, agentId) {
    const value = entityValue(raw, agentId);
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fF]$/.test(value)) throw new Error('Independent Health is not a complete float.');
    const result = Number(value.slice(0, -1));
    if (!Number.isFinite(result)) throw new Error('Independent Health is unknown.');
    return result;
}
export function serverDimension(raw, agentId) {
    const value = JSON.parse(entityValue(raw, agentId));
    if (typeof value !== 'string' || !/^(?:minecraft:)?[a-z0-9_./-]+$/.test(value)) throw new Error('Independent Dimension is unknown.');
    return value.replace(/^minecraft:/, '');
}
export const distance = (a, b) => a && b ? Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) : null;
export const horizontal = (a, b) => a && b ? Math.hypot(a.x - b.x, a.z - b.z) : null;
export function trajectoryMetrics(samples, agentId, target, initial) {
    const rows = samples.map(sample => ({ at: sample.at, ...(sample.agents[agentId] ?? {}) }));
    let previous = null, sampledLength = 0, maxGapMs = 0, validSamples = 0, minDistance = null;
    for (const row of rows) {
        if (!row.position || !Object.values(row.position).every(Number.isFinite)) { previous = null; continue; }
        validSamples++;
        const remaining = distance(row.position, target);
        minDistance = minDistance === null ? remaining : Math.min(minDistance, remaining);
        if (previous && previous.dimension === row.dimension) {
            sampledLength += distance(previous.position, row.position);
            maxGapMs = Math.max(maxGapMs, row.at - previous.at);
        }
        previous = row;
    }
    const final = rows.filter(row => row.position).at(-1);
    return { samples: rows.length, validSamples, sampledPathLengthLowerBound: sampledLength, maxGapMs,
        initialHorizontalDistance: horizontal(initial, target), closestSampledDistance: minDistance,
        finalSampledDistance: final ? distance(final.position, target) : null,
        netHorizontalDisplacement: final ? horizontal(initial, final.position) : null,
        note: 'Passive bot samples, not independent root proof. Sampled polyline is a lower bound, not exact travelled length.' };
}
