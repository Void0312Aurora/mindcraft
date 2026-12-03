// Puts the three-agent travel task into the same starting state for every run,
// then hands each agent the goal. The route and rules are in
// config/mct-mvp/scenario.json (west route, user-confirmed 2026-10-29/31).
//   node tools/mct-mvp/travel-task-start.mjs [--reset-only] [--to x,y,z]
// --to replaces the destination, e.g. for a short trial route.
// Needs the survival server (RCON 25576) and the agents already in game on the
// survival MindServer (8082).
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { RconClient } from './rcon-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(`${root}package.json`);
const { io } = require('socket.io-client');
const scenario = JSON.parse(readFileSync(`${root}config/mct-mvp/scenario.json`, 'utf8'));
const AGENTS = scenario.agents;
const START = scenario.route.start;
const toArg = process.argv[process.argv.indexOf('--to') + 1];
const DEST = process.argv.includes('--to') ? Object.fromEntries(toArg.split(',').map(Number).map((v, i) => [['x', 'y', 'z'][i], v])) : scenario.route.destination;
const RADIUS = scenario.route.arrivalRadius;
const TASK = `Team travel task for ${AGENTS.join(', ')}. All three of you must travel together on foot from here, (${START.x}, ${START.y}, ${START.z}), `
    + `to (${DEST.x}, ${DEST.y}, ${DEST.z}), and all three must be within ${RADIUS} blocks of it at the end. You start with nothing. `
    + `Stay together, gather what you need on the way (food, tools, light), and keep each other alive. `
    + `At night, sleep: the night is only skipped when all three of you are in a bed at the same time, so agree on when and where, and make beds (3 wool and 3 planks each) if you can. `
    + `If you die you respawn at the start; come back to the team. Use !groupMessage to coordinate and @name when a message is for one teammate. Start now.`
    + ` [check: arrival@${DEST.x},${DEST.y},${DEST.z}]`;

if (process.env.MCT_TASK_MANIFEST) writeFileSync(process.env.MCT_TASK_MANIFEST,
    JSON.stringify({ scenario, destination: DEST, task: TASK, issuedAt: new Date().toISOString() }, null, 2));

const rcon = new RconClient({ password: 'mct-observability', port: Number(process.env.MCT_RCON_PORT || 25576) });
await rcon.connect();
const c = async cmd => { const body = (await rcon.command(cmd)).body; console.log(`${cmd} => ${body}`); return body; };

const online = await c('list');
const missing = AGENTS.filter(a => !online.includes(a));
if (missing.length) { rcon.close(); throw new Error(`not in game: ${missing.join(', ')}`); }

await c(`gamerule playersSleepingPercentage ${scenario.sleep.playersSleepingPercentage}`);
await c(`kill @e[type=item,x=${START.x},y=${START.y},z=${START.z},distance=..32]`);
for (const mob of ['zombie', 'skeleton', 'creeper', 'spider'])
    await c(`kill @e[type=${mob},x=${START.x},y=${START.y},z=${START.z},distance=..48]`);
// the agents: empty inventory, full health and food, side by side at the start;
// a death respawns at the start (scenario.deaths: respawn)
for (const [i, a] of AGENTS.entries()) {
    await c(`clear ${a}`);
    await c(`effect clear ${a}`);
    await c(`effect give ${a} minecraft:instant_health 1 5 true`);
    await c(`effect give ${a} minecraft:saturation 1 20 true`);
    await c(`tp ${a} ${START.x + i - 1} ${START.y} ${START.z}`);
    await c(`spawnpoint ${a} ${START.x} ${START.y} ${START.z}`);
}
await c('time set 1000');
await c('weather clear');
await new Promise(r => setTimeout(r, 1500));
for (const a of AGENTS) {
    const health = Number((await c(`data get entity ${a} Health`)).match(/([\d.]+)f/)?.[1]);
    const food = Number((await c(`data get entity ${a} foodLevel`)).match(/data: (\d+)/)?.[1]);
    if (!(health >= 20 && food >= 20)) { rcon.close(); throw new Error(`${a} not restored: health ${health}, food ${food}`); }
}
rcon.close();

if (process.argv.includes('--reset-only')) process.exit(0);
const socket = io(`http://127.0.0.1:${process.env.MCT_MINDSERVER_PORT || 8082}`, { reconnection: false });
await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
for (const a of AGENTS) {
    socket.emit('send-message', a, { from: 'MCT_Observer', message: `!goal("${TASK}")` });
    console.log(`goal sent to ${a}`);
}
setTimeout(() => { socket.close(); console.log(`travel started ${new Date().toISOString()} to (${DEST.x}, ${DEST.y}, ${DEST.z})`); process.exit(0); }, 500);
