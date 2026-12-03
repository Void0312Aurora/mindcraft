import pf from 'mineflayer-pathfinder';
import { setImmediate } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { Vec3 } from 'vec3';
import { targetDistance } from '../../utils/spatial_targets.js';
import { getCaveContextAt } from './world.js';
export { TARGET_MODES, coordinateTarget, targetDistance } from '../../utils/spatial_targets.js';

export const MOVEMENT_POLICIES = ['walk', 'dig', 'build', 'dig_build'];
export const TERRAIN_POLICIES = ['none', 'surface'];
const point = p => ({ x: p.x, y: p.y, z: p.z });
const rounded = n => Math.round(n * 100) / 100;

// Like upstream GoalNear, coordinates identify standing cells. Radius zero
// means occupying that cell, not reaching an impossible exact floating point.
// Search, execution and the final action check use this same predicate.
export class CoordinateGoal extends pf.goals.Goal {
    constructor(target) {
        super();
        Object.assign(this, target);
        this.rangeSq = target.radius ** 2;
    }

    heuristic(node) {
        const horizontal = Math.max(0, targetDistance(node, this) - this.radius);
        // Area goals intentionally remain height-unconstrained at arrival, but
        // a travel route should not choose a large vertical detour when an
        // equally reachable route stays near the bot's current elevation.
        // This is a preference only; digging/building remains available when
        // the terrain requires it.
        const verticalPreference = this.mode === 'area' && Number.isFinite(this.preferred_y)
            ? Math.abs(Math.floor(node.y) - this.preferred_y) * (this.vertical_weight ?? 0.6)
            : 0;
        return horizontal + verticalPreference;
    }

    isEnd(node) {
        return targetDistance(node, this) <= this.radius;
    }
}

// Upstream picks the fastest item even if it cannot harvest this block (e.g.
// a gold pick for an ore requiring iron). Use the fastest eligible tool for
// both route costs and execution, restoring the original when this skill ends.
export function useNavigationHarvestTools(bot) {
    const original = bot.pathfinder.bestHarvestTool;
    const select = block => {
        let best = null;
        let fastest = block.canHarvest(null) ? block.digTime(null, false, false, false, [], bot.entity.effects) : Infinity;
        for (const item of bot.inventory.items()) {
            if (!block.canHarvest(item.type)) continue;
            const time = block.digTime(item.type, false, false, false, item.enchants || [], bot.entity.effects);
            if (time < fastest) { fastest = time; best = item; }
        }
        return best;
    };
    bot.pathfinder.bestHarvestTool = select;
    return () => { if (bot.pathfinder.bestHarvestTool === select) bot.pathfinder.bestHarvestTool = original; };
}

export function applyMovementPolicy(movements, policy) {
    if (!MOVEMENT_POLICIES.includes(policy)) throw new Error(`Movement policy must be ${MOVEMENT_POLICIES.join(', ')}.`);
    movements.canDig = policy === 'dig' || policy === 'dig_build';
    const canBuild = policy === 'build' || policy === 'dig_build';
    movements.allow1by1towers = canBuild;
    if (!canBuild) movements.scafoldingBlocks = [];
    movements.digCost = 10;
    movements.placeCost = 2;
    // Execution refuses blocks that cannot be harvested with available tools.
    // Search must apply the same restriction, rather than planning a tunnel
    // that the digging guard will stop every time.
    movements.navigationToolRejections = new Set();
    const safeToBreak = movements.safeToBreak.bind(movements);
    movements.safeToBreak = block => {
        if (!safeToBreak(block)) return false;
        const tool = movements.bot.pathfinder.bestHarvestTool(block);
        if (block.canHarvest(tool?.type ?? null)) return true;
        if (movements.navigationToolRejections.size < 16) movements.navigationToolRejections.add(block.name);
        return false;
    };
    return movements;
}

function terrainPoint(node) {
    return new Vec3(Math.floor(node.x) + 0.5, Math.floor(node.y), Math.floor(node.z) + 0.5);
}

/**
 * Decide whether a pathfinder standing cell is valid for ordinary overland
 * travel.  This is shared by route search and can be called by diagnostics so
 * a route cannot be accepted by search and rejected later by execution.
 */
