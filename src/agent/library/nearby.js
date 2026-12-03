// Nearby uses locally tracked player entities within the caller's radius.
// It is not an optical line-of-sight test. Online status alone says nothing
// about distance and must be kept separate.
export function partitionNearbyPlayers(visibleNames, selfName, onlineNames) {
    const visible = new Set((visibleNames || []).filter(name => typeof name === 'string' && name && name !== selfName));
    const online = [...new Set((onlineNames || []).filter(name => typeof name === 'string' && name && name !== selfName))];
    const onlineSet = new Set(online);
    return {
        nearbyBots: online.filter(name => visible.has(name)),
        nearbyHumans: [...visible].filter(name => !onlineSet.has(name)),
        onlineBots: online,
    };
}
