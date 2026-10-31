// !endGoal with a goal completion check, without Minecraft or a model: the real
// SelfPrompter and the real !goal / !goalCheck / !checkGoal / !proposeEndGoal /
// !endGoal commands, over a fake world that the test lays out block by block.
// A real MindServer holds the votes; this agent is the only one in game.
//   node tools/mct-mvp/goal-check-smoke.mjs
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import Vec3 from 'vec3';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { minecraft_version: '1.20.1', language: 'en' });
const { SelfPrompter } = await imp('src/agent/self_prompter.js');
const { getCommand } = await imp('src/agent/commands/index.js');
const { createMindServer, registerAgent } = await imp('src/mindcraft/mindserver.js');
const { serverProxy } = await imp('src/agent/mindserver_proxy.js');
const convoManager = (await imp('src/agent/conversation.js')).default;
const PORT = 18151;
const server = createMindServer(false, PORT);
await new Promise(r => server.once('listening', r));
registerAgent({ profile: { name: 'MCT_A' } }, 0);

// fake world: blocks by "x,y,z", chests hold a stick count
let blocks = {}; let sticks = {};
let loaded = true; // false: the site's chunks are not loaded for this bot
let opens = 0;
const key = p => `${p.x},${p.y},${p.z}`;
const bot = {
    _goalCheckBlocks: (bot, types) => Object.entries(blocks)
        .filter(([, name]) => types.includes(name))
        .map(([k, name]) => { const [x, y, z] = k.split(',').map(Number); return { name, position: new Vec3(x, y, z) }; }),
    blockAt: pos => loaded ? ({ name: blocks[key(pos)] || 'air', position: pos }) : null,
    openContainer: async block => { opens++; return { containerItems: () => [{ name: 'stick', count: sticks[key(block.position)] || 0 }], close() {} }; },
};
const events = [];
const saved = [];
const agent = {
    name: 'MCT_A',
    bot, isIdle: () => true, openChat() {},
    actions: { stop: async () => {} },
    history: { save: async () => { saved.push(Date.now()); } },
    telemetry: { goalCheck: (spec, passed, text, via, status) => events.push({ spec, passed, via, status, text }) },
    // stands in for the self-prompt loop: the test only looks at goal state
    handleMessage: async () => { await new Promise(r => setTimeout(r, 20)); return true; },
};
agent.self_prompter = new SelfPrompter(agent);
agent.self_prompter.cooldown = 10;
agent.self_prompter.startLoop = () => {}; // the loop itself is not under test
convoManager.initAgent(agent);
await serverProxy.connect('MCT_A', PORT);
Object.assign(settings, { minecraft_version: '1.20.1', language: 'en' });
serverProxy.agent = agent;
serverProxy.getSocket().emit('login-agent', 'MCT_A');
await new Promise(r => setTimeout(r, 500)); // agents-status: MCT_A is in game
const run = (name, ...args) => getCommand(name).perform(agent, ...args);
const layout = (b, s = {}) => { blocks = b; sticks = s; };
const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };

await check('a goal whose prompt names a check gets it', async () => {
    await run('!goal', 'Build the workshop. [check: workshop@18,99,32]');
    assert.equal(agent.self_prompter.check?.spec, 'workshop@18,99,32');
    assert.equal(agent.self_prompter.isActive(), true);
});

// async run 10: furnace (18,99,31) diagonal to the table (17,99,32)
await check('!proposeEndGoal refuses while the check fails, says why, and the goal keeps running', async () => {
    layout({ '17,99,32': 'crafting_table', '18,99,31': 'furnace', '18,99,32': 'chest' }, { '18,99,32': 4 });
    const out = await run('!proposeEndGoal');
    assert.match(out, /^\n?CHECK workshop@18,99,32: NOT DONE/);
    assert.match(out, /FAIL furnace at \(18, 99, 31\) does not share a face with the crafting_table at \(17, 99, 32\)/);
    assert.match(out, /No vote opened/);
    assert.equal(agent.self_prompter.isActive(), true, 'still self-prompting');
    assert.equal(agent.self_prompter.check?.spec, 'workshop@18,99,32', 'check still set');
    assert.deepEqual(events.at(-1), { spec: 'workshop@18,99,32', passed: false, via: 'propose', status: 'NOT DONE', text: events.at(-1).text });
});

