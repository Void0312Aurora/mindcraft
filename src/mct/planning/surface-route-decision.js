// LLM route plan/edit contract. Coordinates are allowed; only unvalidated execution is forbidden.
const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]))) : value;
const kinds = new Set(['route_plan', 'route_edit', 'terrain_query']);
const finite = value => typeof value === 'number' && Number.isFinite(value);

function validateWaypoint(value, { maxTolerance = 64 } = {}) {
    if (!value || !finite(value.x) || !finite(value.z)) return { ok: false, code: 'WAYPOINT_XZ_REQUIRED' };
    if (value.y !== null && value.y !== undefined && !finite(value.y)) return { ok: false, code: 'WAYPOINT_Y_INVALID' };
    const tolerance = Number(value.tolerance ?? 16);
    if (!Number.isFinite(tolerance) || tolerance < 1 || tolerance > maxTolerance) return { ok: false, code: 'WAYPOINT_TOLERANCE_INVALID' };
    return { ok: true, waypoint: { x: Number(value.x), z: Number(value.z), y: value.y === null || value.y === undefined ? null : Number(value.y), tolerance } };
}

export function validateSurfaceRouteDecision(decision, { revision = null, maxQueryArea = 256 * 256, maxWaypoints = 64, maxTolerance = 64, queryBounds = null } = {}) {
    const choice = decision?.choice ?? decision;
    if (!choice || typeof choice !== 'object' || !kinds.has(choice.kind)) return { ok: false, code: 'SURFACE_ROUTE_KIND_INVALID' };
    const incomingRevision = choice.revision ?? choice.baseRevision ?? null;
    if (revision !== null && incomingRevision !== null && Number(incomingRevision) !== Number(revision)) return { ok: false, code: 'STALE_SURFACE_ROUTE_DECISION', expected: revision, received: incomingRevision };
    if (choice.kind === 'terrain_query') {
        const bbox = choice.bbox ?? choice.query?.bbox;
        if (!bbox) return { ok: false, code: 'TERRAIN_QUERY_BBOX_REQUIRED' };
        const area = Math.abs(Number(bbox.maxX) - Number(bbox.minX)) * Math.abs(Number(bbox.maxZ) - Number(bbox.minZ));
        if (!Number.isFinite(area) || area > maxQueryArea) return { ok: false, code: 'TERRAIN_QUERY_TOO_LARGE' };
        if (queryBounds && (bbox.minX < queryBounds.minX || bbox.maxX > queryBounds.maxX || bbox.minZ < queryBounds.minZ || bbox.maxZ > queryBounds.maxZ)) return { ok: false, code: 'TERRAIN_QUERY_OUT_OF_BOUNDS' };
        return { ok: true, kind: choice.kind, bbox: clone(bbox), resolution: Number(choice.resolution ?? choice.query?.resolution ?? 4), revision: incomingRevision };
    }
    if (choice.kind === 'route_plan') {
        if (!Array.isArray(choice.waypoints) || choice.waypoints.length === 0 || choice.waypoints.length > maxWaypoints) return { ok: false, code: 'WAYPOINT_LIST_INVALID' };
        const waypoints = [];
        for (const waypoint of choice.waypoints) { const result = validateWaypoint(waypoint, { maxTolerance }); if (!result.ok) return result; waypoints.push(result.waypoint); }
        return { ok: true, kind: choice.kind, waypoints, revision: incomingRevision };
    }
    if (!Array.isArray(choice.operations) || choice.operations.length > maxWaypoints * 2) return { ok: false, code: 'ROUTE_EDIT_OPERATIONS_INVALID' };
    return { ok: true, kind: choice.kind, baseRevision: incomingRevision, operations: clone(choice.operations), revision: incomingRevision };
}

export { validateWaypoint };
export default validateSurfaceRouteDecision;
