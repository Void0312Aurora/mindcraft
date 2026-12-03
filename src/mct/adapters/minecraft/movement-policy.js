// Install after Pathfinder through Mineflayer's plugin loader. loadPlugin may
// queue until inject_allowed, so inspecting bot.pathfinder immediately after
// loadPlugin(pathfinder) would skip the production policy on a fresh bot.
// The SDK constructor is injected to keep ordinary runtime imports offline.
export function createMctMovementPolicy(Movements) {
    if (typeof Movements !== 'function') throw new TypeError('MCT movement policy requires the SDK Movements constructor.');
    return function mctMovementPolicy(bot) {
        if (typeof bot?.pathfinder?.setMovements !== 'function') {
            const error = new Error('MCT movement policy must be injected after Pathfinder exposes setMovements.');
            error.code = 'MOVEMENT_POLICY_UNAVAILABLE';
            throw error;
        }
        const movements = new Movements(bot);
        movements.allowParkour = false;
        movements.allow1by1towers = false;
        movements.allowSprinting = true;
        movements.maxDropDown = 8;
        movements.canDig = false;
        // Towers=false does not prohibit horizontal bridging. The SDK otherwise
        // spends dirt/cobblestone from inventory as implicit navigation material.
        movements.scafoldingBlocks = [];
        bot.pathfinder.setMovements(movements);
        bot.mctMovements = movements;
        return movements;
    };
}

export default createMctMovementPolicy;