await check('!endGoal on a checked goal is refused with an error until a vote has passed', async () => {
    const out = await run('!endGoal');
    assert.match(out, /^The goal is NOT ended: no end-goal vote has passed for workshop@18,99,32\. Check it with !checkGoal, then open one with !proposeEndGoal\./);
    assert.equal(agent.self_prompter.check?.spec, 'workshop@18,99,32');
});

await check('!checkGoal reports the same verdict without ending anything', async () => {
    const out = await run('!checkGoal');
    assert.match(out, /NOT DONE/);
    assert.equal(agent.self_prompter.check?.spec, 'workshop@18,99,32');
    assert.equal(events.at(-1).via, 'checkGoal');
    assert.equal(events.at(-1).status, 'NOT DONE');
});

// async run 13: MCT_A, 21 blocks off, could not open the chest and voted no on a finished goal
const DONE = [{ '17,99,32': 'crafting_table', '17,99,31': 'furnace', '18,99,32': 'chest' }, { '18,99,32': 4 }];
await check('a chest out of reach makes the check UNKNOWN, not NOT DONE; it is not tried, and the text says how far and what to do', async () => {
    layout(...DONE);
    bot.entity = { position: new Vec3(18.5, 99, 53.5) }; // 21 blocks south of the site
    opens = 0;
    const out = await run('!checkGoal');
    assert.match(out, /^\n?CHECK workshop@18,99,32: UNKNOWN\n/);
    assert.match(out, /ok   crafting_table at \(17, 99, 32\)/);
    assert.match(out, /ok   furnace at \(17, 99, 31\) is next to the crafting_table/);
    assert.match(out, /\?    chest at \(18, 99, 32\): too far to open \(21 blocks; it opens from 6 or closer\)/);
    assert.match(out, /You cannot tell from where you are\. You are 22 blocks from \(18, 99, 32\)\. Go within a few blocks of the site and check again, or vote abstain\./);
    assert.doesNotMatch(out, /FAIL/);
    assert.equal(opens, 0, 'an out-of-reach chest is not opened (it would wait 20 s)');
    assert.equal(events.at(-1).status, 'UNKNOWN');
    assert.equal(events.at(-1).passed, false);
});

await check('a chest in reach that will not open is UNKNOWN too', async () => {
    bot.entity = { position: new Vec3(18.5, 99, 34.5) };
    const realOpen = bot.openContainer;
    bot.openContainer = async () => { throw new Error('Event windowOpen did not fire within timeout of 20000ms'); };
    try {
        const out = await run('!checkGoal');
        assert.match(out, /^\n?CHECK workshop@18,99,32: UNKNOWN/);
        assert.match(out, /\?    chest at \(18, 99, 32\): it would not open, so its sticks were not counted\./);
    } finally { bot.openContainer = realOpen; }
});

await check('the site\'s chunks not loaded: UNKNOWN, with nothing claimed missing', async () => {
    loaded = false;
    bot.entity = { position: new Vec3(18.5, 99, 300.5) };
    const out = await run('!checkGoal');
    assert.match(out, /^\n?CHECK workshop@18,99,32: UNKNOWN\n\?    the area around \(18, 99, 32\) is not loaded for you/);
    assert.match(out, /You are 269 blocks from/);
    assert.doesNotMatch(out, /FAIL|none within/);
    loaded = true;
});

await check('something really wrong still says NOT DONE, even from far away', async () => {
    bot.entity = { position: new Vec3(18.5, 99, 53.5) };
    layout({ '17,99,32': 'crafting_table', '18,99,31': 'furnace', '18,99,32': 'chest' }, { '18,99,32': 4 }); // diagonal furnace
    const out = await run('!checkGoal');
    assert.match(out, /^\n?CHECK workshop@18,99,32: NOT DONE/);
    assert.match(out, /FAIL furnace at \(18, 99, 31\) does not share a face/);
    assert.match(out, /\?    chest at \(18, 99, 32\): too far to open/, 'the unseen chest is still reported as unseen');
    assert.doesNotMatch(out, /You cannot tell from where you are/);
    layout(...DONE);
    sticks = { '18,99,32': 3 };
    bot.entity = { position: new Vec3(18.5, 99, 34.5) };
    assert.match(await run('!checkGoal'), /NOT DONE[\s\S]*FAIL chest at \(18, 99, 32\) has 3 stick, needs at least 4/);
});

