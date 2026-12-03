import { createId } from '../../src/mct/core/ids.js';

// Explicit, opt-in tool fixture for ONE bounded primitive probe. This is not a
// dependency planner, recipe/route selector, or a root-goal verification path.
// Call only after the composition root has supplied the real authority. Owners
// stop/drain their physical driver before releasing or shutting down the host.
export async function openProbeTask(bootstrap, {
    objective,
    planId = createId('probe-plan'),
    taskId = createId('probe-task'),
    acceptance = [{ type: 'world_state', key: 'position' }],
    ttlMs = 180000,
} = {}) {
    if (!bootstrap?.authority || !bootstrap?.runtime?.coordination) throw new TypeError('A Bootstrap with explicit shared authority is required.');
    if (typeof objective !== 'string' || !objective.trim()) throw new TypeError('An explicit bounded probe objective is required.');
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300000) throw new TypeError('Probe lease TTL must be an integer in [1, 300000] ms.');
    const taskRef = { runId: bootstrap.runId, planId, taskId };
    const created = await bootstrap.createPlan({ id: planId, objective, members: [bootstrap.agentId], metadata: { kind: 'bounded_primitive_probe', rootGoal: false }, tasks: [{ id: taskId, description: objective, assignee: bootstrap.agentId, acceptance, metadata: { kind: 'bounded_primitive_probe', rootGoal: false } }] });
    await bootstrap.commitPlan({ planId, expectedRevision: created.plan.revision });
    await bootstrap.commitTask({ taskRef });
    const lease = await bootstrap.acquireTaskLease({ taskRef, ttlMs });
    let released = false;
    return {
        taskRef, lease, kind: 'bounded_primitive_probe', rootGoalVerified: false,
        // Preserve the actual selected capability/input; all execution still uses
        // ProductionBootstrap -> runtime -> authority admission, owner and fence.
        execute: decision => bootstrap.execute(decision, { taskRef, lease }),
        async release() {
            if (released) return { released: true, taskRef };
            await bootstrap.runtime.flush();
            const current = await bootstrap.runtime.getTask({ taskRef });
            if (!current.lease) { released = true; return current; }
            if (current.lease.id !== lease.id || current.lease.fence !== lease.fence || current.lease.owner !== bootstrap.agentId) throw Object.assign(new Error('Probe no longer owns the current lease.'), { code: 'STALE_PROBE_LEASE' });
            const result = await bootstrap.releaseTaskLease({ taskRef, leaseId: lease.id, fence: lease.fence, expectedRevision: current.revision });
            released = true;
            return result;
        },
    };
}
