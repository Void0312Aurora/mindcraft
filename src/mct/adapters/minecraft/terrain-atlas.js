// Bounded, provider-neutral terrain atlas for route planning.
// It stores geometric/surface summaries rather than exposing an unbounded voxel map.

const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
    return value;
};
const finite = (value, fallback = null) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const keyOf = (x, z) => `${Math.floor(x)},${Math.floor(z)}`;
const distance2d = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function normalizeColumn(value = {}, cellSize = 4) {
    const x = finite(value.x ?? value.position?.x);
    const z = finite(value.z ?? value.position?.z);
    if (x === null || z === null) return null;
    const surfaceY = finite(value.surfaceY ?? value.y ?? value.position?.y);
    const surface = String(value.surface ?? value.name ?? value.block ?? 'unknown');
    const hazards = [...new Set((Array.isArray(value.hazards) ? value.hazards : []).map(String))];
    return {
        x, z,
        cellX: Math.floor(x / cellSize),
        cellZ: Math.floor(z / cellSize),
        surfaceY,
        surface,
        hazards,
        loaded: value.loaded !== false,
        standable: value.standable !== false && surfaceY !== null,
        headClear: value.headClear !== false,
        unknown: value.unknown === true || surfaceY === null,
    };
}

function percentile(values, p) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const index = clamp((sorted.length - 1) * p, 0, sorted.length - 1);
    const lo = Math.floor(index);
    const hi = Math.ceil(index);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

function nearest(columns, point) {
    let best = null;
    let bestDistance = Infinity;
    for (const column of columns) {
        const distance = Math.hypot(column.x - point.x, column.z - point.z);
        if (distance < bestDistance) { best = column; bestDistance = distance; }
    }
    return best;
}

function profileFor(columns, start, target, { step = 8, corridorWidth = 32, lateral = 0 } = {}) {
    const distance = distance2d(start, target);
    const count = Math.max(2, Math.ceil(distance / Math.max(1, step)) + 1);
    const dx = (target.x - start.x) / Math.max(1, count - 1);
    const dz = (target.z - start.z) / Math.max(1, count - 1);
    const length = Math.max(1, distance);
    const nx = -(target.z - start.z) / length;
    const nz = (target.x - start.x) / length;
    const samples = [];
    for (let index = 0; index < count; index += 1) {
        const point = { x: start.x + dx * index + nx * lateral, z: start.z + dz * index + nz * lateral };
        const column = nearest(columns, point);
        samples.push({ point, column: column ? clone(column) : null });
    }
    const heights = samples.map(sample => sample.column?.surfaceY).filter(value => value !== null && value !== undefined);
    let cumulativeAscent = 0;
    let cumulativeDescent = 0;
    let maxSlope = 0;
    const hazards = new Set();
    let unknownCount = 0;
    for (let index = 1; index < samples.length; index += 1) {
        const previous = samples[index - 1].column?.surfaceY;
        const current = samples[index].column?.surfaceY;
        const horizontal = Math.max(1, distance / Math.max(1, samples.length - 1));
        if (previous === null || previous === undefined || current === null || current === undefined) { unknownCount += 1; continue; }
        const delta = current - previous;
        if (delta > 0) cumulativeAscent += delta;
        else cumulativeDescent += -delta;
        maxSlope = Math.max(maxSlope, Math.abs(delta) / horizontal);
    }
    for (const sample of samples) {
        if (!sample.column) { unknownCount += 1; continue; }
        for (const hazard of sample.column.hazards) hazards.add(hazard);
    }
    const waypoints = [];
    let previousY = null;
    for (const sample of samples) {
        const y = sample.column?.surfaceY;
        if (y === null || y === undefined) continue;
        if (previousY === null || Math.abs(y - previousY) >= 3 || waypoints.length === 0) {
            waypoints.push({ x: Math.floor(sample.point.x) + 0.5, y: y + 1, z: Math.floor(sample.point.z) + 0.5 });
            previousY = y;
        }
    }
    if (waypoints.length === 0 || distance2d(waypoints.at(-1), target) > step) waypoints.push({ x: target.x, y: target.y, z: target.z });
    const unknownRatio = samples.length ? unknownCount / samples.length : 1;
    const hazardPenalty = hazards.size * 80;
    const score = distance + cumulativeAscent * 2 + cumulativeDescent * 1.5 + maxSlope * 120 + unknownRatio * 160 + hazardPenalty;
    return {
        id: `corridor:${lateral}`,
        lateral,
        distance,
        maxSlope,
        cumulativeAscent,
        cumulativeDescent,
        unknownRatio,
        hazards: [...hazards],
        surfaceTypes: [...new Set(samples.map(sample => sample.column?.surface).filter(Boolean))],
        heightRange: heights.length ? { min: Math.min(...heights), max: Math.max(...heights), p10: percentile(heights, 0.1), p90: percentile(heights, 0.9) } : null,
        waypoints,
        samples,
        score,
    };
}

