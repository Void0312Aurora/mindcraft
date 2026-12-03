import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import { CoordinateGoal, coordinateTarget, applyMovementPolicy, applyTerrainPolicy, previewPath, navigateToGoal, startNavigation, targetDistance, findSurfaceTarget, useNavigationHarvestTools } from './navigation.js';
import { makeMovements } from './skill_movement.js';
import { log } from './skill_core.js';
import { resourceGroupFor, isGroundLevelWoodTarget,
    reserveResource, releaseResourceLease } from './skill_resources.js';

export async function goToGoal(bot, goal, options = {}) {
    /**
     * Navigate with one movement policy throughout preview and execution.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     **/

    const policy = options.policy ?? 'dig_build';
    const navigationTimeoutMs = options.navigationTimeoutMs ?? 45_000;
    const terrain = options.terrain ?? 'none';
    const movements = applyTerrainPolicy(applyMovementPolicy(makeMovements(bot), policy), bot, {
        terrain,
        baselineY: options.baselineY ?? Math.floor(bot.entity.position.y),
        maxDrop: options.maxDrop ?? 3,
        maxRise: options.maxRise ?? 32,
    });
    const dontBreakBlocks = ['glass', 'glass_pane'];
    for (let block of dontBreakBlocks) {
        const id = bot.registry.blocksByName[block]?.id;
        if (id !== undefined) movements.blocksCantBreak.add(id);
    }
    const navigationTarget = options.target
        ? { ...options.target, terrain: options.target.terrain ?? terrain }
        : { mode: 'goal', description: goal.constructor.name, terrain };
    const tracker = startNavigation(bot, navigationTarget, policy);
    const restoreTools = useNavigationHarvestTools(bot);
    let doorCheckInterval;
    try {
        bot.pathfinder.setMovements(movements);
        const preview = await previewPath(bot, movements, goal);
        tracker.preview(preview);
        log(bot, `Route preview: ${preview.status}, ${preview.route_points} points, ${preview.elapsed_ms} ms; policy=${policy}, terrain=${terrain}.`);
        if (preview.status === 'noPath') throw new Error(`No route found with policy=${policy}; excluded for missing tools: ${[...movements.navigationToolRejections].join(', ') || 'none'}`);
        if (preview.status !== 'success') log(bot, 'Preview is unfinished; reachability remains unknown. Continuing with the same movement policy.');
        doorCheckInterval = startDoorInterval(bot);
        await navigateToGoal(bot, goal, options.reached, { timeoutMs: navigationTimeoutMs, dynamic: options.dynamic === true });
        tracker.finish('reached');
        return true;
    } catch (err) {
        tracker.finish(bot.interrupt_code || bot.navigation?.cancellation ? 'cancelled' : 'failed', err);
        throw err;
    } finally {
        stopDoorInterval(bot, doorCheckInterval);
        restoreTools();
    }
}

// Door handling belongs to a bot. A module-level interval lets one bot's
// navigation cancel another bot's helper when several agents share a process.
// Keep one helper per bot and only remove the map entry when that exact helper
// is stopped.
const doorIntervals = new WeakMap();

function stopDoorInterval(bot, interval) {
    if (!interval) return;
    clearInterval(interval);
    if (doorIntervals.get(bot) === interval) doorIntervals.delete(bot);
}

function startDoorInterval(bot) {
    /**
     * Start helper interval that opens nearby doors if the bot is stuck.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {number} the interval id.
     **/
    stopDoorInterval(bot, doorIntervals.get(bot));
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    bot.activateBlock(block);
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    doorIntervals.set(bot, doorCheckInterval);
    return doorCheckInterval;
}

