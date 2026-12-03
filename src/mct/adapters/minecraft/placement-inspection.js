// Bounded, read-only facts for a placement selected by the caller/LLM.
// No alternate destination, movement, excavation, equip, or action is chosen here.
import Vec3 from 'vec3';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nameOf = value => typeof value === 'string' ? value.trim().replace(/^minecraft:/, '') : '';
const dimensionOf = value => typeof value === 'string' ? value.replace(/^minecraft:/, '') : null;
const pointOf = value => record(value) && ['x', 'y', 'z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))
    ? { x: value.x, y: value.y, z: value.z } : null;
const blockPoint = value => pointOf(value) && ['x', 'y', 'z'].every(key => Number.isSafeInteger(value[key]));
const AIR = new Set(['air', 'cave_air', 'void_air']);
const offsets = [[0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]];

export function placementLimits(maxReach = 4.5) {
    return {
        target: 'Explicit integer block x/y/z; no surface resolution or rounding.',
        referencePosition: 'Optional adjacent support coordinate selected by the model.',
        maxReach, reachUnit: 'blocks from observed eye to support face centre',
        maxBlockReads: 7, unitsPerAction: 1,
        destination: 'Only loaded air/cave_air/void_air; no automatic replacement or digging.',
        semantics: 'Readiness covers observed preconditions only; it does not promise server acceptance or task completion.',
    };
}

export function placementBlockFact(block, position) {
    if (!block || typeof block.name !== 'string') return null;
    return { position: pointOf(block.position) ?? pointOf(position), name: block.name,
        stateId: Number.isSafeInteger(block.stateId) ? block.stateId : null,
        boundingBox: typeof block.boundingBox === 'string' ? block.boundingBox : null };
}

export function inspectPlacement({ bot, input = {}, now = () => Date.now(), maxReach = 4.5 } = {}) {
    if (!Number.isFinite(maxReach) || maxReach <= 0 || maxReach > 6) throw new TypeError('placement maxReach must be in (0,6]');
    const limits = placementLimits(maxReach);
    const failures = [];
    const issue = (code, field, received, allowed, message, details = {}) => failures.push({ code, field, received: received ?? null, allowed, message, details });
    const targetInput = input?.target ?? input?.destination ?? input?.position ?? input?.coordinates ?? input;
    const target = blockPoint(targetInput) ? pointOf(targetInput) : null;
    const blockType = nameOf(input?.blockType ?? input?.block ?? input?.item ?? input?.name);
    const position = pointOf(bot?.entity?.position ?? bot?.position);
    const dimension = dimensionOf(bot?.game?.dimension ?? bot?.dimension);
    const report = { ok: false, status: 'not_ready', capability: 'place', observedAt: now(),
        position, dimension, target, blockType, limits, inventory: { known: false, item: blockType, count: null },
        targetBlock: null, supports: [], selectedReference: null, failures };
    if (!record(input)) issue('INVALID_INPUT', 'input', null, 'object', 'Placement input must be an object.');
    if (!target) issue('INVALID_TARGET', 'target', record(targetInput) ? pointOf(targetInput) : null, limits.target, 'Provide integer block coordinates; input was not rounded.');
    if (!/^[a-z0-9_]+$/.test(blockType)) issue('INVALID_BLOCK', 'blockType', blockType, 'registered Minecraft block name', 'Provide a block name.');
    if (input?.count !== undefined && input.count !== 1) issue('INVALID_COUNT', 'count', input.count, { equals: 1 }, 'Each place action places one block item.');
    if (input?.referencePosition !== undefined && !blockPoint(input.referencePosition)) issue('INVALID_REFERENCE', 'referencePosition', null, 'adjacent integer block coordinate', 'Provide a valid adjacent reference position.');
    if (failures.length) { report.status = 'invalid_input'; report.error = failures[0]; return report; }
    if (input.dimension !== undefined && dimensionOf(input.dimension) !== dimension) issue('DIMENSION_MISMATCH', 'dimension', dimension, input.dimension, 'Observed dimension differs from the requested dimension.');
    if (!dimension) issue('DIMENSION_UNKNOWN', 'dimension', null, 'observed dimension', 'Read a current world observation before placement.');
    if (!position) issue('POSITION_UNKNOWN', 'position', null, 'observed position', 'Placement reach cannot be checked without position.');
    if (bot?.registry?.blocksByName && !bot.registry.blocksByName[blockType]) issue('UNKNOWN_BLOCK', 'blockType', blockType, 'registered block name', 'The requested name is not a registered placeable block.');
    // Known collision shapes and observed entity dimensions are physical facts,
    // not a placement strategy. Unknown geometry remains explicitly unknown.
    const definition = bot?.registry?.blocksByName?.[blockType];
    const width = bot?.entity?.width, height = bot?.entity?.height;
    const collisionMap = bot?.registry?.blockCollisionShapes;
    const shapeSpec = collisionMap?.blocks?.[blockType];
    const shapeIds = [...new Set(Array.isArray(shapeSpec) ? shapeSpec : [shapeSpec])];
    const shapes = definition?.shapes ?? (shapeIds.length === 1 ? collisionMap?.shapes?.[shapeIds[0]] : null);
    const knownShapes = Array.isArray(shapes) && shapes.every(shape => Array.isArray(shape) && shape.length === 6 && shape.every(Number.isFinite));
    report.selfCollision = null;
    if (position && Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0 && knownShapes) {
        report.selfCollision = shapes.some(shape => Array.isArray(shape) && shape.length === 6
            && target.x + shape[0] < position.x + width / 2 && target.x + shape[3] > position.x - width / 2
            && target.y + shape[1] < position.y + height && target.y + shape[4] > position.y
            && target.z + shape[2] < position.z + width / 2 && target.z + shape[5] > position.z - width / 2);
        if (report.selfCollision) issue('TARGET_INTERSECTS_SELF', 'target', target, 'outside the observed player collision box', 'The requested block intersects the observed player body; choose another target or movement yourself.', { position, width, height });
    }
    const source = typeof bot?.getInventory === 'function' ? bot.getInventory() : bot?.inventory;
    const items = Array.isArray(source) ? source : typeof source?.items === 'function' ? source.items() : source?.items;
    if (Array.isArray(items)) {
        const matches = items.filter(item => item?.name === blockType);
        report.inventory.known = matches.every(item => Number.isSafeInteger(item.count) && item.count >= 0);
        report.inventory.count = report.inventory.known ? matches.reduce((sum, item) => sum + item.count, 0) : null;
    }
    if (!report.inventory.known) issue('INVENTORY_UNKNOWN', 'inventory', null, 'current item counts', 'Inventory counts are unavailable.');
    else if (report.inventory.count < 1) issue('MISSING_ITEM', 'blockType', blockType, { minimumCount: 1 }, 'The requested item is not in inventory.', { available: report.inventory.count });
    if (typeof bot?.blockAt !== 'function') {
        issue('BLOCK_QUERY_UNAVAILABLE', 'blockAt', null, 'loaded block query', 'World adapter has no block query.');
        report.error = failures[0]; return report;
    }
    report.targetBlock = placementBlockFact(bot.blockAt(new Vec3(target.x, target.y, target.z)), target);
    if (!report.targetBlock) issue('TARGET_UNLOADED', 'target', target, 'loaded destination', 'Destination is unknown, not observed air.');
    else if (!AIR.has(report.targetBlock.name)) issue('TARGET_OCCUPIED', 'target', target, 'loaded air', 'Destination is occupied; no block was removed.', { block: report.targetBlock });
    const observedEyeHeight = Number.isFinite(bot?.entity?.eyeHeight) ? bot.entity.eyeHeight : null;
    const eyeHeight = observedEyeHeight ?? 1.62;
    report.eyeHeight = { value: eyeHeight, source: observedEyeHeight === null ? 'nominal_player_default' : 'observed' };
    for (const [dx, dy, dz] of offsets) {
        const point = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
        const fact = placementBlockFact(bot.blockAt(new Vec3(point.x, point.y, point.z)), point);
        const face = { x: -dx, y: -dy, z: -dz };
        const solid = !fact || fact.boundingBox === null ? null : !AIR.has(fact.name) && !['water', 'lava'].includes(fact.name) && fact.boundingBox !== 'empty';
        const distance = position ? Math.hypot(point.x + 0.5 + face.x * 0.5 - position.x, point.y + 0.5 + face.y * 0.5 - position.y - eyeHeight, point.z + 0.5 + face.z * 0.5 - position.z) : null;
        report.supports.push({ position: point, block: fact, loaded: fact !== null, solid, face, distance, withinReach: distance === null ? null : distance <= maxReach });
    }
    const explicit = input.referencePosition;
    const selected = explicit ? report.supports.find(item => ['x', 'y', 'z'].every(key => item.position[key] === explicit[key])) : report.supports.find(item => item.solid && item.withinReach);
    if (explicit && !selected) issue('INVALID_REFERENCE', 'referencePosition', pointOf(explicit), 'face-adjacent support coordinate', 'Selected reference is not adjacent to the destination.');
    else if (selected && !selected.loaded) issue('SUPPORT_UNLOADED', 'referencePosition', selected.position, 'loaded support', 'Selected support is unknown.');
    else if (selected && selected.solid === null) issue('SUPPORT_UNKNOWN', 'referencePosition', selected.position, 'observed support geometry', 'Selected support geometry is unknown.');
    else if (selected && !selected.solid) issue('NO_REFERENCE_BLOCK', 'referencePosition', selected.position, 'solid adjacent support', 'Selected support is not solid.');
    else if (selected && selected.withinReach === false) issue('OUT_OF_REACH', 'referencePosition', selected.position, { maxReach }, 'Selected support face is outside the configured placement reach.', { distance: selected.distance });
    else if (!selected) {
        const solid = report.supports.filter(item => item.solid);
        if (solid.length && position) issue('OUT_OF_REACH', 'target', target, { maxReach }, 'Adjacent support faces are outside placement reach.', { nearestDistance: Math.min(...solid.map(item => item.distance ?? Infinity)) });
        else if (report.supports.some(item => !item.loaded || item.solid === null)) issue('SUPPORT_UNKNOWN', 'target', target, 'observed adjacent solid support', 'Unloaded neighbors do not prove support is absent.');
        else if (!solid.length) issue('NO_REFERENCE_BLOCK', 'target', target, 'solid adjacent support', 'No solid adjacent reference block was observed.');
    }
    if (selected?.solid && selected.withinReach) report.selectedReference = { position: selected.position, face: selected.face };
    report.ok = failures.length === 0;
    report.status = report.ok ? 'ready' : 'not_ready';
    if (!report.ok) report.error = failures[0];
    return report;
}
