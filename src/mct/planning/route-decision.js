// Structured route decision boundary. Models select known program-generated IDs; they never invent coordinates.

const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))) : value;
const forbidden = new Set(['x', 'y', 'z', 'target', 'waypoint', 'waypoints', 'coordinates']);
const allowedKinds = new Set(['route_select', 'route_replan', 'terrain_query']);

export function validateRouteDecision(decision, context = {}) {
    const choice = decision?.choice ?? decision;
    if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return { ok: false, code: 'ROUTE_DECISION_OBJECT_REQUIRED' };
    const keys = Object.keys(choice);
    for (const key of keys) if (forbidden.has(key)) return { ok: false, code: 'RAW_COORDINATES_FORBIDDEN', key };
    if (!allowedKinds.has(choice.kind)) return { ok: false, code: 'ROUTE_DECISION_KIND_INVALID' };
    const revision = context.revision ?? null;
    if (choice.revision !== undefined && revision !== null && Number(choice.revision) !== Number(revision)) return { ok: false, code: 'STALE_ROUTE_DECISION', expected: revision, received: choice.revision };
    if (choice.kind === 'terrain_query') {
        const query = choice.query;
        if (!query || typeof query !== 'object' || query.bbox === undefined && query.corridorId === undefined) return { ok: false, code: 'BOUNDED_TERRAIN_QUERY_REQUIRED' };
        if (query.bbox) {
            const area = Math.abs(Number(query.bbox.maxX) - Number(query.bbox.minX)) * Math.abs(Number(query.bbox.maxZ) - Number(query.bbox.minZ));
            if (!Number.isFinite(area) || area > Number(context.maxQueryArea ?? 128 * 128)) return { ok: false, code: 'TERRAIN_QUERY_TOO_LARGE' };
        }
        return { ok: true, kind: choice.kind, query: clone(query), revision };
    }
    const candidateId = choice.candidateId ?? choice.corridorId;
    const candidates = context.candidates ?? [];
    if (!candidateId || !candidates.some(candidate => candidate.id === candidateId)) return { ok: false, code: 'UNKNOWN_ROUTE_CANDIDATE', candidateId: candidateId ?? null };
    const constraints = choice.constraints && typeof choice.constraints === 'object' ? clone(choice.constraints) : {};
    const allowedConstraints = new Set(['maxSlope', 'avoidHazards', 'maxUnknownRatio', 'preferSurface']);
    for (const key of Object.keys(constraints)) if (!allowedConstraints.has(key)) return { ok: false, code: 'ROUTE_CONSTRAINT_INVALID', key };
    return { ok: true, kind: choice.kind, candidateId, constraints, revision };
}

export function routeDecisionContext({ graph, revision = null, maxQueryArea = 128 * 128 } = {}) {
    return { revision, maxQueryArea, candidates: (graph?.candidates ?? []).map(candidate => ({ id: candidate.id, metrics: clone(candidate.metrics), cost: candidate.cost, hazards: clone(candidate.hazards) })) };
}

export default validateRouteDecision;
