// Command parsing, without Minecraft or a model: curly quotes as string quotes,
// apostrophes inside strings, and the wrong-count error naming the usage.
// Cases come from async run 13's agent logs.
//   node tools/mct-mvp/command-parse-smoke.mjs
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { minecraft_version: '1.20.1', language: 'en' });
const { parseCommandMessage, containsCommand, truncCommandMessage, executeCommand } = await imp('src/agent/commands/index.js');

const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };

await check('curly double quotes parse as strings (run 13: MCT_A\'s !vote got 0 args)', async () => {
    const p = parseCommandMessage('!vote(“vote-1”, “no”, “chest sticks not verifiable from my range”)');
    assert.deepEqual(p, { commandName: '!vote', args: ['vote-1', 'no', 'chest sticks not verifiable from my range'] });
});

await check('a curly apostrophe inside a straight-quoted string stays (run 13: MCT_C)', async () => {
    const p = parseCommandMessage('!groupMessage("MCT_A: need 4 logs. MCT_B: need 8 cobblestone. I’ll craft/place at x18 y99 z32.")');
    assert.deepEqual(p.args, ['MCT_A: need 4 logs. MCT_B: need 8 cobblestone. I’ll craft/place at x18 y99 z32.']);
});

await check('a curly apostrophe inside a curly-quoted string stays', async () => {
    const p = parseCommandMessage('!groupMessage(“I’ll craft MCT_B’s pickaxe”)');
    assert.deepEqual(p.args, ['I’ll craft MCT_B’s pickaxe']);
});

await check('a straight apostrophe inside a string stays', async () => {
    const p = parseCommandMessage(`!groupMessage("A's no was because of unverified chest sticks.")`);
    assert.deepEqual(p.args, [`A's no was because of unverified chest sticks.`]);
});

await check('curly and straight quotes mixed in one call, with numbers', async () => {
    const p = parseCommandMessage('!startConversation(“MCT_C”, "Need 8 cobblestone")');
    assert.deepEqual(p, { commandName: '!startConversation', args: ['MCT_C', 'Need 8 cobblestone'] });
    assert.deepEqual(parseCommandMessage('!vote("vote-2", “yes”, "check passes at site")').args, ['vote-2', 'yes', 'check passes at site']);
    assert.deepEqual(parseCommandMessage('!goToCoordinates(18, 99, 32, 3)').args, [18, 99, 32, 3]);
});

await check('straight-quoted calls parse as before', async () => {
    assert.deepEqual(parseCommandMessage('!vote("vote-2", "yes", "check passes at site")'),
        { commandName: '!vote', args: ['vote-2', 'yes', 'check passes at site'] });
    assert.deepEqual(parseCommandMessage('!goToCoordinates(18, 99, 32, 3)'),
        { commandName: '!goToCoordinates', args: [18, 99, 32, 3] });
    assert.deepEqual(parseCommandMessage('!rememberHere("workshop")'),
        { commandName: '!rememberHere', args: ['workshop'] });
    assert.deepEqual(parseCommandMessage('!checkGoal'), { commandName: '!checkGoal', args: [] });
    assert.deepEqual(parseCommandMessage('\n\n!checkGoal'), { commandName: '!checkGoal', args: [] });
});

await check('containsCommand and truncCommandMessage read curly-quoted calls, and the cut keeps the original text', async () => {
    const msg = '!vote(“vote-1”, “no”, “not verified”) and then some chatter';
    assert.equal(containsCommand(msg), '!vote');
    assert.equal(truncCommandMessage(msg), '!vote(“vote-1”, “no”, “not verified”)');
    assert.equal(truncCommandMessage('Sure. !stop and more'), 'Sure. !stop');
});

await check('no parentheses: the error names the usage (run 13: "!groupMessage Have 13 spare oak logs...")', async () => {
    const out = parseCommandMessage('!groupMessage Have 13 spare oak logs at my spot if anyone needs wood. Standing by.');
    assert.equal(out, 'Command !groupMessage was given 0 args, but requires 1 args. Use: !groupMessage("message"), with every string in straight double quotes "like this".');
});

await check('the usage quotes strings and names but not numbers', async () => {
    assert.match(parseCommandMessage('!vote'), /requires 3 args\. Use: !vote\("vote_id", "choice", "reason"\)/);
    assert.match(parseCommandMessage('!givePlayer("MCT_C")'), /was given 1 args, but requires 3 args\. Use: !givePlayer\("player_name", "item_name", num\)/);
    assert.match(parseCommandMessage('!goToCoordinates(18, 99)'), /Use: !goToCoordinates\(x, y, z, closeness\)/);
});

await check('executeCommand returns the same usage error', async () => {
    const out = await executeCommand({}, '!groupMessage Heading to site now to verify chest and vote.');
    assert.match(out, /^Command !groupMessage was given 0 args, but requires 1 args\. Use: !groupMessage\("message"\)/);
});

await check('optional navigation and stop arguments preserve old calls and accept explicit decisions', async () => {
    assert.deepEqual(parseCommandMessage('!goToCoordinates(-800, 0, 32, 12, "area", "walk")').args, [-800, 0, 32, 12, 'area', 'walk']);
    assert.deepEqual(parseCommandMessage('!goToCoordinates(-800, 0, 32, 12, "area")').args, [-800, 0, 32, 12, 'area']);
    assert.deepEqual(parseCommandMessage('!stop').args, []);
    assert.deepEqual(parseCommandMessage('!stop("cliff ahead", "inspect bypass")').args, ['cliff ahead', 'inspect bypass']);
    assert.deepEqual(parseCommandMessage('!goToSurface("dig")').args, ['dig']);
    assert.match(parseCommandMessage('!goToCoordinates(1, 2, 3, 4, "area", "walk", "extra")'), /requires 4-6 args/);
    const { getCommand } = await imp('src/agent/commands/index.js');
    const command = getCommand('!stop');
    const perform = command.perform;
    try {
        command.perform = (_agent, ...args) => args;
        assert.deepEqual(await executeCommand({}, '!stop("cliff ahead", "inspect bypass")'), ['cliff ahead', 'inspect bypass']);
        assert.deepEqual(await executeCommand({}, '!stop'), []);
    } finally { command.perform = perform; }
});

console.log(JSON.stringify({ ok: true, checks: results.length }));
process.exit(0);
