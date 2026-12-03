import { Vec3 } from 'vec3';
import { createPhysicalNearGoal } from './navigation-goal.js';

const positionOf = value => {
    const p = value?.position ?? value?.pos ?? value;
    if (!p || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y)) || !Number.isFinite(Number(p.z))) return null;
    return { x: Number(p.x), y: Number(p.y), z: Number(p.z) };
};
const clone = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(clone) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)]))) : value;

export async function previewMineflayerPath({ bot, target, range = 1, timeoutMs = 2000, tickTimeoutMs = 50, signal = null } = {}) {
    if (signal?.aborted) return { status: 'cancelled', reason: 'preview_cancelled', path: [] };
    const pathfinder = bot?.pathfinder;
    const movements = pathfinder?.movements;
    const start = positionOf(bot?.entity?.position ?? bot?.entity ?? bot?.position);
    const point = positionOf(target);
    if (!pathfinder || typeof pathfinder.getPathFromTo !== 'function') return { status: 'unavailable', reason: 'pathfinder_preview_unavailable', path: [] };
    if (!movements) return { status: 'unavailable', reason: 'pathfinder_movements_unavailable', path: [] };
    if (!start || !point) return { status: 'blocked', reason: 'invalid_start_or_target', path: [] };
    const GoalNear = bot.mctGoalNear ?? pathfinder.GoalNear ?? pathfinder.goals?.GoalNear;
    if (typeof GoalNear !== 'function') return { status: 'unavailable', reason: 'goal_near_unavailable', path: [] };
    const goal = createPhysicalNearGoal(GoalNear, point, range);
    const startPoint = new Vec3(start.x, start.y, start.z);
    const started = Date.now();
    let generator = null;
    let latest = { status: 'partial', path: [] };
    try {
        generator = pathfinder.getPathFromTo(movements, startPoint, goal, { timeout: timeoutMs, tickTimeout: tickTimeoutMs });
        while (Date.now() - started < timeoutMs) {
            if (signal?.aborted) return { status: 'cancelled', reason: 'preview_cancelled', path: [], start, target: point };
            const next = generator.next();
            if (next.done) break;
            const result = next.value?.result ?? next.value ?? {};
            latest = { status: result.status ?? 'partial', cost: result.cost ?? null, path: Array.isArray(result.path) ? result.path.map(positionOf).filter(Boolean) : [] };
            if (latest.status !== 'partial') break;
            await new Promise(resolve => setImmediate(resolve));
        }
    } catch (error) {
        return { status: 'blocked', pathfinderStatus: 'exception', path: [], elapsedMs: Date.now() - started, start, target: point, reason: error?.code ?? error?.message ?? 'pathfinder_preview_exception' };
    } finally {
        generator?.return?.();
    }
    // A successful empty search means the starting node already satisfies
    // GoalNear. Use the observed start as its endpoint, never invent a path.
    const last = latest.path.at(-1) ?? (latest.status === 'success' ? start : null);
    const endpointDistance = last ? Math.hypot(last.x - point.x, last.y - point.y, last.z - point.z) : Infinity;
    const status = latest.status === 'success' && endpointDistance <= Number(range) + 1e-9 ? 'reachable' : latest.status === 'partial' ? 'unknown' : 'blocked';
    const reason = status === 'reachable' ? null : (latest.status === 'success' ? 'pathfinder_endpoint_not_reached' : `pathfinder_${latest.status}`);
    return { status, pathfinderStatus: latest.status, path: latest.path, cost: latest.cost, elapsedMs: Date.now() - started, start, target: point, endpoint: last ?? null, endpointDistance, alreadyWithinRange: status === 'reachable' && latest.path.length === 0, reason };
}

export default previewMineflayerPath;