export function terrainNodeAllowed(bot, node, {
    terrain = 'none',
    baselineY = Math.floor(bot.entity.position.y),
    maxDrop = 3,
    maxRise = 32,
    currentContext = null,
    contextCache = null,
} = {}) {
    if (terrain === 'none') return { allowed: true, reason: null, context: null };
    if (!TERRAIN_POLICIES.includes(terrain)) throw new Error(`Terrain policy must be ${TERRAIN_POLICIES.join(', ')}.`);
    const y = Math.floor(node.y);
    if (y < baselineY - maxDrop) return { allowed: false, reason: `drop>${maxDrop}`, context: null };
    if (y > baselineY + maxRise) return { allowed: false, reason: `rise>${maxRise}`, context: null };

    const cacheKey = `${Math.floor(node.x)},${y},${Math.floor(node.z)}`;
    let context = contextCache?.get(cacheKey);
    if (!context) {
        context = getCaveContextAt(bot, terrainPoint(node), { radius: 1, roofScan: 8 });
        contextCache?.set(cacheKey, context);
    }
    const current = currentContext || getCaveContextAt(bot, bot.entity.position, { radius: 1, roofScan: 8 });
    const currentY = Math.floor(bot.entity.position.y);
    // If already underground, only permit cave-risk cells while climbing out.
    // Horizontal/downward travel inside a cave is never a valid surface route.
    if (context.likelyCave && current.likelyCave && y > currentY)
        return { allowed: true, reason: 'cave_escape_upward_progress', context };
    if (current.likelyCave && context.likelyCave)
        return { allowed: false, reason: 'cave_escape_requires_upward_progress', context };
    if (context.likelyCave)
        return { allowed: false, reason: 'likely_cave', context };
    return { allowed: true, reason: null, context };
}

/**
 * Add a terrain constraint to a movement object.  The wrapper is installed on
 * the exact movement object used for both preview and execution.
 */
export function applyTerrainPolicy(movements, bot, {
    terrain = 'none',
    baselineY = Math.floor(bot.entity.position.y),
    maxDrop = 3,
    maxRise = 32,
} = {}) {
    if (!TERRAIN_POLICIES.includes(terrain)) throw new Error(`Terrain policy must be ${TERRAIN_POLICIES.join(', ')}.`);
    movements.navigationTerrainRejections = new Set();
    if (terrain === 'none') return movements;
    const cache = new Map();
    const currentContext = getCaveContextAt(bot, bot.entity.position, { radius: 1, roofScan: 8 });
    const getNeighbors = movements.getNeighbors.bind(movements);
    movements.getNeighbors = node => getNeighbors(node).filter(candidate => {
        const result = terrainNodeAllowed(bot, candidate, { terrain, baselineY, maxDrop, maxRise, currentContext, contextCache: cache });
        if (!result.allowed && movements.navigationTerrainRejections.size < 64)
            movements.navigationTerrainRejections.add(`${result.reason}@${Math.floor(candidate.x)},${Math.floor(candidate.y)},${Math.floor(candidate.z)}`);
        return result.allowed;
    });
    movements.navigationTerrain = { terrain, baselineY, maxDrop, maxRise, currentContext };
    return movements;
}

export function findSurfaceTarget(bot, radius = 12, { maxVerticalDelta = null } = {}) {
    const origin = bot.entity.position.floored();
    const minY = bot.game.minY ?? -64;
    const maxY = minY + (bot.game.height ?? 384) - 1;
    const air = block => block && ['air', 'cave_air', 'void_air'].includes(block.name);
    const clear = block => block && (air(block) || block.boundingBox === 'empty'
        && !['water', 'lava', 'fire', 'soul_fire', 'sweet_berry_bush', 'powder_snow'].includes(block.name));
    for (let r = 0; r <= radius; r++) {
        const candidates = [];
        for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            for (let y = maxY; y >= minY; y--) {
                if (maxVerticalDelta !== null && Math.abs((y + 1) - origin.y) > maxVerticalDelta) continue;
                const block = bot.blockAt(new Vec3(origin.x + dx, y, origin.z + dz), false);
                // Do not infer an open sky through unknown/unloaded terrain.
                if (!block) break;
                if (air(block) || block.name.endsWith('_leaves') || block.boundingBox === 'empty' && !['water', 'lava'].includes(block.name)) continue;
                // The first substantial obstruction is the exposed floor or a
                // rejected column, never a lower cave floor under a solid roof.
                if (block.boundingBox !== 'block' || /(?:_log|_wood|_stem|_hyphae|_leaves)$/.test(block.name)
                    || ['pointed_dripstone', 'magma_block', 'cactus', 'campfire', 'soul_campfire'].includes(block.name)) break;
                // A standing-cell target at y+1 needs a full top at that height;
                // bottom slabs, fences, etc. cannot satisfy that contract.
                if (!block.shapes?.some(([x1, , z1, x2, y2, z2]) => x1 === 0 && z1 === 0 && x2 === 1 && y2 === 1 && z2 === 1)) break;
                const feet = bot.blockAt(block.position.offset(0, 1, 0), false);
                const head = bot.blockAt(block.position.offset(0, 2, 0), false);
                if (clear(feet) && clear(head)) candidates.push(block.position.offset(0.5, 1, 0.5));
                break;
            }
        }
        if (candidates.length) return candidates.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))[0];
    }
    return null;
}

