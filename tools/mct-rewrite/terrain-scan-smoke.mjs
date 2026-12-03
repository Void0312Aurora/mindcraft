import assert from 'node:assert/strict';
import { TerrainScanAdapter } from '../../src/mct/adapters/minecraft/terrain-scan-adapter.js';

const world = {
    getBlock({ x, y, z }) {
        if (y === 100 + (x < -8 ? 8 : 0) && z % 4 === 0) return { name: x < -16 ? 'stone' : 'grass_block', boundingBox: 'block' };
        if (y > 100) return { name: 'air', boundingBox: 'empty' };
        return { name: 'stone', boundingBox: 'block' };
    },
};
const scanner = new TerrainScanAdapter({ world, minY: 90, maxY: 110, defaultStep: 4 });
const result = scanner.query({ center: { x: 0, z: 0 }, radius: 24, resolution: 4, scanStep: 4, maxCells: 256 });
assert.ok(result.cells.length > 0);
assert.ok(result.cells.some(cell => cell.y !== null));
assert.ok(result.edges.length > 0);
const route = scanner.querySurface({ bbox: { minX: -24, maxX: 0, minZ: 0, maxZ: 24 }, resolution: 4, maxCells: 256, scanStep: 4 });
assert.ok(route.cells.every(cell => cell.x >= -24 && cell.x <= 0));
console.log(JSON.stringify({ ok: true, cells: result.cells.length, edges: result.edges.length, isolatedCells: route.cells.length }));
