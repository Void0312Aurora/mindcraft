// Program-side terrain route graph. LLM selects candidates; this module generates/validates coordinates.

const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))) : value;
const distance = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

export function corridorCost(metrics = {}, constraints = {}) {
    const maxSlope = Number(metrics.maxSlope ?? 0);
    const ascent = Number(metrics.cumulativeAscent ?? 0);
    const descent = Number(metrics.cumulativeDescent ?? 0);
    const hazardCost = Number(metrics.hazards?.length ?? 0) * Number(constraints.hazardWeight ?? 80);
    const unknownCost = Number(metrics.unknownRatio ?? 0) * Number(constraints.unknownWeight ?? 160);
    const slopeLimit = Number(constraints.maxSlope ?? Infinity);
    const slopePenalty = maxSlope > slopeLimit ? (maxSlope - slopeLimit) * 1000 : 0;
    return Number(metrics.distance ?? 0) + ascent * Number(constraints.ascentWeight ?? 2) + descent * Number(constraints.descentWeight ?? 1.5) + maxSlope * Number(constraints.slopeWeight ?? 120) + hazardCost + unknownCost + slopePenalty;
}

export function buildRouteGraph(routePlan, { constraints = {} } = {}) {
    const candidates = (routePlan?.candidates ?? []).map(candidate => ({
        id: candidate.id,
        start: clone(routePlan.start),
        target: clone(routePlan.target),
        waypoints: clone(candidate.waypoints ?? []),
        metrics: clone(candidate.metrics ?? candidate),
        cost: corridorCost(candidate.metrics ?? candidate, constraints),
        hazards: clone(candidate.hazards ?? candidate.metrics?.hazards ?? []),
    }));
    return { revision: routePlan?.revision ?? null, start: clone(routePlan?.start), target: clone(routePlan?.target), nodes: candidates.flatMap(candidate => candidate.waypoints.map((point, index) => ({ id: `${candidate.id}:node:${index}`, point: clone(point), candidateId: candidate.id }))), candidates: candidates.sort((a, b) => a.cost - b.cost) };
}

export function selectRoute(graph, { corridorId = null, candidateId = null, constraints = {} } = {}) {
    const selectedId = candidateId ?? corridorId;
    const candidates = graph?.candidates ?? [];
    const selected = selectedId ? candidates.find(candidate => candidate.id === selectedId) : candidates[0];
    if (!selected) return { ok: false, code: 'ROUTE_CANDIDATE_NOT_FOUND' };
    const cost = corridorCost(selected.metrics, constraints);
    if (Number.isFinite(constraints.maxSlope) && Number(selected.metrics?.maxSlope ?? 0) > Number(constraints.maxSlope)) return { ok: false, code: 'ROUTE_SLOPE_CONSTRAINT', candidateId: selected.id };
    return { ok: true, candidateId: selected.id, waypoints: clone(selected.waypoints), metrics: clone(selected.metrics), cost };
}

export function validateWaypoint(waypoint, { current = null, maxStep = 96, maxRise = 8, maxDrop = 8 } = {}) {
    if (!waypoint || !Number.isFinite(Number(waypoint.x)) || !Number.isFinite(Number(waypoint.y)) || !Number.isFinite(Number(waypoint.z))) return { ok: false, code: 'INVALID_WAYPOINT' };
    if (!current) return { ok: true, waypoint: { x: Number(waypoint.x), y: Number(waypoint.y), z: Number(waypoint.z) } };
    const step = distance(current, waypoint);
    const deltaY = Number(waypoint.y) - Number(current.y);
    if (step > maxStep) return { ok: false, code: 'WAYPOINT_TOO_FAR', step, maxStep };
    if (deltaY > maxRise) return { ok: false, code: 'WAYPOINT_RISE_TOO_HIGH', deltaY, maxRise };
    if (-deltaY > maxDrop) return { ok: false, code: 'WAYPOINT_DROP_TOO_HIGH', deltaY, maxDrop };
    return { ok: true, waypoint: { x: Number(waypoint.x), y: Number(waypoint.y), z: Number(waypoint.z) }, step, deltaY };
}

export function createTerrainRoutePlanner({ atlas = null } = {}) {
    return {
        atlas,
        plan(request = {}) { if (!atlas) throw new Error('TerrainAtlas is required'); return atlas.planRoute(request); },
        graph(routePlan, options = {}) { return buildRouteGraph(routePlan, options); },
        select(graph, decision = {}) { return selectRoute(graph, decision); },
        validate(waypoint, options = {}) { return validateWaypoint(waypoint, options); },
    };
}

export default buildRouteGraph;