export async function goToPosition(bot, x, y, z, min_distance=2, mode='position', policy='dig_build', navigationOptions = {}) {
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/
    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    let target;
    try { target = coordinateTarget(x, y, z, min_distance, mode); }
    catch (err) { log(bot, err.message); return false; }
    if (mode === 'area') {
        target.preferred_y = Math.floor(bot.entity.position.y);
        target.terrain = navigationOptions.terrain ?? 'surface';
    }
    if (bot.modes.isOn('cheat') && mode === 'position') {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }
    
    const checkDigProgress = () => {
        if (bot.targetDigBlock) {
            const targetBlock = bot.targetDigBlock;
            const itemId = bot.heldItem ? bot.heldItem.type : null;
            if (!targetBlock.canHarvest(itemId)) {
                log(bot, `Pathfinding stopped: Cannot break ${targetBlock.name} with current tools.`);
                bot.emit('mct_navigation_fault', new Error(`Cannot harvest ${targetBlock.name} with the held tool; equip failed or inventory changed.`));
                bot.stopDigging();
            }
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    
    try {
        const goal = new CoordinateGoal(target);
        const reached = () => goal.isEnd(bot.entity.position);
        // A pathfinder search can keep yielding partial routes when the target
        // is inside an unloaded or changing region. Bound ordinary skill
        // navigation so the caller can choose another target and the unstuck
        // mode does not wait for the action-level timeout.
        const navigationTimeoutMs = navigationOptions.navigationTimeoutMs ?? 45_000;
        const terrain = navigationOptions.terrain ?? (mode === 'area' ? 'surface' : 'none');
        await goToGoal(bot, goal, { ...navigationOptions, navigationTimeoutMs, policy, terrain, target, reached });
        clearInterval(progressInterval);
        const distance = targetDistance(bot.entity.position, target);
        if (reached()) {
            log(bot, `Reached ${mode === 'area' ? `horizontal area x=${target.x}, z=${target.z} (height unconstrained)` : `position ${target.x}, ${target.y}, ${target.z}`}; radius=${min_distance}.`);
            return true;
        }
        else {
            log(bot, `Unable to reach ${x}, ${y}, ${z}, you are ${Math.round(distance)} blocks away.`);
            return false;
        }
    } catch (err) {
        log(bot, `Pathfinding stopped: ${err.message}.`);
        clearInterval(progressInterval);
        return false;
    }
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 64, 2);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let blocks = [];
    if (blockType === 'water' || blockType === 'lava') {
        blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 32);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 32);
        }
    }
    else {
        blocks = world.getNearestBlocksWhere(bot,
            block => block.name === blockType && isGroundLevelWoodTarget(bot, block), range, 32);
    }
    if (blocks.length === 0) {
        log(bot, `Could not find any ${blockType} in ${range} blocks.`);
        if (resourceGroupFor(blockType) === 'wood')
            log(bot, `Elevated ${blockType} targets are intentionally ignored; use a lower trunk or choose another tree.`);
        return false;
    }
    for (const block of blocks) {
        const lease = await reserveResource(bot, blockType, block, { kind: 'navigate', ttlMs: 45_000 });
        if (!lease.granted) continue;
        try {
            log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
            const isWood = resourceGroupFor(blockType) === 'wood';
            const targetPolicy = isWood ? 'dig' : 'dig_build';
            const reached = await goToPosition(bot, block.position.x, block.position.y, block.position.z,
                min_distance, 'position', targetPolicy, isWood ? { terrain: 'surface' } : {});
            if (!reached) continue;
            const current = bot.blockAt(block.position, false);
            if (!current || current.name !== blockType) {
                log(bot, `${blockType} at ${block.position} changed before arrival; trying another target.`);
                continue;
            }
            return true;
        } finally {
            await releaseResourceLease(lease);
        }
    }
    log(bot, `All nearby ${blockType} targets are reserved by other agents.`);
    return false;
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    const entities = world.getNearbyEntities(bot, range).filter(entity => entity.name === entityType);
    if (entities.length === 0) {
        log(bot, `Could not find any ${entityType} in ${range} blocks.`);
        return false;
    }
    for (const entity of entities) {
        const lease = await reserveResource(bot, `entity:${entityType}`, entity, { kind: 'entity', ttlMs: 30_000, radius: 2 });
        if (!lease.granted) continue;
        try {
            const distance = bot.entity.position.distanceTo(entity.position);
            log(bot, `Found ${entityType} ${distance} blocks away.`);
            const reached = await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
            if (!reached) continue;
            const stillValid = entity.isValid !== false;
            const closeEnough = bot.entity.position.distanceTo(entity.position) <= min_distance + 1;
            if (!stillValid || !closeEnough || !world.getNearbyEntities(bot, Math.max(range, min_distance + 2)).includes(entity)) {
                log(bot, `${entityType} moved or disappeared before arrival; trying another target.`);
                continue;
            }
            return true;
        } finally {
            await releaseResourceLease(lease);
        }
    }
    log(bot, `All nearby ${entityType} targets are reserved by other agents.`);
    return false;
}

