// Shared, side-effect-free skill helpers. Keeping this tiny module separate
// lets the navigation and action modules depend on logging without importing
// the public skills barrel and creating a cycle.
export function log(bot, message) {
    bot.output += message + '\n';
}
