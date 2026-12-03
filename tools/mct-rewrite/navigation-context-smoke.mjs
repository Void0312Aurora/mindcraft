import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { SurfaceNetwork } from '../../src/mct/adapters/minecraft/surface-network.js';
import { packTerrainNetwork, unpackTerrainNetwork, compactObservations, compactBeliefs, packIdList, unpackIdList, compactDecisionHistory, navigationContextMetrics } from '../../src/mct/runtime/navigation-context.js';
import { clipDecisionContext } from '../../src/mct/adapters/model/model-gateway.js';

const clone = value => JSON.parse(JSON.stringify(value));
const samples = [];
for (let x = -68; x <= 0; x += 4) for (let z = 16; z <= 48; z += 4) {
    samples.push({ x, z, surfaceY: 96 + Math.round(Math.sin(x / 8) * 4), surface: x < -40 ? 'grass_block' : 'stone', loaded: x !== -60, unknown: x === -60, standable: x !== -60, headClear: true, hazards: x === -32 ? ['water'] : [] });
}
const network = new SurfaceNetwork({ nativeResolution: 4 });
network.ingest(samples);
const raw = network.query({ bbox: { minX: -68, maxX: 0, minZ: 16, maxZ: 48 }, resolution: 4 });
const original = clone(raw);
const packed = packTerrainNetwork(raw);
assert.deepEqual(unpackTerrainNetwork(packed), original, 'all source samples, edges, unknown/hazard facts survive exactly');
assert.deepEqual(raw, original, 'packing is read-only');
assert.equal(packed.cellTable.count, raw.cells.length);
assert.equal(packed.edgeTable.count, raw.edges.length);
assert.ok(JSON.stringify(packed).length < JSON.stringify(raw).length * 0.45, 'field-name repetition is removed without route selection');
assert.deepEqual(unpackTerrainNetwork(clipDecisionContext({ terrain: packed }).terrain), original, 'encoding survives the production gateway depth limit');
const sparse = { cells: [{ x: 0, z: 0, y: null, loaded: false, unknown: true }, { x: 4, z: 0, y: 64, loaded: true, extra: null }], edges: [{ from: [0, 0], to: [4, 0], reason: null }, { from: [4, 0], to: [8, 0], passable: false }], revision: 0 };
assert.deepEqual(unpackTerrainNetwork(packTerrainNetwork(sparse)), sparse, 'missing vs null and outside endpoints survive');
assert.equal(packTerrainNetwork(null), null);
const ids = Array.from({ length: 600 }, (_, index) => `run:llm-navigation-2026-11-08T07-50-13-360Z:observation:${index}:navigation`);
assert.deepEqual(unpackIdList(packIdList(ids)), ids);
assert.ok(JSON.stringify(packIdList(ids)).length < JSON.stringify(ids).length * 0.35);
const beliefs = { position: { value: { x: 1, y: 64, z: 2 }, sourceObservationIds: ids, conflicts: ids.slice(2, 100), freshness: 0.7 } };
const beliefsPacked = compactBeliefs(beliefs);
assert.deepEqual({ ...beliefsPacked.position, sourceObservationIds: unpackIdList(beliefsPacked.position.sourceObservationIds), conflicts: unpackIdList(beliefsPacked.position.conflicts) }, beliefs.position);
const observations = [{ id: 'obs:1', value: { position: { x: 0, y: 64, z: 0 }, unknown: true }, payload: { position: { x: 0, y: 64, z: 0 }, unknown: true } }, { id: 'obs:2', value: { health: 20 }, payload: { event: 'health' } }];
const obsPacked = compactObservations(observations);
assert.equal(obsPacked[0].payloadAlias, 'value');
assert.deepEqual(obsPacked[0].value, observations[0].payload);
assert.deepEqual(obsPacked[1], observations[1], 'different payload is never dropped');
const history = compactDecisionHistory([{ decisionId: 'd:1', rationale: 'model explanation', choice: { kind: 'navigate', target: { x: -8, z: 0, y: null } }, result: { ok: false, status: 'timeout', error: { field: 'timeoutMs', received: 15000, allowed: { maximum: 10000 } } } }]);
assert.equal(history[0].result.error.allowed.maximum, 10000);
assert.equal(history[0].choice.target.x, -8);
let replay = null;
try {
    const path = 'run/evidence/run_llm-navigation-2026-11-08T07-50-13-360Z/autonomy-1794124220054.jsonl';
    const events = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
    const query = events.find(event => event.type === 'autonomy.tool_result' && event.payload.choice.kind === 'terrain_query').payload.result.network;
    const small = packTerrainNetwork(query);
    assert.deepEqual(unpackTerrainNetwork(small), query);
    replay = { cells: query.cells.length, edges: query.edges.length, before: JSON.stringify(query).length, after: JSON.stringify(small).length };
} catch (error) { if (error.code !== 'ENOENT') throw error; }
console.log(JSON.stringify({ ok: true, checks: 11, lossless: true, simulatedOnly: true, rawCharacters: JSON.stringify(raw).length, packedCharacters: JSON.stringify(packed).length, metric: navigationContextMetrics({ terrain: packed, observations: obsPacked, beliefs: beliefsPacked, history }), realRunReplay: replay }));
