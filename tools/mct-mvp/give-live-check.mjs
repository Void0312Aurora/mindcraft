// Live check of giveToPlayer against the survival server (25587, RCON 25576);
// requires the server running. Two scripted bots, no model: MCT_Giver gives
// oak_log to MCT_Taker. Async run 15 reported two gives as failed that the
// receiver did get; run 14 had three that lay on the ground. Checks:
//  1) a normal give is reported as received, with the count;
//  2) a receiver that stands still out of reach (as with item_collecting off)
//     is reported as not having picked them up, with where they lie, and gets
//     the notice; when it then walks over, the items reach it;
// Changes nothing in the world except the two bots and the items they handle.
//   node tools/mct-mvp/give-live-check.mjs
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { host: '127.0.0.1', port: 25587, minecraft_version: '1.20.1', auth: 'offline' });
const mc = await imp('src/utils/mcdata.js');
const skills = await imp('src/agent/library/skills.js');
const { RconClient } = await imp('tools/mct-mvp/rcon-client.mjs');
const pf = (await import('mineflayer-pathfinder')).default;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rcon = new RconClient({ password: 'mct-observability', port: 25576 });
await rcon.connect();
const c = cmd => rcon.command(cmd).then(r => r.body);

const spawn = name => new Promise((resolve, reject) => {
    const bot = mc.initBot(name);
    bot.output = '';
    bot.modes = { isOn: () => false, pause() {}, unpause() {} };
    bot.once('spawn', () => resolve(bot));
    bot.once('error', reject);
    setTimeout(() => reject(new Error(`${name} did not spawn`)), 60000);
});
const giver = await spawn('MCT_Giver');
const taker = await spawn('MCT_Taker');
const notices = [];
giver.notifyGive = (to, text) => notices.push({ to, text });
const count = (bot, item) => bot.inventory.items().filter(i => i.name === item).reduce((n, i) => n + i.count, 0);
const results = [];
let failed = false;
const check = async (label, fn) => {
    try { await fn(); results.push(label); console.log('PASS', label); }
    catch (e) { failed = true; console.log('FAIL', label, '-', e.message); }
};
// an open, flat spot near the site, away from the workshop blocks
const SPOT = [10.5, 100, 40.5];

try {
    for (const b of ['MCT_Giver', 'MCT_Taker']) {
        await c(`gamemode survival ${b}`); await c(`clear ${b}`);
        await c(`effect give ${b} minecraft:resistance 120 4 true`);
    }
    await c(`tp MCT_Giver ${SPOT.join(' ')}`);
    await c(`tp MCT_Taker ${SPOT[0] + 4} ${SPOT[1]} ${SPOT[2]}`);
    await sleep(3000);

    await check('a normal give is reported as received, with the count', async () => {
        await c('give MCT_Giver minecraft:oak_log 6');
        await sleep(1000);
        giver.output = '';
        // the receiver walks onto the items as item_collecting would, once it is told where
        const walk = (async () => {
            const until = Date.now() + 8000;
            while (!notices.length && Date.now() < until) await sleep(100);
            await sleep(2200);
            const n = notices.at(-1)?.text.match(/at \((-?\d+), (-?\d+), (-?\d+)\)/)?.slice(1).map(Number);
            const item = Object.values(taker.entities).find(e => e.name === 'item' && e.getDroppedItem?.()?.name === 'oak_log');
            const p = item ? item.position : n && { x: n[0] + 0.5, y: n[1], z: n[2] + 0.5 };
            if (p) await skills.goToPosition(taker, p.x, p.y, p.z, 0).catch(() => {});
        })();
        const ok = await skills.giveToPlayer(giver, 'oak_log', 'MCT_Taker', 6);
        await walk;
        console.log('   ', giver.output.trim().replace(/\n/g, ' | '));
        assert.equal(ok, true);
        assert.match(giver.output, /MCT_Taker received 6 oak_log/);
        assert.equal(count(taker, 'oak_log'), 6);
        assert.ok(notices.some(n => n.to === 'MCT_Taker' && /dropped 6 oak_log for you at \(/.test(n.text)), 'the receiver was told where');
    });

    await check('items the receiver does not pick up are reported with where they lie', async () => {
        await c('clear MCT_Taker'); await c('give MCT_Giver minecraft:oak_log 4');
        await c(`tp MCT_Taker ${SPOT[0] + 4} ${SPOT[1]} ${SPOT[2]}`);
        await sleep(1500);
        giver.output = '';
        // the receiver will not take them (as with item_collecting off): once the
        // giver is next to it, it moves off out of pickup range and stays
        const dodge = (async () => {
            const until = Date.now() + 15000;
            while (taker.entity.position.distanceTo(giver.entity.position) > 4 && Date.now() < until) await sleep(100);
            await c(`tp MCT_Taker ${SPOT[0] + 4} ${SPOT[1]} ${SPOT[2] + 8}`);
        })();
        const ok = await skills.giveToPlayer(giver, 'oak_log', 'MCT_Taker', 4);
        await dodge;
        console.log('   ', giver.output.trim().replace(/\n/g, ' | '));
        assert.equal(ok, false);
        assert.match(giver.output, /4 oak_log still on the ground at \(-?\d+, -?\d+, -?\d+\); MCT_Taker has not picked them up yet/);
        assert.doesNotMatch(giver.output, /never received/);
        // they are still there; the receiver walks over and gets them
        await c('tp MCT_Giver 0 101 50'); // the giver steps off so it does not pick them up
        const item = Object.values(taker.entities).find(e => e.name === 'item' && e.getDroppedItem?.()?.name === 'oak_log');
        assert.ok(item, 'the items are still on the ground');
        await skills.goToPosition(taker, item.position.x, item.position.y, item.position.z, 0).catch(() => {});
        await sleep(1500);
        assert.equal(count(taker, 'oak_log'), 4, 'the receiver got them by walking to the notice position');
    });
} finally {
    for (const b of ['MCT_Giver', 'MCT_Taker']) { await c(`clear ${b}`).catch(() => {}); await c(`kick ${b}`).catch(() => {}); }
    await c('kill @e[type=item,x=10,y=100,z=40,distance=..12]').catch(() => {});
    rcon.close();
    console.log(failed ? 'FAIL' : `PASS ${results.length} checks`);
    setTimeout(() => process.exit(failed ? 1 : 0), 500);
}
