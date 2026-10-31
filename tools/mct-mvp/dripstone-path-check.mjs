// Live check against the survival server (25587, RCON 25576); requires the server running.
// The run-13 stalagmite: MCT_B walked the tunnel past (18, 83, 7) twice and was
// impaled the second time. A scripted bot (no model) is placed at the tunnel
// mouth and plans to the site with plain Movements and with makeMovements.
// Only success paths count, and only each move's own floored cell: the path the
// bot follows is post-processed onto block tops (standing on the tip shows as
// (18.44, 83.69, 7.44)). Then the bot walks the makeMovements route for real.
// Changes nothing in the world except the bot's position and gamemode.
//   node tools/mct-mvp/dripstone-path-check.mjs [--walk]
import { pathToFileURL, fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { host: '127.0.0.1', port: 25587, minecraft_version: '1.20.1', auth: 'offline' });
const mc = await imp('src/utils/mcdata.js');
const skills = await imp('src/agent/library/skills.js');
const { RconClient } = await imp('tools/mct-mvp/rcon-client.mjs');
const pf = (await import('mineflayer-pathfinder')).default;

const NAME = 'MCT_Path';
const TIP = { x: 18, y: 83, z: 7 };
const START = [19.5, 85, -8.5];
const GOAL = [18, 99, 32];
const walk = process.argv.includes('--walk');
const bot = mc.initBot(NAME);
bot.output = '';
bot.modes = { isOn: () => false, pause() {}, unpause() {} };
const rcon = new RconClient({ password: 'mct-observability', port: 25576 });
await new Promise((res, rej) => { bot.once('spawn', res); bot.once('kicked', rej); bot.once('error', rej); });
await rcon.connect();
const c = x => rcon.command(x).then(r => r.body);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const near = p => Math.abs(p.x - TIP.x) <= 1 && Math.abs(p.z - TIP.z) <= 1 && p.y >= 82 && p.y <= 85;
const onTip = p => p.x === TIP.x && p.z === TIP.z && (p.y === TIP.y || p.y === TIP.y + 1);
// A* moves are integer cells; the feet of a bot standing on the tip are in the
// cell above it, (18, 84, 7). The bot's position while walking has y 83.69 there.
const cell = p => ({ x: Math.floor(p.x), y: Math.ceil(p.y - 0.001), z: Math.floor(p.z) });

async function plan(label, movements) {
    // keep thinking until A* finishes; partial results are not routes
    const goal = new pf.goals.GoalNear(...GOAL, 2);
    const gen = bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout: 20000, tickTimeout: 2000 });
    let result = null;
    for (const { result: r } of gen) { result = r; if (r.status !== 'partial') break; }
    // getPathFromTo returns the path post-processed onto block tops (standing on
    // the tip is (18.44, 83.69, 7.44)), so take each point's own cell
    const cells = result.path.map(cell);
    const hit = cells.filter(onTip);
    const passBy = cells.filter(near).map(p => `(${p.x},${p.y},${p.z})`);
    console.log(`${label.padEnd(14)} ${result.status.padEnd(8)} nodes ${String(cells.length).padStart(3)}  ` +
        `${result.time.toFixed(0)} ms  on the tip: ${hit.length ? hit.map(p => `(${p.x},${p.y},${p.z})`).join(' ') : 'no'}  near it: ${passBy.join(' ') || '-'}`);
    return { status: result.status, onTip: hit.length > 0 };
}

let failed = false;
try {
    await c(`gamemode survival ${NAME}`);
    await c(`effect give ${NAME} minecraft:resistance 120 4 true`);
    await c(`tp ${NAME} ${START.join(' ')}`);
    await sleep(3000);
    for (let i = 0; i < 20 && !bot.entity.onGround; i++) await sleep(250);
    const tipName = bot.blockAt(new (await import('vec3')).default(TIP.x, TIP.y, TIP.z))?.name;
    console.log('bot at', bot.entity.position.floored().toString(), '| block at the tip cell:', tipName);
    assert.equal(tipName, 'pointed_dripstone', 'the stalagmite is not where run 13 found it');

    const results = {};
    for (const [label, make] of [['plain', () => new pf.Movements(bot)], ['makeMovements', () => skills.makeMovements(bot)]]) {
        for (const destructive of [false, true]) {
            const m = make();
            if (!destructive) { m.canDig = false; m.allow1by1towers = false; }
            results[`${label}/${destructive ? 'dig' : 'nodig'}`] = await plan(`${label}${destructive ? ' +dig' : ''}`, m);
        }
    }
    for (const k of ['makeMovements/nodig', 'makeMovements/dig'])
        if (results[k].status === 'success' && results[k].onTip) { failed = true; console.log(`FAIL ${k} planned a success path over the stalagmite`); }

    if (walk) {
        // walk the route goToGoal would pick, and watch the bot's own cells
        const visited = [];
        const watch = setInterval(() => { const p = cell(bot.entity.position); if (!visited.length || JSON.stringify(visited.at(-1)) !== JSON.stringify(p)) visited.push(p); }, 100);
        const hp0 = bot.health;
        const progress = setInterval(() => console.log('  walking at', bot.entity.position.floored().toString(), 'hp', bot.health), 10000);
        const limit = new Promise(r => setTimeout(() => { bot.pathfinder.setGoal(null); r('time limit'); }, 90000));
        try { console.log('walk ended:', await Promise.race([skills.goToPosition(bot, ...GOAL, 2).then(() => 'goToPosition returned'), limit])); } catch (e) { console.log('walk ended:', e.name); }
        clearInterval(progress);
        clearInterval(watch);
        const crossed = visited.filter(onTip);
        console.log(`walk: reached ${bot.entity.position.floored()}  health ${hp0} -> ${bot.health}  cells near the tip: ${visited.filter(near).map(p => `(${p.x},${p.y},${p.z})`).join(' ') || '-'}`);
        console.log(bot.output.trim().split('\n').join(' | '));
        if (crossed.length) { failed = true; console.log('FAIL the bot stood on the stalagmite'); }
    }
    console.log(failed ? 'FAIL' : 'PASS makeMovements keeps off the stalagmite');
} finally {
    rcon.close(); bot.quit(); setTimeout(() => process.exit(failed ? 1 : 0), 300);
}
