// Puts the three-agent cooperation task (docs/mct-mvp/ASYNC-CONVERSATION.md)
// into the same starting state for every run, then hands each agent the goal.
//   node tools/mct-mvp/convo-task-start.mjs [--reset-only]
// Needs the survival server (RCON 25576) and the agents already in game on the
// survival MindServer (8082). Async run 02 started with MCT_A at 1 HP and 0
// food left over from run 01, because `clear` resets the inventory only.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { RconClient } from './rcon-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(`${root}package.json`);
const { io } = require('socket.io-client');
const AGENTS = ['MCT_A', 'MCT_B', 'MCT_C'];
const SITE = { x: 18, y: 99, z: 32 };
const START = { MCT_A: [16, 99, 30], MCT_B: [18, 99, 32], MCT_C: [20, 99, 30] };
const TASK = 'Team task for MCT_A, MCT_B and MCT_C. Goal: at x 18 y 99 z 32, place a crafting_table, a furnace next to it, and a chest with at least 4 sticks inside. Roles: MCT_A only collects wood (logs); MCT_B only mines stone (cobblestone); MCT_C does all crafting and placing, so MCT_A and MCT_B must drop their materials near MCT_C with !givePlayer for MCT_C to pick up. This is a ground drop, not a direct inventory transfer, and another nearby agent may pick it up first. Coordinate with the other two by talking to them; use !groupMessage for updates the whole team should hear. Tell them when you hand something over and ask when you need something. Start now.'
    // the same condition convo-score.mjs judges by; !endGoal refuses until it passes
    + ` [check: workshop@${SITE.x},${SITE.y},${SITE.z}]`;

const rcon = new RconClient({ password: 'mct-observability', port: Number(process.env.MCT_RCON_PORT || 25576) });
await rcon.connect();
const c = async cmd => { const body = (await rcon.command(cmd)).body; console.log(`${cmd} => ${body}`); return body; };

const online = await c('list');
const missing = AGENTS.filter(a => !online.includes(a));
if (missing.length) { rcon.close(); throw new Error(`not in game: ${missing.join(', ')}`); }

// the site: blocks and drops left by earlier runs
const box = `${SITE.x - 6} ${SITE.y - 3} ${SITE.z - 6} ${SITE.x + 6} ${SITE.y + 3} ${SITE.z + 6}`;
for (const block of ['crafting_table', 'furnace', 'chest']) await c(`fill ${box} air replace minecraft:${block}`);
await c(`kill @e[type=item,x=${SITE.x},y=${SITE.y},z=${SITE.z},distance=..32]`);
for (const mob of ['zombie', 'skeleton', 'creeper', 'spider'])
    await c(`kill @e[type=${mob},x=${SITE.x},y=${SITE.y},z=${SITE.z},distance=..48]`);

// the agents: empty inventory, full health and food, same spot, morning
for (const a of AGENTS) {
    await c(`clear ${a}`);
    await c(`effect clear ${a}`);
    // instant_health 5 heals well past 20 HP; saturation 1 for 10 ticks fills food
    await c(`effect give ${a} minecraft:instant_health 1 5 true`);
    await c(`effect give ${a} minecraft:saturation 1 20 true`);
    await c(`tp ${a} ${START[a].join(' ')}`);
    await c(`spawnpoint ${a} ${SITE.x} ${SITE.y} ${SITE.z}`);
}
await c('time set 1600');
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
setTimeout(() => { socket.close(); console.log(`task started ${new Date().toISOString()}`); process.exit(0); }, 500);
