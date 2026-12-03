import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';

// Pathfinder movement construction is shared by navigation, harvesting and
// recovery, but it is not itself a skill. Keeping it separate prevents every
// skill module from reimplementing hazard exclusions.
export function makeMovements(bot) {
    const movements = new pf.Movements(bot);
    avoidHazards(bot, movements);
    return movements;
}

export function avoidHazards(bot, movements) {
    if (!movements || movements._hazardsAvoided) return movements;
    movements._hazardsAvoided = true;
    const dripstone = bot.registry?.blocksByName?.pointed_dripstone?.id;
    if (dripstone == null) return movements;
    movements.blocksToAvoid.add(dripstone);
    movements.exclusionAreasStep.push(block => {
        const below = block.position && bot.blockAt(block.position.offset(0, -1, 0), false);
        return below?.type === dripstone ? 100 : 0;
    });
    const getLandingBlock = movements.getLandingBlock.bind(movements);
    movements.getLandingBlock = (node, dir) => {
        const landing = getLandingBlock(node, dir);
        return landing && movements.exclusionStep(landing) >= 100 ? null : landing;
    };
    const getNeighbors = movements.getNeighbors.bind(movements);
    movements.getNeighbors = node => getNeighbors(node).filter(move => {
        const below = bot.blockAt(new Vec3(move.x, move.y - 1, move.z), false);
        return below?.type !== dripstone;
    });
    return movements;
}
