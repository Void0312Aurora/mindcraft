import Vec3 from 'vec3';

// Completion checks for !goal(..., check). A goal that names a check can only
// be ended by !endGoal once the check passes against the world itself; a
// failing check keeps the goal running and returns why. Async run 10: MCT_C
// announced "Task complete!" with the furnace diagonal to the crafting table,
// all three agents ended their goals, and nothing in the game told them it
// had failed; the only judge was the scorer outside the game.
//
// Each check reads blocks around a site and returns { status, lines }, one
// line per condition, naming coordinates on failure. The status is one of:
//   PASSED    every condition holds;
//   NOT DONE  something is missing or wrong in the world;
//   UNKNOWN   this agent cannot tell from where it stands: the site is not
//             loaded for it, or a chest cannot be opened from there. Async
//             run 13: MCT_A, 21 blocks off, could not open the chest; the check
//             said FAIL, and MCT_A voted no on a finished goal.

const adjacent = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z) === 1;
const at = p => `(${p.x}, ${p.y}, ${p.z})`;

export const STATUS = { passed: 'PASSED', notDone: 'NOT DONE', unknown: 'UNKNOWN' };

// The site of a check, parsed from its argument: "name@x,y,z".
export function parseCheck(spec) {
    const m = String(spec || '').trim().match(/^([a-z_]+)@(-?\d+),(-?\d+),(-?\d+)$/);
    if (!m || !checks[m[1]]) return null;
    return { name: m[1], site: { x: Number(m[2]), y: Number(m[3]), z: Number(m[4]) }, spec: m[0] };
}

export function checkNames() {
    return Object.keys(checks);
}

// The completion check named at the end of a goal prompt, as "[check: name@x,y,z]".
// Lets whoever sets the goal (a script or a player) attach the check in the same
// !goal call.
export function checkInPrompt(prompt) {
    const m = String(prompt || '').match(/\[check:\s*([a-z_]+@-?\d+,-?\d+,-?\d+)\s*\]/);
    return m ? parseCheck(m[1]) : null;
}

const BOX = { x: 6, y: 3, z: 6 }; // the scorer's box around the site (convo-score.mjs)
// Chests are only opened from this close, eyes to the chest's centre (the 1.20
// server ignores a block use from farther than 6). Run 13: every chest opened
// from 3.3 blocks or less; every try from 7.4 or more waited out mineflayer's
// 20 s window timeout and failed.
const OPEN_REACH = 6;
const EYE_HEIGHT = 1.62;

// Blocks of a type within the box around the site. The search is centred on
// the site, not on the bot: in run 13 a bot-centred search of radius 24 found
// nothing from 32 and 38 blocks off, and the check said "none within 6 blocks".
// Tests without Minecraft set bot._goalCheckBlocks in place of the world lookup.
function blocksNear(bot, name, site) {
    const positions = bot._goalCheckBlocks
        ? bot._goalCheckBlocks(bot, [name]).map(b => b.position)
        : bot.findBlocks({ point: new Vec3(site.x, site.y, site.z), matching: b => b?.name === name, maxDistance: 10, count: 64 });
    return positions.filter(p => Math.abs(p.x - site.x) <= BOX.x && Math.abs(p.y - site.y) <= BOX.y && Math.abs(p.z - site.z) <= BOX.z);
}

// Whether every chunk of the box is loaded for this bot (blockAt is null in an
// unloaded chunk); a block missing from an unloaded chunk proves nothing.
function boxLoaded(bot, site) {
    for (const dx of [-BOX.x, 0, BOX.x]) for (const dz of [-BOX.z, 0, BOX.z])
        if (!bot.blockAt(new Vec3(site.x + dx, site.y, site.z + dz))) return false;
    return true;
}

// Distance from the bot's eyes to a block's centre; 0 without a body (tests).
function eyeDistance(bot, p) {
    const pos = bot.entity?.position;
    if (!pos) return 0;
    return pos.offset(0, EYE_HEIGHT, 0).distanceTo(new Vec3(p.x + 0.5, p.y + 0.5, p.z + 0.5));
}

async function countInChest(bot, pos, item) {
    const block = bot.blockAt(pos);
    const chest = await bot.openContainer(block);
    try {
        return chest.containerItems().filter(i => i.name === item).reduce((n, i) => n + i.count, 0);
    } finally {
        chest.close();
    }
}

