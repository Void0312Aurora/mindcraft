import { Vec3 } from 'vec3';
import { SurfaceNetwork } from './surface-network.js';
import { TerrainAtlas } from './terrain-atlas.js';

const AIR = new Set(['air', 'cave_air', 'void_air']);
const HAZARD_NAMES = new Map([
    ['water', 'water'], ['flowing_water', 'water'], ['lava', 'lava'], ['flowing_lava', 'lava'],
    ['fire', 'fire'], ['soul_fire', 'fire'], ['powder_snow', 'powder_snow'], ['cobweb', 'hazard'],
]);
const finite = (value, fallback = null) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const blockName = block => String(block?.name ?? block?.type ?? block?.block ?? 'unknown');
const solid = block => Boolean(block && !AIR.has(blockName(block)) && block.boundingBox !== 'empty' && block.boundingBox !== 'liquid');
const liquidName = block => {
    const name = blockName(block);
    if (['water', 'flowing_water', 'lava', 'flowing_lava'].includes(name)) return name.includes('lava') ? 'lava' : 'water';
    let properties;
    try { properties = block?.getProperties?.() ?? block?.properties; } catch { properties = null; }
    return properties?.waterlogged === true || properties?.waterlogged === 'true' ? 'water' : null;
};

function classify(block, below = null) {
    const name = blockName(block);
    const hazards = [];
    const hazard = HAZARD_NAMES.get(name);
    if (hazard) hazards.push(hazard);
    if (name === 'lava' || name === 'flowing_lava') hazards.push('void');
    if (below && /(?:leaves|log|wood|stem|hyphae)$/.test(blockName(below))) hazards.push('covered');
    const surface = name === 'unknown' ? 'unknown' : /(?:grass|dirt|podzol|mycelium)/.test(name) ? 'soil' : /(?:stone|deepslate|andesite|diorite|granite|sand|gravel|snow)/.test(name) ? 'mineral' : name;
    return { surface, hazards: [...new Set(hazards)] };
}

export class TerrainScanAdapter {
    constructor({ world, bot = null, atlas = null, minY = -64, maxY = 319, defaultStep = 4, maxColumns = 4096 } = {}) {
        if (!world || typeof world.getBlock !== 'function') throw new TypeError('TerrainScanAdapter requires world.getBlock');
        this.world = world;
        this.bot = bot;
        this.atlas = atlas ?? new TerrainAtlas({ cellSize: defaultStep });
        this.network = new SurfaceNetwork({ nativeResolution: defaultStep });
        this.minY = minY;
        this.maxY = maxY;
        this.defaultStep = defaultStep;
        this.maxColumns = maxColumns;
    }

    _read(position) {
        try {
            const value = new Vec3(position.x, position.y, position.z);
            return this.world.getBlock(value) ?? this.world.getBlock(position);
        } catch {
            try { return this.world.getBlock(position); } catch { return null; }
        }
    }