export function summarizeTerrain(columns = [], { center = null, radius = null } = {}) {
    const values = columns.filter(Boolean);
    const heights = values.map(value => value.surfaceY).filter(value => value !== null && value !== undefined);
    const surfaceTypes = {};
    const hazards = {};
    for (const value of values) {
        surfaceTypes[value.surface] = (surfaceTypes[value.surface] ?? 0) + 1;
        for (const hazard of value.hazards) hazards[hazard] = (hazards[hazard] ?? 0) + 1;
    }
    const ordered = Object.entries(surfaceTypes).sort((a, b) => b[1] - a[1]);
    const ridgeLines = values.filter(value => value.surfaceY !== null).sort((a, b) => b.surfaceY - a.surfaceY).slice(0, 8).map(value => ({ x: value.x, y: value.surfaceY, z: value.z }));
    const valleyLines = values.filter(value => value.surfaceY !== null).sort((a, b) => a.surfaceY - b.surfaceY).slice(0, 8).map(value => ({ x: value.x, y: value.surfaceY, z: value.z }));
    return {
        center: center ? clone(center) : null,
        radius: radius ?? null,
        columnCount: values.length,
        unknownCount: values.filter(value => value.unknown).length,
        elevation: heights.length ? { min: Math.min(...heights), max: Math.max(...heights), mean: heights.reduce((sum, value) => sum + value, 0) / heights.length, p10: percentile(heights, 0.1), p90: percentile(heights, 0.9) } : null,
        surfaceTypes: Object.fromEntries(ordered),
        hazards,
        geometry: { ridgeLines, valleyLines, saddles: [] },
    };
}

export class TerrainAtlas {
    constructor({ cellSize = 4, tileSize = 32, maxColumns = 16384 } = {}) {
        this.cellSize = Math.max(1, Number(cellSize) || 4);
        this.tileSize = Math.max(this.cellSize, Number(tileSize) || 32);
        this.maxColumns = Math.max(64, Number(maxColumns) || 16384);
        this.columns = new Map();
        this.revision = 0;
    }

    clear() { this.columns.clear(); this.revision += 1; return this; }

    ingest(values = []) {
        const items = Array.isArray(values) ? values : [values];
        for (const value of items) {
            const column = normalizeColumn(value, this.cellSize);
            if (!column) continue;
            this.columns.set(keyOf(column.cellX, column.cellZ), column);
        }
        while (this.columns.size > this.maxColumns) this.columns.delete(this.columns.keys().next().value);
        this.revision += 1;
        return { revision: this.revision, count: this.columns.size };
    }

    all() { return [...this.columns.values()].map(clone); }

    query({ center = null, radius = null, bbox = null, maxItems = 4096, includeColumns = false } = {}) {
        const values = this.all().filter(column => {
            if (bbox && (column.x < bbox.minX || column.x > bbox.maxX || column.z < bbox.minZ || column.z > bbox.maxZ)) return false;
            if (center && radius !== null && Math.hypot(column.x - center.x, column.z - center.z) > radius) return false;
            return true;
        }).slice(0, maxItems);
        const summary = summarizeTerrain(values, { center, radius });
        return { revision: this.revision, summary, columns: includeColumns ? values : undefined };
    }

    planRoute({ start, target, corridorWidth = 32, corridorOffsets = null, sampleStep = 8 } = {}) {
        if (!start || !target) throw new TypeError('start and target are required');
        const offsets = corridorOffsets ?? [0, -corridorWidth, corridorWidth, -corridorWidth * 2, corridorWidth * 2];
        const columns = this.all();
        const candidates = offsets.map(lateral => profileFor(columns, start, target, { step: sampleStep, corridorWidth, lateral })).sort((a, b) => a.score - b.score);
        const selected = candidates[0] ?? null;
        return {
            revision: this.revision,
            start: clone(start),
            target: clone(target),
            candidates,
            selected: selected ? { id: selected.id, score: selected.score, waypoints: selected.waypoints, metrics: { distance: selected.distance, maxSlope: selected.maxSlope, cumulativeAscent: selected.cumulativeAscent, cumulativeDescent: selected.cumulativeDescent, unknownRatio: selected.unknownRatio, hazards: selected.hazards, heightRange: selected.heightRange } } : null,
        };
    }
}

export function createTerrainAtlas(options) { return new TerrainAtlas(options); }
export { normalizeColumn, profileFor };
export default TerrainAtlas;
