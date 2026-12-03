import assert from 'node:assert/strict';
import { TerrainAtlas } from '../../src/mct/adapters/minecraft/terrain-atlas.js';
import { buildRouteGraph, selectRoute, validateWaypoint } from '../../src/mct/planning/terrain-route-graph.js';

const atlas = new TerrainAtlas({ cellSize: 4 });
const samples = [];
for (let x = 0; x >= -96; x -= 4) {
    for (let z = -32; z <= 64; z += 4) {
        const ridge = z >= 12 && z <= 20 && x < -24 && x > -72 ? 40 : 0;
        samples.push({ x, z, surfaceY: 100 + ridge, surface: ridge ? 'stone' : 'grass', standable: true, headClear: true, hazards: [] });
    }
}
atlas.ingest(samples);
const plan = atlas.planRoute({ start: { x: 0, y: 101, z: 16 }, target: { x: -96, y: 101, z: 16 }, corridorWidth: 32, sampleStep: 4 });
assert.ok(plan.candidates.length >= 3);
const direct = plan.candidates.find(item => item.lateral === 0);
assert.ok(direct.heightRange.max > direct.heightRange.min, 'intervening ridge must be detected');
assert.ok(direct.cumulativeAscent > 0, 'profile must include cumulative ascent');
const graph = buildRouteGraph(plan, { constraints: { maxSlope: 0.8 } });
const selected = selectRoute(graph, { candidateId: graph.candidates[0].id, constraints: { maxSlope: 0.8 } });
assert.equal(selected.ok, true);
assert.ok(selected.waypoints.length > 0);
assert.equal(validateWaypoint({ x: -20, y: 101, z: 16 }, { current: { x: 0, y: 101, z: 16 }, maxStep: 24 }).ok, true);
assert.equal(validateWaypoint({ x: -80, y: 101, z: 16 }, { current: { x: 0, y: 101, z: 16 }, maxStep: 24 }).ok, false);
console.log(JSON.stringify({ ok: true, columns: samples.length, candidateCount: plan.candidates.length, directHeightRange: direct.heightRange, selected: selected.candidateId }));