export async function previewPath(bot, movements, goal, { budgetMs = 1000, tickMs = 10 } = {}) {
    const started = performance.now();
    const generator = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, {
        timeout: budgetMs, tickTimeout: tickMs,
    });
    let result = { status: 'partial', path: [] };
    try {
        while (performance.now() - started < budgetMs) {
            if (bot.interrupt_code) throw new Error('Navigation cancelled during route preview.');
            const next = generator.next();
            if (next.done) break;
            result = next.value.result;
            if (result.status !== 'partial') break;
            await setImmediate();
        }
        if (bot.interrupt_code) throw new Error('Navigation cancelled during route preview.');
        // A partial is unknown, never evidence for changing movement policy.
        return { status: result.status, cost: result.cost ?? null, route_points: result.path?.length ?? 0,
            elapsed_ms: rounded(performance.now() - started) };
    } finally {
        generator.return?.();
    }
}

// Unlike upstream goto(), an empty partial/timeout path is not success. Do
// not leave a goal running after returning a failed action to its caller.
export function navigateToGoal(bot, goal, reached = () => goal.isEnd(bot.entity.position.floored()), options = {}) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 0;
        let deadline;
        const finish = error => {
            if (settled) return;
            settled = true;
            if (deadline) clearTimeout(deadline);
            for (const [name, fn] of listeners) bot.off(name, fn);
            // Pathfinder finishes its own event handler before the next skill.
            setImmediate().then(() => {
                if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
                error ? reject(error) : resolve(true);
            }).catch(reject);
        };
        const listeners = [
            ['goal_reached', g => { if (g === goal) finish(reached() ? null : new Error('Pathfinder arrival did not satisfy the requested target.')); }],
            ['path_update', result => {
                if (result.status === 'noPath' || result.status === 'timeout') finish(new Error(`Navigation search ${result.status}; requested target was not reached.`));
                else if (result.status === 'success' && !result.path?.length) finish(reached() ? null : new Error('Empty route did not satisfy the requested target.'));
            }],
            ['goal_updated', g => { if (g !== goal) finish(new Error('Navigation target changed.')); }],
            ['path_stop', () => finish(new Error('Navigation was stopped.'))],
            ['end', () => finish(new Error('Disconnected during navigation.'))],
            ['physicsTick', () => {
                if (bot.interrupt_code) finish(new Error('Navigation cancelled.'));
                // Dynamic pathfinder goals intentionally suppress goal_reached.
                // A finite skill still finishes when its owned target is met.
                else if (options.dynamic === true && bot.pathfinder.goal === goal && reached()) finish();
            }],
            ['mct_navigation', event => { if (event.phase === 'cancel_requested') finish(new Error('Navigation cancelled.')); }],
            ['mct_navigation_fault', error => finish(error)],
        ];
        for (const [name, fn] of listeners) bot.on(name, fn);
        if (timeoutMs) {
            deadline = setTimeout(() => finish(new Error(`Navigation recovery timed out after ${timeoutMs} ms.`)), timeoutMs);
        }
        if (bot.interrupt_code) finish(new Error('Navigation cancelled.'));
        else if (reached()) finish();
        else {
            try { bot.pathfinder.setGoal(goal, options.dynamic === true); }
            catch (error) { finish(error); }
        }
    });
}

const inventoryCounts = bot => {
    const counts = {};
    for (const item of bot.inventory?.items?.() || []) counts[item.name] = (counts[item.name] || 0) + item.count;
    return counts;
};

