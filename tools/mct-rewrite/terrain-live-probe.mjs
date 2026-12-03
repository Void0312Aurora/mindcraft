import { writeFile } from 'node:fs/promises';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { previewRoute } from '../../src/mct/planning/surface-route-preview.js';

const agentId = process.env.MCT_AGENT_ID ?? 'MCT_TERRAIN';
const runId = process.env.MCT_ROUTE_RUN_ID ?? 'run:mct-surface-network-probe';
const start = { x: 0, y: 101, z: 32 };
const target = { x: -160, y: 101, z: 32 };
const requestedWaypoints = [
    { x: -48, z: 64, y: null, tolerance: 16 },
    { x: -96, z: 64, y: null, tolerance: 16 },
    { x: -144, z: 64, y: null, tolerance: 16 },
];
const entry = await createProductionEntry({
    config: {
        agentId,
        runId,
        minecraft: { host: '127.0.0.1', port: 25587, auth: 'offline', version: '1.20.1', username: agentId, plugins: true },
        model: { profile: null, providerName: 'surface-network-probe' },
        runtime: { spawnTimeoutMs: 60000, autoObserveWorld: false, requiredCapabilities: ['observe', 'navigate', 'stop'] },
    },
    launcherOverrides: { capabilityFacadeOptions: { defaultTimeoutMs: 180000 }, executorOptions: { defaultTimeoutMs: 180000 } },
    transportOptions: { host: '127.0.0.1', port: 30887, members: [agentId] },
});
const started = await entry.host.start();
const bootstrap = entry.launcher.bootstrap;
const surface = entry.launcher.worldAdapter.surfaceQuery({ bbox: { minX: -192, maxX: 0, minZ: 0, maxZ: 128 }, resolution: 8, scanStep: 8, maxCells: 2048 });
const terrainObservation = bootstrap.observe({ scope: 'terrain', bbox: { minX: -64, maxX: 0, minZ: 0, maxZ: 96 }, resolution: 8, scanStep: 8, maxCells: 512 });
const preview = previewRoute(surface, { position: start, waypoints: requestedWaypoints });
const report = {
    runId,
    agentId,
    started: { network: started.network },
    requested: { start, target, waypoints: requestedWaypoints },
    surfaceNetwork: {
        revision: surface.revision,
        bbox: surface.bbox,
        resolution: surface.resolution,
        stats: surface.stats,
        cells: surface.cells,
        edges: surface.edges,
    },
    terrainObservation: Array.isArray(terrainObservation) ? terrainObservation : terrainObservation?.observations ?? terrainObservation,
    preview,
};
await writeFile('run/evidence/mct-surface-network-probe-20261108.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, runId, agentId, cells: surface.cells.length, edges: surface.edges.length, unknown: surface.stats.unknownCount, preview: preview.status, previewSegments: preview.segments.length }));
await entry.host.stop('surface_network_probe_complete');
