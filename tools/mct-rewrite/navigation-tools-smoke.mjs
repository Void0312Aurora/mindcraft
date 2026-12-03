import assert from 'node:assert/strict';
import { NavigationTools } from '../../src/mct/planning/navigation-tools.js';
import { previewRoute } from '../../src/mct/planning/surface-route-preview.js';
let checked = 0;
const test = async (name, fn) => { await fn(); checked++; console.log(`PASS ${name}`); };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const cell = (x, y = 64, extra = {}) => ({ x, y, z: 0, loaded: true, unknown: false, passable: true, headClear: true, ...extra });
const query = { bbox: { minX: -8, maxX: 8, minZ: -8, maxZ: 8 }, resolution: 4 };
const target = { x: 0.5, y: 65, z: 0.5 };
function fixture(overrides = {}, options = {}) {
    const calls = { observe: [], query: [], preview: [], moves: 0 };
    const adapter = {
        async observe(input) { calls.observe.push(input); return overrides.observe ? overrides.observe(input) : [{ kind: 'self_state', value: { position: target, dimension: 'overworld' } }]; },
        async terrainQuery(input) { calls.query.push(input); return overrides.query ? overrides.query(input) : { revision: 1, cells: overrides.cells ?? [cell(0), cell(4, 65)], edges: [] }; },
        async previewNavigation(input) { calls.preview.push(input); return overrides.preview ? overrides.preview(input) : { status: 'reachable', pathfinderStatus: 'success', path: [target, input.target] }; },
        setGoal() { calls.moves++; throw new Error('Unexpected movement'); },
        navigate() { calls.moves++; throw new Error('Unexpected movement'); },
    };
    return { tools: new NavigationTools({ worldAdapter: adapter, now: () => 1234, ...options }), calls };
}
await test('observations and async shapes', async () => {
    for (const raw of [[{ kind: 'self_state', value: { position: target, dimension: 'overworld' } }], { observations: [{ type: 'self_state', payload: { position: target, dimension: 'overworld' } }] }, { ok: true, value: [{ kind: 'self_state', payload: { position: target, dimension: 'overworld' } }] }, { position: target, dimension: 'overworld' }]) {
        const result = await fixture({ observe: async () => raw }).tools.observe();
        assert.equal(result.status, 'observed'); assert.deepEqual(result.position, target); assert.equal(result.dimension, 'overworld');
    }
});
await test('explicit feet no network no movement', async () => {
    const { tools, calls } = fixture(); const point = { x: 9.25, y: 60.1, z: -5.3 };
    const result = await tools.preview({ target: point }); assert.equal(result.status, 'reachable'); assert.deepEqual(result.target, point); assert.deepEqual(calls.preview[0].target, point); assert.equal(calls.query.length, 0); assert.equal(calls.moves, 0);
});
await test('no network requests information', async () => {
    const { tools, calls } = fixture(); assert.equal((await tools.preview({ target: { x: 0, z: 0, y: null } })).status, 'information_required'); assert.equal(calls.preview.length, 0);
});
await test('one ground offset and real dry-run despite coarse blocked', async () => {
    const { tools, calls } = fixture(); const { network } = await tools.terrainQuery(query); const waypoint = { x: 4.5, y: null, z: 0.5, tolerance: 1 };
    assert.equal(previewRoute(network, { position: target, waypoints: [waypoint] }).status, 'blocked');
    const result = await tools.preview({ target: waypoint }); assert.equal(result.status, 'reachable'); assert.deepEqual(result.target, { x: 4.5, y: 66, z: 0.5 }); assert.equal(result.requested.y, null); assert.equal(calls.moves, 0);
});
await test('unknown loaded and standability requirements', async () => {
    for (const sample of [cell(0, 64, { unknown: true }), cell(0, 64, { loaded: false }), cell(0, null), cell(0, 64, { headClear: false }), cell(0, 64, { passable: false }), cell(4)]) {
        const { tools, calls } = fixture({ cells: [sample] }); await tools.terrainQuery(query); assert.equal((await tools.preview({ target: { x: 0, z: 0, y: null, tolerance: 1 } })).status, 'unknown'); assert.equal(calls.preview.length, 0);
    }
    const { tools } = fixture(); await tools.terrainQuery(query); assert.equal((await tools.preview({ target: { x: 0, z: 0, y: null, tolerance: 0.25 } })).status, 'unknown');
});
await test('invalid fields before any preview', async () => {
    const { tools, calls } = fixture();
    for (const input of [null, {}, { target: { x: null, y: 64, z: 0 } }, { target: { x: Infinity, y: 64, z: 0 } }, { target: { ...target, y: NaN } }, { target, range: 0 }, { target, timeoutMs: 0 }, { target, timeoutMs: 10001 }, { target: { ...target, tolerance: -1 } }]) assert.equal((await tools.preview(input)).status, 'invalid_input'); assert.equal(calls.preview.length, 0);
});
await test('query budgets reject before scan', async () => {
    const { tools, calls } = fixture();
    for (const input of [null, {}, { bbox: { minX: 4, maxX: 0, minZ: 0, maxZ: 8 } }, { bbox: { minX: 0, maxX: Infinity, minZ: 0, maxZ: 8 } }, { bbox: { minX: 0, maxX: 300, minZ: 0, maxZ: 300 } }, { ...query, resolution: 0 }, { ...query, resolution: NaN }, { ...query, resolution: 0.5 }, { ...query, maxCells: 2048 }, { ...query, maxCells: 0 }, { ...query, maxCells: 1.5 }, { ...query, resolution: 1, maxCells: 100 }, { ...query, scanStep: 0 }, { bbox: { minX: 0, maxX: 128, minZ: 0, maxZ: 128 }, resolution: 16, scanStep: 1, maxCells: 81 }]) assert.equal((await tools.terrainQuery(input)).status, 'invalid_input'); assert.equal(calls.query.length, 0);
});
await test('query cache isolation and detached return', async () => {
    const { tools, calls } = fixture({ cells: [cell(0), cell(4), cell(8), cell(1000)] });
    await tools.terrainQuery({ center: { x: 0, z: 0 }, radius: 8, resolution: 4 }); assert.deepEqual(calls.query[0].bbox, query.bbox);
    const result = await tools.terrainQuery({ bbox: { minX: 0, maxX: 4, minZ: 0, maxZ: 4 }, resolution: 4 }); assert.equal(result.network.cells.length, 2); result.network.cells[0].y = 999; assert.equal(tools.latestNetwork.cells[0].y, 64);
    await tools.terrainQuery({ bbox: { minX: 4, maxX: 8, minZ: 0, maxZ: 4 }, resolution: 4 }); assert.deepEqual(tools.latestNetwork.cells.map(c => c.x), [4, 8]);
});
await test('timeouts and partials preserve uncertainty', async () => {
    for (const raw of [{ status: 'blocked', pathfinderStatus: 'timeout', reason: 'pathfinder_timeout', path: [] }, { status: 'timeout' }]) {
        const result = await fixture({ preview: () => raw }).tools.preview({ target }); assert.equal(result.status, 'timeout'); assert.equal(result.ok, false); assert.deepEqual(result.preview, raw);
    }
    assert.equal((await fixture({ preview: () => ({ status: 'unknown', pathfinderStatus: 'partial' }) }).tools.preview({ target })).status, 'unknown');
});
await test('wall timeout ignores late result', async () => {
    const pending = deferred(); const { tools, calls } = fixture({ preview: () => pending.promise }); const result = await tools.preview({ target, timeoutMs: 5 });
    assert.equal(result.status, 'timeout'); assert.equal(calls.preview[0].signal.aborted, true); pending.resolve({ status: 'reachable' }); await Promise.resolve(); assert.equal(result.status, 'timeout');
});
await test('preabort skips all adapters', async () => {
    const { tools, calls } = fixture(); const controller = new AbortController(); controller.abort();
    for (const result of [await tools.observe({}, { signal: controller.signal }), await tools.terrainQuery(query, { signal: controller.signal }), await tools.preview({ target }, { signal: controller.signal })]) assert.equal(result.status, 'cancelled'); assert.equal(calls.observe.length + calls.query.length + calls.preview.length, 0);
});
await test('inflight abort ignores late facts and cache mutation', async () => {
    for (const name of ['observe', 'query', 'preview']) {
        const pending = deferred(); const { tools, calls } = fixture({ [name]: () => pending.promise }); const controller = new AbortController();
        const operation = name === 'observe' ? tools.observe({}, { signal: controller.signal }) : name === 'query' ? tools.terrainQuery(query, { signal: controller.signal }) : tools.preview({ target }, { signal: controller.signal });
        await Promise.resolve(); controller.abort(); const result = await operation; assert.equal(result.status, 'cancelled'); assert.equal(calls[name][0].signal.aborted, true);
        pending.resolve(name === 'query' ? { revision: 99, cells: [cell(0)], edges: [] } : name === 'observe' ? [{ kind: 'self_state', value: { position: target } }] : { status: 'reachable' });
        await Promise.resolve(); await Promise.resolve(); assert.equal(result.status, 'cancelled'); assert.equal(tools.latestNetwork, null);
    }
});
await test('older concurrent query cannot overwrite newer network', async () => {
    const pending = deferred(); let index = 0; const { tools } = fixture({ query: () => ++index === 1 ? pending.promise : { revision: 2, cells: [cell(4)], edges: [] } });
    const older = tools.terrainQuery(query); await Promise.resolve(); assert.equal((await tools.terrainQuery(query)).ok, true); pending.resolve({ revision: 1, cells: [cell(0)], edges: [] }); assert.equal((await older).status, 'stale'); assert.equal(tools.latestNetwork.revision, 2);
});
await test('structured failures and constructor bounds', async () => {
    const tools = new NavigationTools({ worldAdapter: {} }); assert.equal((await tools.observe()).status, 'unavailable'); assert.equal((await tools.terrainQuery(query)).status, 'unavailable'); assert.equal((await tools.preview({ target })).status, 'unavailable');
    assert.equal((await fixture({ preview: () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); } }).tools.preview({ target })).status, 'timeout'); assert.equal((await fixture({ query: () => { throw new Error('scan failed'); } }).tools.terrainQuery(query)).status, 'failed');
    for (const option of [{ maxCells: 0 }, { maxCells: 1.5 }, { maxQueryArea: Infinity }, { previewTimeoutMs: 0 }, { maxPreviewTimeoutMs: 2 }, { now: 0 }]) assert.throws(() => new NavigationTools({ worldAdapter: {}, ...option }), TypeError);
});
await test('actual tool limits and first-live-run error are explicit', async () => {
    const { tools, calls } = fixture();
    const limits = tools.describeLimits();
    assert.equal(limits.route_preview.timeoutMs.maximum, 10000);
    assert.equal(limits.route_preview.timeoutMs.default, 5000);
    const result = await tools.preview({ target: { x: -64, z: 32, y: null }, timeoutMs: 15000 });
    assert.equal(result.reason, 'invalid_preview_budget');
    assert.equal(result.error.field, 'timeoutMs');
    assert.equal(result.error.received, 15000);
    assert.equal(result.error.allowed.maximum, 10000);
    assert.ok(result.error.message.includes('y=null is unrelated'));
    assert.equal(calls.preview.length, 0);
    assert.equal((await tools.preview({ target: { x: -64, z: 32, y: null } })).status, 'information_required', 'null Y is valid independently of the timeout');
    for (const [input, field] of [[{ target, range: null }, 'range'], [{ target, timeoutMs: null }, 'timeoutMs'], [{ target: { ...target, tolerance: 0 } }, 'target.tolerance'], [{ target, position: { x: 0 } }, 'position']]) assert.equal((await tools.preview(input)).error.field, field);
    const changed = fixture({}, { previewTimeoutMs: 200, maxPreviewTimeoutMs: 700, maxCells: 25, maxQueryArea: 256 }).tools.describeLimits();
    assert.equal(changed.route_preview.timeoutMs.maximum, 700);
    assert.equal(changed.route_preview.timeoutMs.default, 200);
    assert.equal(changed.terrain_query.maxCells, 25);
});
await test('query errors expose exact grid facts without changing requests', async () => {
    const { tools, calls } = fixture();
    const result = await tools.terrainQuery({ bbox: { minX: 0, maxX: 128, minZ: 0, maxZ: 128 }, resolution: 1 });
    assert.equal(result.error.field, 'bbox/resolution');
    assert.equal(result.error.details.estimatedCells, 129 * 129);
    assert.equal(result.error.allowed.maxCells, tools.maxCells);
    assert.ok(result.error.details.formula.includes('floor'));
    assert.equal((await tools.terrainQuery({ ...query, resolution: 0 })).error.field, 'resolution');
    assert.equal((await tools.terrainQuery({ ...query, maxCells: 99999 })).error.field, 'maxCells');
    assert.equal(calls.query.length, 0);
});
console.log(JSON.stringify({ ok: true, checked, source: 'offline-navigation-tools', realMinecraft: false, paidModels: false }));