export async function goToPlayer(bot, username, distance=3) {
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let player = bot.players[username]?.entity // no entry while that player is offline or reconnecting
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    await goToGoal(bot, goal, { dynamic: true, policy: 'walk', terrain: 'none',
        target: { mode: 'follow', description: `GoalFollow(${username})` } });

    log(bot, `You have reached ${username}.`);
}


export async function followPlayer(bot, username, distance=4) {
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    let player = bot.players[username]?.entity // no entry while that player is offline or reconnecting
    if (!player)
        return false;

    const move = makeMovements(bot);
    move.digCost = 10;
    bot.pathfinder.setMovements(move);
    let doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
    log(bot, `You are now actively following player ${username}.`);


    while (!bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        // in cheat mode, if the distance is too far, teleport to the player
        const distance_from_player = bot.entity.position.distanceTo(player.position);

        const teleport_distance = 100;
        const ignore_modes_distance = 30; 
        const nearby_distance = distance + 2;

        if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, username);
        }
        else if (distance_from_player > ignore_modes_distance) {
            // these modes slow down the bot, and we want to catch up
            bot.modes.pause('item_collecting');
            bot.modes.pause('hunting');
            bot.modes.pause('torch_placing');
        }
        else if (distance_from_player <= ignore_modes_distance) {
            bot.modes.unpause('item_collecting');
            bot.modes.unpause('hunting');
            bot.modes.unpause('torch_placing');
        }

        if (distance_from_player <= nearby_distance) {
            stopDoorInterval(bot, doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
    }
    stopDoorInterval(bot, doorCheckInterval);
    return true;
}