const checks = {
    // crafting_table, a furnace sharing a face with it, a chest with >= 4 sticks
    workshop: async (bot, site) => {
        if (!boxLoaded(bot, site))
            return { status: STATUS.unknown, lines: [`?    the area around ${at(site)} is not loaded for you, so you cannot see what is there.`] };
        const tables = blocksNear(bot, 'crafting_table', site);
        const furnaces = blocksNear(bot, 'furnace', site);
        const chests = blocksNear(bot, 'chest', site);
        const lines = [];
        let failed = false, unknown = false;

        if (tables.length === 0) { failed = true; lines.push(`FAIL crafting_table: none within 6 blocks of ${at(site)}.`); }
        else lines.push(`ok   crafting_table at ${tables.map(at).join(', ')}.`);

        const pair = furnaces.flatMap(f => tables.filter(t => adjacent(f, t)).map(t => [f, t]))[0];
        if (furnaces.length === 0) { failed = true; lines.push(`FAIL furnace: none within 6 blocks of ${at(site)}.`); }
        else if (!pair) {
            failed = true;
            const f = furnaces[0], t = tables[0];
            lines.push(t
                ? `FAIL furnace at ${at(f)} does not share a face with the crafting_table at ${at(t)} (diagonal or apart). It must be directly north, south, east, west, above or below it.`
                : `FAIL furnace at ${at(f)}: there is no crafting_table to be next to.`);
        }
        else lines.push(`ok   furnace at ${at(pair[0])} is next to the crafting_table at ${at(pair[1])}.`);

        // an out-of-reach chest is not tried: it would wait 20 s and fail anyway
        let best = null;
        const reachable = chests.filter(c => eyeDistance(bot, c) <= OPEN_REACH);
        for (const c of reachable) {
            const n = await countInChest(bot, c, 'stick').catch(() => null);
            if (n !== null && (!best || n > best.n)) best = { pos: c, n };
        }
        if (chests.length === 0) { failed = true; lines.push(`FAIL chest: none within 6 blocks of ${at(site)}.`); }
        else if (!best) {
            unknown = true;
            const c = reachable[0] || chests[0];
            lines.push(reachable.length
                ? `?    chest at ${at(c)}: it would not open, so its sticks were not counted.`
                : `?    chest at ${at(c)}: too far to open (${eyeDistance(bot, c).toFixed(0)} blocks; it opens from ${OPEN_REACH} or closer), so its sticks were not counted.`);
        }
        else if (best.n < 4) { failed = true; lines.push(`FAIL chest at ${at(best.pos)} has ${best.n} stick, needs at least 4.`); }
        else lines.push(`ok   chest at ${at(best.pos)} has ${best.n} stick.`);

        // a condition that fails decides it; one that cannot be seen leaves it open
        return { status: failed ? STATUS.notDone : unknown ? STATUS.unknown : STATUS.passed, lines };
    },

    // The travel task: every team member stands within ARRIVAL_RADIUS blocks
    // (horizontal) of the site. The team is this bot and the other agents in
    // game (bot.teamNames, set by the agent). A teammate this bot cannot see,
    // too far off for its entity to be loaded, is unknown, not "not there".
    arrival: async (bot, site) => {
        const team = [bot.username, ...(bot.teamNames?.() || [])];
        const lines = [];
        let failed = false, unknown = false;
        for (const name of team) {
            const pos = name === bot.username ? bot.entity?.position : bot.players?.[name]?.entity?.position;
            if (!pos) { unknown = true; lines.push(`?    ${name}: too far away to see where they are.`); continue; }
            const d = Math.hypot(pos.x - site.x, pos.z - site.z);
            if (d <= ARRIVAL_RADIUS) lines.push(`ok   ${name} is ${d.toFixed(0)} blocks from ${at(site)}.`);
            else { failed = true; lines.push(`FAIL ${name} is ${d.toFixed(0)} blocks from ${at(site)}; must be within ${ARRIVAL_RADIUS}.`); }
        }
        return { status: failed ? STATUS.notDone : unknown ? STATUS.unknown : STATUS.passed, lines };
    },
};
export const ARRIVAL_RADIUS = 12;

// Run a check and describe the result for the model. passed is true only for PASSED.
export async function runCheck(bot, check) {
    const { status, lines } = await checks[check.name](bot, check.site);
    const text = [`CHECK ${check.spec}: ${status}`, ...lines];
    if (status === STATUS.unknown) {
        const pos = bot.entity?.position;
        const far = pos ? ` You are ${pos.distanceTo(new Vec3(check.site.x, check.site.y, check.site.z)).toFixed(0)} blocks from ${at(check.site)}.` : '';
        text.push(`You cannot tell from where you are.${far} Go within a few blocks of the site and check again, or vote abstain.`);
    }
    return { status, passed: status === STATUS.passed, text: text.join('\n') };
}
