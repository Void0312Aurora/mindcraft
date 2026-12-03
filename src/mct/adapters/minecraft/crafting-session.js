// Per-bot fence for SDK crafting calls that cannot be interrupted atomically.
// Ending an Action does not imply its underlying SDK promise has drained.
const sessions = new WeakMap();
const bodies = new WeakMap();
export function bodyActionsFor(bot) { return [...(bodies.get(bot)?.values() ?? [])]; }
export function registerBodyAction(bot, owner) {
    if (!bodies.has(bot)) bodies.set(bot, new Set());
    bodies.get(bot).add(owner);
}
export function releaseBodyAction(bot, owner) {
    const active=bodies.get(bot); active?.delete(owner);
    if (active?.size === 0) bodies.delete(bot);
}
export function craftingSessionFor(bot) { return sessions.get(bot) ?? null; }
export function claimCraftingSession(bot, owner) {
    if (sessions.has(bot)) return false;
    sessions.set(bot, owner);
    return true;
}
export function releaseCraftingSession(bot, owner) {
    if (sessions.get(bot) === owner) sessions.delete(bot);
}
export function passiveDuringCraft(capability, input = {}) {
    return capability === 'observe' || capability === 'stop' || (capability === 'wait' && input.useSleep !== true && input.mode !== 'sleep');
}
export function craftingBusyError(bot) {
    const session = craftingSessionFor(bot);
    return { code: 'CRAFT_IN_PROGRESS', message: 'The previous SDK crafting call is still draining; observe or wait and decide again.',
        details: { actionId: session?.actionId ?? null, sdkInFlight: session?.sdkInFlight ?? false, completedCrafts: session?.completedCrafts ?? 0, confirmedCrafts: session?.completedCrafts ?? 0, attemptedCrafts: session?.attemptedCrafts ?? 0, requestedCrafts: session?.requestedCrafts ?? null, inFlightMayChangeInventory: Boolean(session?.sdkInFlight) } };
}