export async function moveAway(bot, distance, options = {}) {
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position;
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(makeMovements(bot));

    if (bot.modes.isOn('cheat')) {
        const move = makeMovements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    // Recovery is bounded, but it should not give up merely because a bot is
    // inside a one-block pocket.  Try a non-destructive escape first, then a
    // caller-requested fallback (normally dig_build) that can open the local
    // obstruction.  The normal travel policy is never changed by this helper.
    const policies = [];
    const firstPolicy = options.policy || 'walk';
    policies.push(firstPolicy);
    if (options.fallbackPolicy && options.fallbackPolicy !== firstPolicy)
        policies.push(options.fallbackPolicy);
    const timeoutMs = Number.isFinite(options.navigationTimeoutMs) ? options.navigationTimeoutMs : 6000;
    let lastError = null;
    for (const policy of policies) {
        try {
            await goToGoal(bot, inverted_goal, {
                policy,
                navigationTimeoutMs: timeoutMs,
                target: { mode: 'recovery', description: `GoalInvert(${distance})`, policy },
            });
            let new_pos = bot.entity.position;
            log(bot, `Moved away from ${pos.floored()} to ${new_pos.floored()} using ${policy}.`);
            return true;
        }
        catch (error) {
            lastError = error;
            log(bot, `Recovery with ${policy} failed: ${error?.message || error}.`);
            if (bot.interrupt_code) break;
        }
    }
    throw lastError || new Error('No local recovery route was found.');
}

// Escape a local pocket after an impact or terrain update.  The surface scan
// is preferred because it avoids digging an arbitrary tunnel; if no known
// exposed cell is available, the bounded local moveAway fallback can dig or
// place only when the caller explicitly supplied that recovery policy.
export async function escapeEnclosure(bot, { distance = 6, policy = 'dig_build', navigationTimeoutMs = 8000 } = {}) {
    const target = findSurfaceTarget(bot, 16, { maxVerticalDelta: 16 });
    if (target) {
        const reached = await goToPosition(bot, target.x, target.y, target.z, 0, 'position', policy,
            { navigationTimeoutMs, terrain: 'surface', maxDrop: 0, maxRise: 32 });
        if (reached) return true;
    }
    return moveAway(bot, distance, { policy, navigationTimeoutMs });
}

export async function moveAwayFromEntity(bot, entity, distance=16) {
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    const inverted_goal = new pf.goals.GoalInvert(new pf.goals.GoalFollow(entity, distance));
    await goToGoal(bot, inverted_goal, {
        policy: 'walk',
        terrain: 'none',
        dynamic: true,
        navigationTimeoutMs: 6000,
        target: { mode: 'recovery', description: `GoalInvert(GoalFollow:${entity.username || entity.name || 'entity'})` },
    });
    return true;
}

export async function avoidEnemies(bot, distance=16) {
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    bot.modes.pause('self_preservation'); // prevents damage-on-low-health from interrupting the bot
    let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
    while (enemy) {
        const follow = new pf.goals.GoalFollow(enemy, distance+1); // move a little further away
        const inverted_goal = new pf.goals.GoalInvert(follow);
        bot.pathfinder.setMovements(makeMovements(bot));
        bot.pathfinder.setGoal(inverted_goal, true);
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        if (bot.interrupt_code) {
            break;
        }
    }
    bot.pathfinder.stop();
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30) {
    /**
     * Stay in the current position until interrupted. Disables all modes.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     **/
    bot.modes.pause('self_preservation');
    bot.modes.pause('unstuck');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    let start = Date.now();
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds.`);
    return true;
}

export async function useDoor(bot, door_pos=null) {
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!door_pos) {
        for (let door_type of ['oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door',
                               'mangrove_door', 'cherry_door', 'bamboo_door', 'crimson_door', 'warped_door']) {
            const nearest = world.getNearestBlock(bot, door_type, 16);
            if (nearest) {
                door_pos = nearest.position;
                break;
            }
        }
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, `Could not find a door to use.`);
        return false;
    }

    await goToGoal(bot, new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1), {
        policy: 'walk',
        terrain: 'none',
        navigationTimeoutMs: 10_000,
        target: { mode: 'door', x: door_pos.x, y: door_pos.y, z: door_pos.z, radius: 1 },
    });
    
    let door_block = bot.blockAt(door_pos);
    await bot.lookAt(door_pos);
    if (!door_block._properties.open)
        await bot.activateBlock(door_block);
    
    bot.setControlState("forward", true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    bot.setControlState("forward", false);
    await bot.activateBlock(door_block);

    log(bot, `Used door at ${door_pos}.`);
    return true;
}

export async function goToBed(bot) {
    /**
     * Sleep in the nearest bed.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bed was found, false otherwise.
     * @example
     * await skills.goToBed(bot);
     **/
    const beds = bot.findBlocks({
        matching: (block) => {
            return block.name.includes('bed');
        },
        maxDistance: 32,
        count: 1
    });
    if (beds.length === 0) {
        log(bot, `Could not find a bed to sleep in.`);
        return false;
    }
    let loc = beds[0];
    await goToPosition(bot, loc.x, loc.y, loc.z);
    const bed = bot.blockAt(loc);
    await bot.sleep(bed);
    log(bot, `You are in bed.`);
    bot.modes.pause('unstuck');
    while (bot.isSleeping) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `You have woken up.`);
    return true;
}

export async function goToSurface(bot, policy = 'walk', navigationOptions = {}) {
    /**
     * Attempt to reach nearby locally known exposed ground, excluding tree tops.
     * @param {MinecraftBot} bot - reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the surface was reached, false otherwise.
     */
    const target = findSurfaceTarget(bot, 12, { maxVerticalDelta: 16 });
    if (!target) {
        log(bot, 'No exposed ground with headroom is known within 12 blocks horizontally. Unknown terrain is not evidence of a surface.');
        return false;
    }
    log(bot, `Selected exposed ground at ${target.x}, ${target.y}, ${target.z}; policy=${policy}.`);
    const reached = await goToPosition(bot, target.x, target.y, target.z, 0, 'position', policy,
        { ...navigationOptions, terrain: navigationOptions.terrain ?? 'surface', maxDrop: navigationOptions.maxDrop ?? 0 });
    log(bot, reached ? `Reached the selected surface at y=${target.y}.` : `Could not reach the selected surface at y=${target.y}; target was not reached.`);
    return reached;
}

