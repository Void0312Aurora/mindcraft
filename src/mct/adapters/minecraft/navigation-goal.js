// Mineflayer searches integer foot cells but moves the body near cell centres.
// Keep its local search goal strictly inside the requested physical radius;
// never widen the caller's final world-distance acceptance to hide rounding.
export function createPhysicalNearGoal(GoalNear, target, range = 1) {
    const radius = Number(range);
    if (typeof GoalNear !== 'function' || !target || !['x', 'y', 'z'].every(key => Number.isFinite(target[key])) || !Number.isFinite(radius) || radius <= 0) throw Object.assign(new Error('Navigation requires a finite target and positive arrival radius.'), { code: 'INVALID_TARGET' });
    const goal = new GoalNear(target.x, target.y, target.z, radius);
    const interiorRadius = Math.max(0, radius - Math.min(0.2, radius / 4));
    const distance = node => Math.hypot(node.x + 0.5 - target.x, node.y - target.y, node.z + 0.5 - target.z);
    goal.isEnd = node => distance(node) <= interiorRadius;
    goal.heuristic = node => Math.max(0, distance(node) - interiorRadius);
    return goal;
}
export default createPhysicalNearGoal;
