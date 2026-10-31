// Live check for the goal completion check (src/agent/tasks/goal_checks.js)
// against the survival server (25587, RCON 25576); requires the server running.
// Builds the layouts the cooperation task produced on the test pad and checks
// the in-game check reaches the same verdict as the scorer (convo-score.mjs):
//   1) run 10's layout: furnace diagonal to the table -> NOT DONE, says why
//   2) furnace sharing a face, chest with 4 sticks   -> PASSED
//   3) chest with 3 sticks                            -> NOT DONE
//   4) from 34 blocks off: table and furnace seen, chest out of reach -> UNKNOWN
//   5) from 34 blocks off, diagonal furnace           -> NOT DONE
import { pathToFileURL, fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { host: '127.0.0.1', port: 25587, minecraft_version: '1.20.1', auth: 'offline' });
const mc = await imp('src/utils/mcdata.js');
const { parseCheck, runCheck } = await imp('src/agent/tasks/goal_checks.js');
const { RconClient } = await imp('tools/mct-mvp/rcon-client.mjs');
const { preparePad, releasePad } = await imp('tools/mct-mvp/test-pad.mjs');
const bot = mc.initBot('MCT_Check'); bot.output = '';
const rcon = new RconClient({ password: 'mct-observability', port: 25576 });
await new Promise(r => bot.once('spawn', r)); await rcon.connect();
const c = x => rcon.command(x); const sleep = ms => new Promise(r => setTimeout(r, ms));
const site = { x: 202, y: 151, z: 202 };
const check = parseCheck(`workshop@${site.x},${site.y},${site.z}`);
const layout = async ({ table, furnace, chest, sticks }) => {
    await c(`fill 196 151 196 208 154 208 air`);
    await c(`setblock ${table.join(' ')} crafting_table`);
    await c(`setblock ${furnace.join(' ')} furnace`);
    await c(`setblock ${chest.join(' ')} chest`);
    if (sticks) await c(`item replace block ${chest.join(' ')} container.0 with stick ${sticks}`);
    await sleep(1200);
};
try {
    await c('gamemode survival MCT_Check'); await c('clear MCT_Check');
    await preparePad(rcon);
    await c(`tp MCT_Check ${site.x + 0.5} ${site.y} ${site.z + 2.5}`);
    await sleep(2500);

    await layout({ table: [201, 151, 202], furnace: [202, 151, 201], chest: [202, 151, 202], sticks: 4 });
    let r = await runCheck(bot, check);
    console.log(r.text.replace(/^/gm, '   '));
    assert.equal(r.passed, false, 'a diagonal furnace must not pass');
    assert.match(r.text, /FAIL furnace at \(202, 151, 201\) does not share a face with the crafting_table at \(201, 151, 202\)/);
    console.log('PASS diagonal furnace -> NOT DONE, with the reason');

    await layout({ table: [201, 151, 202], furnace: [201, 151, 201], chest: [202, 151, 202], sticks: 4 });
    r = await runCheck(bot, check);
    console.log(r.text.replace(/^/gm, '   '));
    assert.equal(r.passed, true, 'furnace next to the table, chest with 4 sticks');
    console.log('PASS correct layout -> PASSED');

    await layout({ table: [201, 151, 202], furnace: [201, 151, 201], chest: [202, 151, 202], sticks: 3 });
    r = await runCheck(bot, check);
    assert.equal(r.passed, false);
    assert.match(r.text, /FAIL chest at \(202, 151, 202\) has 3 stick, needs at least 4/);
    console.log('PASS 3 sticks -> NOT DONE, with the reason');

    // async run 13: from 32 and 38 blocks off the check said "none within 6
    // blocks"; from 21 off it could not open the chest and said FAIL
    await layout({ table: [201, 151, 202], furnace: [201, 151, 201], chest: [202, 151, 202], sticks: 4 });
    await c(`setblock ${site.x} 150 ${site.z + 34} stone`);
    await c(`tp MCT_Check ${site.x + 0.5} 151 ${site.z + 34.5}`);
    await sleep(2500);
    const t = Date.now();
    r = await runCheck(bot, check);
    console.log(r.text.replace(/^/gm, '   '));
    assert.equal(r.status, 'UNKNOWN', 'the chest cannot be opened from 34 blocks');
    assert.match(r.text, /ok   crafting_table at \(201, 151, 202\)/, 'the table is seen from 34 blocks off');
    assert.match(r.text, /ok   furnace at \(201, 151, 201\) is next to the crafting_table/);
    assert.match(r.text, /\?    chest at \(202, 151, 202\): too far to open/);
    assert.match(r.text, /You are 3\d blocks from \(202, 151, 202\)\. Go within a few blocks of the site and check again, or vote abstain\./);
    assert.ok(Date.now() - t < 5000, `no 20 s wait on an out-of-reach chest (took ${Date.now() - t} ms)`);
    console.log('PASS 34 blocks off: blocks seen, chest out of reach -> UNKNOWN, no 20 s wait');

    await layout({ table: [201, 151, 202], furnace: [202, 151, 201], chest: [202, 151, 202], sticks: 4 });
    r = await runCheck(bot, check);
    assert.equal(r.status, 'NOT DONE', 'a diagonal furnace fails from far away too');
    assert.match(r.text, /FAIL furnace at \(202, 151, 201\) does not share a face/);
    console.log('PASS 34 blocks off: diagonal furnace -> NOT DONE');
} finally {
    await c(`setblock ${site.x} 150 ${site.z + 34} air`).catch(() => {});
    await releasePad(rcon); rcon.close(); bot.quit(); setTimeout(() => process.exit(process.exitCode || 0), 300);
}
