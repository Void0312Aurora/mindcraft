import assert from 'node:assert/strict';
import { SurfaceRouteController } from '../../src/mct/planning/surface-route-controller.js';
import { SurfaceNetwork } from '../../src/mct/adapters/minecraft/surface-network.js';
const network = new SurfaceNetwork({ nativeResolution: 4 });
const samples = [];
for (let x = 0; x >= -64; x -= 4) for (let z = 0; z <= 64; z += 4) samples.push({ x, z, surfaceY: 100, surface: 'grass', standable: true, headClear: true });
network.ingest(samples);
let seen = null;
const controller = new SurfaceRouteController({
    bootstrap: { decide: async context => { seen = context; return { choice: { kind: 'route_plan', revision: context.revision, waypoints: [{ x: -32, z: 32, y: null, tolerance: 16 }, { x: -60, z: 56, tolerance: 16 }] } }; } },
    terrainQuery: async () => network.query({ bbox: { minX: -64, maxX: 0, minZ: 0, maxZ: 64 }, resolution: 4, maxCells: 1024 }),
});
const result = await controller.plan({ goal: { x: -60, z: 56 }, query: {} });
assert.equal(result.ok, true);
assert.equal(result.preview.status, 'reachable');
assert.ok(seen.terrain.cells.length > 0);
assert.equal(result.waypoints[0].x, -32);
console.log(JSON.stringify({ ok: true, terrainCells: seen.terrain.cells.length, waypoints: result.waypoints.length, preview: result.preview.status }));
