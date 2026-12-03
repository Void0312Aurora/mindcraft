import { claimResource, releaseResource, renewResource } from '../mindserver_proxy.js';

export function resourceGroupFor(type) {
    const name = String(type || '').toLowerCase();
    if (/(?:_log|_wood|_stem|_hyphae)$/.test(name)) return 'wood';
    if (name.includes('ore') || ['coal', 'diamond', 'emerald', 'iron', 'gold', 'lapis_lazuli', 'redstone'].includes(name)) return 'ore';
    if (['water', 'lava'].includes(name)) return 'fluid';
    return name || 'resource';
}

export function resourceExclusionRadius(type, kind = 'block') {
    const group = resourceGroupFor(type);
    if (group === 'wood') return 5;
    if (group === 'ore') return 2;
    if (kind === 'work') return 1;
    return 1.5;
}

const WOOD_NEIGHBORS = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

function isWoodBlock(block) {
    return resourceGroupFor(block?.name) === 'wood';
}

function positionKey(position) {
    return `${position.x},${position.y},${position.z}`;
}

function blockAt(bot, position) {
    try { return bot?.blockAt?.(position) || null; }
    catch { return null; }
}

// Return a stable identity for the connected trunk of a tree. A block-level
// key lets two agents reserve adjacent logs independently; a connected wood
// component makes the whole tree one competition unit instead.
export function woodClusterFor(bot, block, { radius = 8, maxBlocks = 96 } = {}) {
    if (!isWoodBlock(block)) return null;
    const origin = resourcePosition(block);
    if (!origin) return null;
    const queue = [origin];
    const visited = new Set([positionKey(origin)]);
    const component = [];

    while (queue.length && component.length < maxBlocks) {
        const position = queue.shift();
        const current = positionKey(position) === positionKey(origin) ? block : blockAt(bot, position);
        if (!isWoodBlock(current)) continue;
        component.push(position);
        for (const [dx, dy, dz] of WOOD_NEIGHBORS) {
            const next = { x: position.x + dx, y: position.y + dy, z: position.z + dz };
            if (Math.abs(next.x - origin.x) > radius || Math.abs(next.z - origin.z) > radius
                || Math.abs(next.y - origin.y) > radius * 2) continue;
            const key = positionKey(next);
            if (!visited.has(key)) {
                visited.add(key);
                queue.push(next);
            }
        }
    }
    if (!component.length) return null;
    component.sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
    const anchor = component[0];
    return {
        key: `tree:${anchor.x},${anchor.y},${anchor.z}`,
        anchor: { ...anchor },
        blocks: component.map(position => ({ ...position })),
    };
}

// Keep tree harvesting at the local trunk instead of allowing the pathfinder
// to turn a remaining crown log into a scaffolding route.
export function isGroundLevelWoodTarget(bot, block, baseY = Math.floor(bot.entity.position.y)) {
    if (resourceGroupFor(block?.name) !== 'wood') return true;
    return Number.isFinite(block?.position?.y)
        && block.position.y <= baseY + 1;
}

function resourcePosition(block) {
    const position = block?.position || block;
    return position && Number.isFinite(position.x) && Number.isFinite(position.y) && Number.isFinite(position.z) ? {
        x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z)
    } : null;
}

export function workCellKey(block) {
    const position = resourcePosition(block);
    return position ? `cell:${position.x},${position.y},${position.z}` : null;
}

export async function reserveResource(bot, type, block, { kind = 'block', ttlMs = 90_000, radius, key = null } = {}) {
    const position = resourcePosition(block);
    if (!position) return { granted: false, reason: 'invalid_position' };
    const resourceGroup = kind === 'work' ? 'work' : resourceGroupFor(type || block.name);
    const tree = resourceGroup === 'wood' ? woodClusterFor(bot, block) : null;
    const claimPosition = tree?.anchor || position;
    const claimKey = key || (tree?.key ?? (kind === 'work' ? workCellKey(position) : null));
    return claimResource({
        key: claimKey,
        kind,
        resource_type: String(type || block.name || kind),
        resource_group: resourceGroup,
        dimension: bot.game?.dimension || 'overworld',
        position: claimPosition,
        // Once a tree identity is known, only the anchor needs a small spatial
        // fallback radius. The exact key provides the whole-tree exclusion.
        exclusion_radius: radius ?? (tree ? 1.5 : resourceExclusionRadius(type || block.name, kind)),
        ttl_ms: ttlMs,
    });
}

export async function releaseResourceLease(lease) {
    if (lease?.heartbeat) clearInterval(lease.heartbeat);
    if (lease?.token) await releaseResource({ token: lease.token });
}

export function keepResourceLeaseAlive(lease, ttlMs) {
    if (!lease?.token) return lease;
    lease.heartbeat = setInterval(() => {
        void renewResource({ token: lease.token, ttl_ms: ttlMs });
    }, Math.max(10_000, Math.floor(ttlMs / 3)));
    lease.heartbeat.unref?.();
    return lease;
}
