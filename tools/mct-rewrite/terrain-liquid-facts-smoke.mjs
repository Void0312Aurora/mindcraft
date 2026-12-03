import assert from 'node:assert/strict';
import { TerrainScanAdapter } from '../../src/mct/adapters/minecraft/terrain-scan-adapter.js';
import { SurfaceNetwork } from '../../src/mct/adapters/minecraft/surface-network.js';
import { packTerrainNetwork, unpackTerrainNetwork } from '../../src/mct/runtime/navigation-context.js';
import { clipDecisionContext } from '../../src/mct/adapters/model/model-gateway.js';
const block = name => ({ name, boundingBox: ['air', 'water', 'lava'].includes(name) ? 'empty' : 'block' });
const test = (kind, height) => {
    const world = { getBlock({ x, y }) { if (kind === 'unknown' && y === 3) return null; if (y <= 0) return kind === 'waterlogged' ? { ...block('stone_slab'), properties: { waterlogged: 'true' } } : block('clay'); return y <= height ? block(kind) : block('air'); } };
    return new TerrainScanAdapter({ world, minY: -1, maxY: 6, defaultStep: 1 }).querySurface({ bbox: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 }, resolution: 1, maxCells: 16 });
};
for (const [kind, height] of [['water', 4], ['water', 1], ['lava', 3], ['waterlogged', 0]]) {
    const network = test(kind, height), hazard = kind === 'waterlogged' ? 'water' : kind;
    assert.ok(network.cells.every(cell => cell.hazards.includes(hazard)));
    assert.ok(network.cells.every(cell => cell.passable === false));
    assert.ok(network.edges.every(edge => edge.passable === false));
    assert.deepEqual(unpackTerrainNetwork(packTerrainNetwork(network)), network, 'Wire compaction preserves liquid observations.');
}
const dry = test('air', 0); assert.ok(dry.cells.every(cell => cell.passable && cell.headClear && !cell.hazards.length));
const unknown = test('unknown', 0); assert.ok(unknown.cells.every(cell => cell.unknown)); assert.ok(unknown.edges.every(edge => !edge.passable));
const multi = new SurfaceNetwork({ nativeResolution: 1 }); multi.ingest([{ x: 0, z: 0, surfaceY: 0, hazards: ['covered', 'water'] }, { x: 1, z: 0, surfaceY: 0 }]);
assert.equal(multi.query({ resolution: 1 }).edges[0].passable, false, 'A secondary water hazard is not lost behind covered.');
const factNetwork = test('water', 4), wire = clipDecisionContext({ terrain: packTerrainNetwork(factNetwork) });
assert.deepEqual(unpackTerrainNetwork(wire.terrain), factNetwork, 'All liquid facts survive the actual default Gateway depth envelope.');
const boundsWorld = { getBlock({ y }) { assert.ok(y <= 319, 'Exclusive world ceiling must never become a fake unknown layer.'); return y < 64 ? block('stone') : block('air'); } };
const bounded = new TerrainScanAdapter({ world: boundsWorld, bot: { game: { minY: -64, height: 384 } }, maxY: 320 }).querySurface({ bbox: { minX: 0, maxX: 1, minZ: 0, maxZ: 1 }, resolution: 1 });
assert.ok(bounded.cells.every(cell => !cell.unknown && cell.passable && cell.y === 63));
assert.ok(bounded.edges.every(edge => edge.passable));
const mixed = new TerrainScanAdapter({ world: { getBlock({ x, y }) { return y <= 0 ? block('clay') : y <= x + 1 ? block('water') : block('air'); } }, minY: -1, maxY: 6, defaultStep: 1 }).querySurface({ bbox: { minX: 0, maxX: 2, minZ: 0, maxZ: 1 }, resolution: 1 });
assert.deepEqual(unpackTerrainNetwork(clipDecisionContext({ terrain: packTerrainNetwork(mixed) }).terrain), mixed, 'Heterogeneous liquid sample rows also survive the Gateway.');
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks: 10 }));