export function startNavigation(bot, target, policy) {
    const started = Date.now();
    const initial = point(bot.entity.position);
    const inventory = inventoryCounts(bot);
    const hasDistance = Number.isFinite(target.x) && Number.isFinite(target.z);
    const distance = () => hasDistance ? targetDistance(bot.entity.position, target) : null;
    const samples = [{ at: started, distance: distance() }];
    let bestDistance = distance();
    let lastProgressAt = started;
    const onTick = () => {
        const now = Date.now();
        const remaining = distance();
        if (remaining !== null && remaining < bestDistance) {
            bestDistance = remaining;
            lastProgressAt = now;
        }
        if (now - samples.at(-1).at < 1000) return;
        samples.push({ at: now, distance: remaining });
        while (samples.length > 1 && now - samples[0].at > 10000) samples.shift();
    };
    const record = { active: true, started_at: started, target, policy, initial_position: initial,
        reset_counts: {}, last_search: null, preview: null, cancellation: null };
    bot.navigation = record;
    const onPath = result => {
        record.last_search = { status: result.status, route_points: result.path?.length || 0,
            elapsed_ms: Number.isFinite(result.time) ? rounded(result.time) : null };
    };
    const onBlock = (oldBlock, newBlock) => {
        if (!oldBlock || !newBlock || oldBlock.type === newBlock.type) return;
        record.last_block_change = { at: Date.now(), position: point(newBlock.position), from: oldBlock.name, to: newBlock.name };
    };
    const onReset = reason => {
        record.reset_counts[reason] = (record.reset_counts[reason] || 0) + 1;
        record.last_reset = { reason, at: Date.now() };
    };
    record.sample = () => {
        const current = inventoryCounts(bot);
        const delta = {};
        for (const name of new Set([...Object.keys(inventory), ...Object.keys(current)])) {
            const change = (current[name] || 0) - (inventory[name] || 0);
            if (change) delta[name] = change;
        }
        const remaining = distance();
        return { active: record.active, started_at: started, elapsed_seconds: rounded((Date.now() - started) / 1000),
            target: { ...target }, policy, position: point(bot.entity.position), remaining_distance: remaining === null ? null : rounded(remaining),
            progress: remaining === null ? null : rounded(targetDistance(initial, target) - remaining),
            recent_progress: remaining === null ? null : rounded(samples[0].distance - remaining),
            recent_window_seconds: rounded((Date.now() - samples[0].at) / 1000),
            seconds_since_best_distance: remaining === null ? null : rounded((Date.now() - lastProgressAt) / 1000),
            reset_counts: { ...record.reset_counts }, last_search: record.last_search, preview: record.preview,
            inventory_delta: delta, tool_rejections: [...(bot.pathfinder.movements?.navigationToolRejections || [])],
            terrain_rejections: [...(bot.pathfinder.movements?.navigationTerrainRejections || [])],
            cancellation: record.cancellation, last_reset: record.last_reset || null,
            last_block_change: record.last_block_change || null };
    };
    const listeners = [['path_update', onPath], ['path_reset', onReset], ['blockUpdate', onBlock], ['physicsTick', onTick]];
    for (const [name, fn] of listeners) bot.on(name, fn);
    bot.emit('mct_navigation', { phase: 'started', ...record.sample() });
    return {
        preview(result) { record.preview = result; },
        finish(outcome, error = null) {
            if (!record.active) return;
            for (const [name, fn] of listeners) bot.off(name, fn);
            record.active = false;
            const snapshot = { ...record.sample(), outcome, error: error?.message || null, finished_at: Date.now() };
            delete record.sample;
            Object.assign(record, snapshot);
            bot.emit('mct_navigation', { phase: 'ended', ...snapshot });
        },
    };
}

export function navigationSnapshot(bot) {
    const record = bot?.navigation;
    if (!record) return null;
    if (record.sample) return record.sample();
    const { initial_position, ...snapshot } = record;
    return snapshot;
}

export function cancelNavigation(bot, reason = '', nextIntent = '') {
    if (!bot.navigation?.active || bot.navigation.cancellation) return;
    bot.navigation.cancellation = { reason: reason || 'Agent did not state a reason.', next_intent: nextIntent || null, at: Date.now() };
    bot.emit('mct_navigation', { phase: 'cancel_requested', ...navigationSnapshot(bot) });
}

export function describeNavigation(bot) {
    const state = navigationSnapshot(bot);
    if (!state) return 'Navigation: none.';
    const t = state.target;
    const where = t.mode === 'area' ? `area x=${t.x}, z=${t.z}, radius=${t.radius}; height unconstrained`
        : t.mode === 'position' ? `position ${t.x},${t.y},${t.z}, radius=${t.radius}` : t.description;
    const terrain = t?.terrain && t.terrain !== 'none' ? `; terrain=${t.terrain}` : '';
    return `Navigation ${state.active ? 'RUNNING' : state.outcome || 'ended'}: ${where}${terrain}; policy=${state.policy}; ${state.elapsed_seconds}s; ` +
        `remaining=${state.remaining_distance ?? 'unknown'}, net progress=${state.progress ?? 'unknown'} blocks; ` +
        `recent progress=${state.recent_progress ?? 'unknown'} in ${state.recent_window_seconds}s; seconds since best distance=${state.seconds_since_best_distance ?? 'unknown'}. ` +
        `Search=${state.last_search?.status || state.preview?.status || 'not started'} (partial means unfinished). ` +
        `Resets=${JSON.stringify(state.reset_counts)}. Inventory changes=${JSON.stringify(state.inventory_delta)} (not necessarily construction). ` +
        `Blocks excluded for missing harvest tools=${JSON.stringify(state.tool_rejections)}; terrain exclusions=${JSON.stringify(state.terrain_rejections || [])}.` +
        (state.error ? ` Result: ${state.error}` : '') +
        (state.cancellation ? ` Cancel reason: ${state.cancellation.reason}; next intent: ${state.cancellation.next_intent || 'unstated'}.` : '');
}
