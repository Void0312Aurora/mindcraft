// Preview LLM-proposed coarse waypoints against a SurfaceNetwork.
// Preview never mutates the world and never replaces the model's route with a hidden corridor.

const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]))) : value;
const key = (x, z) => `${x},${z}`;
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

function nearestCell(cells, point, { passableOnly = false } = {}) {
    let best = null;
    let bestDistance = Infinity;
    for (const cell of cells) {
        if (passableOnly && (!cell.passable || cell.unknown || !cell.loaded)) continue;
        const d = distance(cell, point);
        if (d < bestDistance) { best = cell; bestDistance = d; }
    }
    return best ? { cell: best, distance: bestDistance } : null;
}

function graphIndex(network) {
    const cells = network?.cells ?? [];
    const cellsByKey = new Map(cells.map(cell => [key(cell.x, cell.z), cell]));
    const adjacency = new Map(cells.map(cell => [key(cell.x, cell.z), []]));
    for (const edge of network?.edges ?? []) {
        const from = key(edge.from[0], edge.from[1]);
        const to = key(edge.to[0], edge.to[1]);
        if (!adjacency.has(from) || !adjacency.has(to)) continue;
        adjacency.get(from).push({ key: to, edge });
        adjacency.get(to).push({ key: from, edge: { ...edge, from: edge.to, to: edge.from } });
    }
    return { cells, cellsByKey, adjacency };
}

function findPath(network, startCell, goalCell) {
    const { cellsByKey, adjacency } = graphIndex(network);
    if (!startCell || !goalCell) return { status: 'blocked', reason: 'surface_not_found', path: [] };
    const start = key(startCell.x, startCell.z);
    const goal = key(goalCell.x, goalCell.z);
    const open = new Set([start]);
    const cameFrom = new Map();
    const score = new Map([[start, 0]]);
    const estimate = cell => distance(cell, goalCell);
    const fScore = new Map([[start, estimate(startCell)]]);
    while (open.size) {
        let current = null;
        for (const item of open) if (current === null || (fScore.get(item) ?? Infinity) < (fScore.get(current) ?? Infinity)) current = item;
        if (current === goal) {
            const path = [];
            let cursor = current;
            while (cursor) { path.unshift(clone(cellsByKey.get(cursor))); cursor = cameFrom.get(cursor); }
            return { status: 'reachable', path, cost: score.get(goal) ?? 0 };
        }
        open.delete(current);
        for (const next of adjacency.get(current) ?? []) {
            if (!next.edge.passable) continue;
            const nextCell = cellsByKey.get(next.key);
            const tentative = (score.get(current) ?? Infinity) + Number(next.edge.distance ?? 1) + Math.abs(Number(nextCell.y ?? 0) - Number(cellsByKey.get(current)?.y ?? 0));
            if (tentative < (score.get(next.key) ?? Infinity)) {
                cameFrom.set(next.key, current);
                score.set(next.key, tentative);
                fScore.set(next.key, tentative + estimate(nextCell));
                open.add(next.key);
            }
        }
    }
    const failure = cellsByKey.get(start);
    return { status: 'blocked', reason: 'no_connected_surface_path', path: [], failurePoint: failure ? clone(failure) : null };
}

export function previewRoute(network, { position = null, waypoints = [], defaultTolerance = 16, maxWaypointCount = 64 } = {}) {
    const boundedWaypoints = (Array.isArray(waypoints) ? waypoints : []).slice(0, maxWaypointCount);
    const { cells } = graphIndex(network);
    let current = position ? nearestCell(cells, position, { passableOnly: true })?.cell : null;
    const segments = [];
    let status = 'reachable';
    for (let index = 0; index < boundedWaypoints.length; index += 1) {
        const requested = boundedWaypoints[index] ?? {};
        const tolerance = Math.max(1, Number(requested.tolerance ?? defaultTolerance) || defaultTolerance);
        const targetPoint = { x: Number(requested.x), z: Number(requested.z) };
        if (!Number.isFinite(targetPoint.x) || !Number.isFinite(targetPoint.z)) {
            segments.push({ index, requested: clone(requested), status: 'blocked', reason: 'invalid_waypoint' });
            status = 'blocked';
            break;
        }
        const resolved = nearestCell(cells, targetPoint, { passableOnly: true });
        if (!resolved || resolved.distance > tolerance) {
            segments.push({ index, requested: clone(requested), status: 'blocked', reason: resolved ? 'no_passable_surface_in_tolerance' : 'surface_unknown', failurePoint: resolved?.cell ? clone(resolved.cell) : null });
            status = 'blocked';
            break;
        }
        if (!current) current = nearestCell(cells, targetPoint, { passableOnly: true })?.cell;
        const preview = findPath(network, current, resolved.cell);
        const segment = { index, requested: clone(requested), resolved: clone(resolved.cell), tolerance, status: preview.status, path: preview.path, cost: preview.cost ?? null, reason: preview.reason ?? null, failurePoint: preview.failurePoint ?? null };
        segments.push(segment);
        if (preview.status !== 'reachable') { status = 'blocked'; break; }
        current = resolved.cell;
    }
    return { kind: 'route_preview', revision: network?.revision ?? null, status, segments, finalPosition: current ? clone(current) : clone(position), waypointCount: boundedWaypoints.length };
}

export function applyRouteEdit(waypoints = [], operations = [], { maxWaypoints = 64 } = {}) {
    const result = (Array.isArray(waypoints) ? waypoints : []).map(clone);
    for (const operation of operations ?? []) {
        const index = Number(operation.index);
        if (operation.op === 'insert') result.splice(Math.max(0, Math.min(result.length, Number(operation.after) + 1 || 0)), 0, clone(operation.waypoint));
        else if (operation.op === 'replace' && Number.isInteger(index) && index >= 0 && index < result.length) result[index] = clone(operation.waypoint);
        else if (operation.op === 'remove' && Number.isInteger(index) && index >= 0 && index < result.length) result.splice(index, 1);
    }
    return result.slice(0, maxWaypoints);
}

export { nearestCell, findPath, graphIndex };
export default previewRoute;