    scan({ bbox = null, center = null, radius = 32, step = this.defaultStep, maxColumns = this.maxColumns, network = this.network } = {}) {
        const span = bbox ?? {
            minX: Math.floor((center?.x ?? 0) - radius), maxX: Math.ceil((center?.x ?? 0) + radius),
            minZ: Math.floor((center?.z ?? 0) - radius), maxZ: Math.ceil((center?.z ?? 0) + radius),
        };
        const stride = Math.max(1, Number(step) || this.defaultStep);
        // Minecraft's dimension height is exclusive at the top. An out-of-world
        // null at y=320 is not a missing observation inside a 1.20.1 column.
        const dimensionMin = this.bot?.game?.minY;
        const dimensionHeight = this.bot?.game?.height;
        const hasDimensionBounds = Number.isInteger(dimensionMin) && Number.isInteger(dimensionHeight) && dimensionHeight > 0;
        const scanMinY = hasDimensionBounds ? Math.max(this.minY, dimensionMin) : this.minY;
        const scanMaxY = hasDimensionBounds ? Math.min(this.maxY, dimensionMin + dimensionHeight - 1) : this.maxY;
        const columns = [];
        let count = 0;
        for (let x = span.minX; x <= span.maxX && count < maxColumns; x += stride) {
            for (let z = span.minZ; z <= span.maxZ && count < maxColumns; z += stride) {
                count += 1;
                let surface = null;
                let below = null;
                const liquids = [];
                let unknownAbove = false;
                for (let y = scanMaxY; y >= scanMinY; y -= 1) {
                    const block = this._read({ x, y, z });
                    if (!block) { unknownAbove = true; continue; }
                    const liquid = liquidName(block);
                    if (liquid) liquids.push({ y, liquid });
                    if (solid(block)) { surface = { block, y }; below = this._read({ x, y: y - 1, z }); break; }
                }
                const info = classify(surface?.block, below);
                const feet = surface ? this._read({ x, y: surface.y + 1, z }) : null;
                const head = surface ? this._read({ x, y: surface.y + 2, z }) : null;
                const feetLiquid = feet ? liquidName(feet) : null, headLiquid = head ? liquidName(head) : null;
                const hazards = [...new Set([...info.hazards, ...liquids.map(row => row.liquid), feetLiquid, headLiquid].filter(Boolean))];
                const liquid = { topY: liquids.length ? Math.max(...liquids.map(row => row.y)) : null, bottomY: liquids.length ? Math.min(...liquids.map(row => row.y)) : null,
                    types: [...new Set(liquids.map(row => row.liquid))], sampledDepth: liquids.length, completeAboveFloor: !unknownAbove,
                    feet: feet ? { name: blockName(feet), liquid: feetLiquid } : null, head: head ? { name: blockName(head), liquid: headLiquid } : null };
                // Non-colliding liquid is not a dry standable air cell. Keep
                // the floor height and liquid observations, without choosing a route.
                columns.push({ x, z, surfaceY: surface?.y ?? null, surface: info.surface, hazards, liquid, loaded: Boolean(surface),
                    standable: Boolean(surface && feet && head && !solid(feet) && !feetLiquid && !headLiquid && !hazards.includes('water') && !hazards.includes('lava')),
                    headClear: Boolean(surface && head && !solid(head) && !headLiquid), unknown: !surface || !feet || !head || unknownAbove });
            }
        }
        this.atlas.ingest(columns);
        network.ingest(columns);
        return { columns, atlas: this.atlas, network };
    }

    querySurface({ bbox = null, center = null, radius = 32, resolution = this.defaultStep, maxCells = 4096, scanStep = null, maxSlope = 1.5 } = {}) {
        const network = new SurfaceNetwork({ nativeResolution: Math.max(1, Number(scanStep ?? resolution) || this.defaultStep), maxSamples: Math.max(maxCells * 16, maxCells) });
        this.scan({ bbox, center, radius, step: scanStep ?? resolution, maxColumns: Math.max(maxCells * 16, maxCells), network });
        return network.query({ bbox, center, radius, resolution, maxCells, maxSlope });
    }

    query(request = {}) {
        return this.querySurface(request);
    }

    planRoute({ start, target, corridorWidth = 32, sampleStep = 8, scanRadius = null, ...rest } = {}) {
        const center = { x: (start.x + target.x) / 2, z: (start.z + target.z) / 2 };
        const radius = scanRadius ?? Math.max(corridorWidth * 2, Math.abs(target.x - start.x) / 2 + corridorWidth);
        this.scan({ center, radius, step: rest.scanStep ?? this.defaultStep, bbox: rest.bbox });
        return this.atlas.planRoute({ start, target, corridorWidth, sampleStep, ...rest });
    }
}

export function createTerrainScanAdapter(options) { return new TerrainScanAdapter(options); }
export { classify, solid };
export default TerrainScanAdapter;