await check('blocks are seen from far away: the search is centred on the site (run 13: "none within 6 blocks" from 38 off)', async () => {
    const { runCheck, parseCheck } = await imp('src/agent/tasks/goal_checks.js');
    // a fake bot with a real-shaped findBlocks: it records where the search is centred
    const calls = [];
    const far = {
        entity: { position: new Vec3(56, 99, 32) }, // 38 blocks east
        blockAt: pos => ({ name: DONE[0][key(pos)] || 'air', position: pos }),
        findBlocks: ({ point, matching, maxDistance }) => {
            calls.push({ point: point.clone(), maxDistance });
            return Object.entries(DONE[0]).map(([k, name]) => { const [x, y, z] = k.split(',').map(Number); return { name, position: new Vec3(x, y, z) }; })
                .filter(b => matching(b) && b.position.distanceTo(point) <= maxDistance).map(b => b.position);
        },
        openContainer: async () => { throw new Error('out of reach'); },
    };
    const r = await runCheck(far, parseCheck('workshop@18,99,32'));
    assert.equal(r.status, 'UNKNOWN', 'the chest cannot be opened from 38 blocks');
    assert.match(r.text, /ok   crafting_table at \(17, 99, 32\)/);
    assert.match(r.text, /ok   furnace at \(17, 99, 31\) is next to the crafting_table/);
    assert.ok(calls.length > 0 && calls.every(c => c.point.x === 18 && c.point.y === 99 && c.point.z === 32), 'every search is centred on the site');
    assert.ok(calls.every(c => c.maxDistance >= Math.hypot(6, 3, 6)), 'the search covers the corners of the box');
    delete bot.entity;
});

// alone in game the agent is the only voter (goal-vote-smoke covers the team vote)
await check('alone in game: the vote passes on its own yes, then !endGoal ends the goal and the agent keeps working', async () => {
    layout({ '17,99,32': 'crafting_table', '17,99,31': 'furnace', '18,99,32': 'chest' }, { '18,99,32': 4 });
    const out = await run('!proposeEndGoal');
    assert.match(out, /^CHECK workshop@18,99,32: PASSED[\s\S]*Opened vote vote-\d+, and it has passed[\s\S]*Call !endGoal/);
    assert.equal(agent.self_prompter.check?.spec, 'workshop@18,99,32', 'proposing does not end the goal');
    const end = await run('!endGoal');
    assert.match(end, /End-goal vote vote-\d+ passed[\s\S]*Goal done and verified\. Your new goal: The team goal is done and verified\. Keep working/);
    assert.equal(agent.self_prompter.check, null, 'the check is cleared');
    assert.equal(agent.self_prompter.isActive(), true, 'it is still self-prompting, on the follow-up goal');
    assert.match(agent.self_prompter.prompt, /^The team goal is done and verified\. Keep working on your own/);
});

await check('the follow-up goal has no check, so a later !endGoal stops as before', async () => {
    const out = await run('!endGoal');
    assert.equal(out, 'Self-prompting stopped.');
    assert.equal(agent.self_prompter.isActive(), false);
});

await check('!goalCheck sets a check on a running goal; an unknown one is refused', async () => {
    await run('!goal', 'Build the workshop.');
    assert.equal(agent.self_prompter.check, null);
    assert.match(await run('!goalCheck', 'nonsense'), /^Unknown check "nonsense"/);
    assert.match(await run('!goalCheck', 'workshop@18,99,32'), /^Goal check set: workshop@18,99,32/);
    assert.ok(saved.length > 0, 'the check is saved with the goal');
    layout({});
    assert.match(await run('!proposeEndGoal'), /FAIL crafting_table: none within 6 blocks of \(18, 99, 32\)/);
});

await check('a check survives a restart (saved with the goal and restored)', async () => {
    const { parseCheck } = await imp('src/agent/tasks/goal_checks.js');
    const sp = new SelfPrompter(agent); sp.startLoop = () => {};
    await sp.handleLoad('Build the workshop.', 1, parseCheck('workshop@18,99,32'));
    assert.equal(sp.check?.spec, 'workshop@18,99,32');
});

console.log(JSON.stringify({ ok: true, checks: results.length }));
process.exit(0);
