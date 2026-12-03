// SurfaceNetwork is the compact map representation given to the planner/model.
// It preserves sampled surface cells and their connectivity; it does not reduce a region to extrema.

const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]))) : value;
const finite = (value, fallback = null) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const cellKey = (x, z) => `${x},${z}`;
const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const hardHazard = hazard => new Set(['water', 'lava', 'fire', 'powder_snow', 'void', 'cliff']).has(String(hazard));
const median = values => { const sorted = values.filter(Number.isFinite).sort((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };

function normalizeSample(value = {}) {
    const x = finite(value.x ?? value.position?.x);
    const z = finite(value.z ?? value.position?.z);
    if (x === null || z === null) return null;
    const y = finite(value.surfaceY ?? value.y ?? value.position?.y);
    return {
        x, z, y,
        ground: String(value.surface ?? value.ground ?? value.name ?? 'unknown'),
        passable: value.passable ?? value.standable ?? (y !== null),
        headClear: value.headClear !== false,
        hazard: value.hazard ?? value.hazards?.[0] ?? null,
        hazards: [...new Set([...(value.hazards ?? []), value.hazard].filter(Boolean))],
        liquid: value.liquid ? clone(value.liquid) : null,
        loaded: value.loaded !== false,
        unknown: value.unknown === true || y === null,
    };
}

function aggregate(samples, resolution) {
    const buckets = new Map();
    for (const sample of samples) {
        const bx = Math.floor(sample.x / resolution) * resolution;
        const bz = Math.floor(sample.z / resolution) * resolution;
        const key = cellKey(bx, bz);
        const bucket = buckets.get(key) ?? { x: bx, z: bz, samples: [] };
        bucket.samples.push(sample);
        buckets.set(key, bucket);
    }
    return [...buckets.values()].map(bucket => {
        const heights = bucket.samples.map(item => item.y).filter(value => value !== null);
        const y = median(heights);
        const hazards = [...new Set(bucket.samples.flatMap(item => [...item.hazards, item.hazard]).filter(Boolean))];
        const ground = bucket.samples.find(item => item.ground !== 'unknown')?.ground ?? 'unknown';
        return {
            x: bucket.x,
            z: bucket.z,
            y,
            minY: heights.length ? Math.min(...heights) : null,
            maxY: heights.length ? Math.max(...heights) : null,
            ground,
            passable: bucket.samples.every(item => item.passable) && y !== null,
            headClear: bucket.samples.every(item => item.headClear),
            hazard: hazards[0] ?? null,
            hazards,
            // Flat rows keep exact per-column liquid facts within the existing
            // Gateway depth envelope after terrain table packing.
            liquidSamples: bucket.samples.filter(item => item.liquid).map(item => [item.x, item.z, item.y, item.liquid.topY, item.liquid.bottomY,
                item.liquid.types.join('|'), item.liquid.sampledDepth, item.liquid.completeAboveFloor, item.liquid.feet?.name ?? null,
                item.liquid.feet?.liquid ?? null, item.liquid.head?.name ?? null, item.liquid.head?.liquid ?? null]),
            loaded: bucket.samples.every(item => item.loaded),
            unknown: bucket.samples.some(item => item.unknown) || y === null,
            sampleCount: bucket.samples.length,
        };
    });
}

function makeEdges(cells, maxSlope = 1.5, resolution = 1) {
    const index = new Map(cells.map(cell => [cellKey(cell.x, cell.z), cell]));
    const edges = [];
    for (const cell of cells) {
        for (const [dx, dz] of [[1, 0], [0, 1]]) {
            const next = index.get(cellKey(cell.x + dx * resolution, cell.z + dz * resolution));
            if (!next) continue;
            const horizontal = Math.max(1, Math.hypot(next.x - cell.x, next.z - cell.z));
            const slope = cell.y === null || next.y === null ? null : Math.abs(next.y - cell.y) / horizontal;
            const passable = cell.passable && next.passable && cell.headClear && next.headClear && !cell.hazards.some(hardHazard) && !next.hazards.some(hardHazard) && !cell.unknown && !next.unknown && cell.loaded && next.loaded && slope !== null && slope <= maxSlope;
            edges.push({ from: [cell.x, cell.z], to: [next.x, next.z], distance: horizontal, slope, passable, reason: passable ? null : (slope !== null && slope > maxSlope ? 'steep' : cell.hazard || next.hazard || 'blocked') });
        }
    }
    return edges;
}

export class SurfaceNetwork {
    constructor({ nativeResolution = 4, maxSamples = 65536 } = {}) {
        this.nativeResolution = Math.max(1, Number(nativeResolution) || 4);
        this.maxSamples = Math.max(128, Number(maxSamples) || 65536);
        this.samples = new Map();
        this.revision = 0;
    }

    clear() { this.samples.clear(); this.revision += 1; return this; }

    ingest(values = []) {
        for (const value of Array.isArray(values) ? values : [values]) {
            const sample = normalizeSample(value);
            if (!sample) continue;
            const x = Math.floor(sample.x / this.nativeResolution) * this.nativeResolution;
            const z = Math.floor(sample.z / this.nativeResolution) * this.nativeResolution;
            this.samples.set(cellKey(x, z), { ...sample, x, z });
        }
        while (this.samples.size > this.maxSamples) this.samples.delete(this.samples.keys().next().value);
        this.revision += 1;
        return { revision: this.revision, sampleCount: this.samples.size };
    }

    query({ bbox = null, center = null, radius = null, resolution = this.nativeResolution, maxCells = 8192, maxSlope = 1.5 } = {}) {
        const selected = [...this.samples.values()].filter(sample => {
            if (bbox && (sample.x < bbox.minX || sample.x > bbox.maxX || sample.z < bbox.minZ || sample.z > bbox.maxZ)) return false;
            if (center && radius !== null && dist(sample, center) > radius) return false;
            return true;
        });
        const cells = aggregate(selected.slice(0, maxCells * 16), Math.max(this.nativeResolution, Number(resolution) || this.nativeResolution)).slice(0, maxCells);
        const edges = makeEdges(cells, maxSlope, Math.max(this.nativeResolution, Number(resolution) || this.nativeResolution));
        return {
            kind: 'surface_network',
            revision: this.revision,
            bbox: bbox ?? (center && radius !== null ? { minX: center.x - radius, maxX: center.x + radius, minZ: center.z - radius, maxZ: center.z + radius } : null),
            resolution: Math.max(this.nativeResolution, Number(resolution) || this.nativeResolution),
            cells,
            edges,
            liquidSampleColumns: ['x', 'z', 'floorY', 'topY', 'bottomY', 'types_pipe_separated', 'sampledDepth', 'completeAboveFloor', 'feetBlock', 'feetLiquid', 'headBlock', 'headLiquid'],
            stats: {
                cellCount: cells.length,
                edgeCount: edges.length,
                unknownCount: cells.filter(cell => cell.unknown).length,
                blockedEdgeCount: edges.filter(edge => !edge.passable).length,
                loadedRatio: cells.length ? cells.filter(cell => cell.loaded).length / cells.length : 0,
            },
        };
    }
}

export function createSurfaceNetwork(options) { return new SurfaceNetwork(options); }
export { normalizeSample, aggregate, makeEdges, cellKey };
export default SurfaceNetwork;
