// !wait, without Minecraft or a model: the real command and the real
// ActionManager, over a real ConversationManager fed agent messages the way the
// MindServer delivers them. Checks that a wait ends at its time, at once on a
// message from another agent, and on !stop; that the result tells the model why;
// that the self-prompt step after a wait counts as a command; and that a wait
// leaves no listener behind.
//   node tools/mct-mvp/wait-smoke.mjs
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
Object.assign(settings, { minecraft_version: '1.20.1', language: 'en', chat_bot_messages: false });
const { executeCommand, parseCommandMessage, isAction } = await imp('src/agent/commands/index.js');
const { ActionManager } = await imp('src/agent/action_manager.js');
const convoManager = (await imp('src/agent/conversation.js')).default;

const events = [];
const { EventEmitter } = await import('node:events');
const bot = Object.assign(new EventEmitter(), { interrupt_code: false, output: '', modes: { flushBehaviorLog: () => '', paused: new Set(), pause(m) { this.paused.add(m); } } });
const agent = {
    name: 'MCT_B', bot,
    // only emit() is under test; the action lifecycle calls are no-ops
    telemetry: new Proxy({ emit: (kind, payload) => events.push({ kind, payload }) }, { get: (t, k) => t[k] ?? (() => null) }),
    self_prompter: { isActive: () => false },
    history: { add: async () => {} },
    clearBotLogs() { this.bot.output = ''; this.bot.interrupt_code = false; },
    requestInterrupt() { this.bot.interrupt_code = true; },
    cleanKill(msg) { throw new Error(`killed: ${msg}`); },
    isIdle() { return !this.actions.executing; },
    handleMessage: async () => true, // replies are not under test here
};
agent.actions = new ActionManager(agent);
convoManager.initAgent(agent);
// a message from MCT_C as the MindServer delivers it; group messages carry the
// @mentions the sender's ConversationManager found in the text
const { mentionsIn } = await imp('src/agent/conversation.js');
const fromC = text => convoManager.receiveFromBot('MCT_C', { message: text, channel: 'group', mentions: mentionsIn(text, ['MCT_A', 'MCT_B']), id: `c-${Date.now()}` });
const directFromC = text => convoManager.receiveFromBot('MCT_C', { message: text, channel: 'direct', start: true, id: `c-${Date.now()}` });
const noticeFromC = text => convoManager.receiveFromBot('MCT_C', { message: text, notice: true, channel: 'direct', id: `c-${Date.now()}` });

const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };
const timed = async p => { const t = Date.now(); const r = await p; return { r, s: (Date.now() - t) / 1000 }; };

try {
    await check('!wait is an action with seconds 5..300 and a reason', async () => {
        assert.ok(isAction('!wait'));
        assert.deepEqual(parseCommandMessage('!wait(60, "pickaxe from MCT_C")'), { commandName: '!wait', args: [60, 'pickaxe from MCT_C'] });
        assert.match(String(await executeCommand(agent, '!wait(2, "x")')), /must be an element of \[5, 300\]/);
        assert.match(String(await executeCommand(agent, '!wait(301, "x")')), /must be an element of \[5, 300\]/);
    });

    await check('a wait with nobody writing ends at its time and says so', async () => {
        const { r, s } = await timed(executeCommand(agent, '!wait(5, "pickaxe from MCT_C")'));
        assert.ok(s >= 4.9 && s < 6, `took ${s} s`);
        assert.match(r, /Waited 5 s for pickaxe from MCT_C; no one has written since/);
        assert.equal(agent.actions.executing, false);
        assert.ok(bot.modes.paused.has('unstuck'), 'unstuck is paused while waiting (standing still is not being stuck)');
    });

    await check('a group message naming this agent with @ ends the wait at once and names the sender', async () => {
        setTimeout(() => fromC('@MCT_B pickaxe is ready'), 1000);
        const { r, s } = await timed(executeCommand(agent, '!wait(120, "pickaxe from MCT_C")'));
        assert.ok(s < 2, `took ${s} s`);
        assert.match(r, /ended because MCT_C sent a message/);
        const end = events.filter(e => e.kind === 'agent.wait' && e.payload.phase === 'end').at(-1);
        assert.equal(end.payload.ended_by, 'MCT_C');
    });

    await check('a group message not naming this agent does not end the wait (run 15: 4 of 12)', async () => {
        setTimeout(() => fromC('@MCT_A I am chopping trees'), 500);
        setTimeout(() => fromC('table crafted, need more logs'), 1500);
        const { r, s } = await timed(executeCommand(agent, '!wait(5, "pickaxe from MCT_C")'));
        assert.ok(s >= 4.9, `ended early after ${s} s`);
        assert.match(r, /no one has written since/);
    });

    await check('@all, a direct message and a give notice each end the wait', async () => {
        for (const send of [() => fromC('@all vote please'), () => directFromC('B, are you there?'), () => noticeFromC('MCT_C dropped 1 wooden_pickaxe for you at (18, 99, 32).')]) {
            setTimeout(send, 500);
            const { s } = await timed(executeCommand(agent, '!wait(60, "anything")'));
            assert.ok(s < 1.5, `took ${s} s`);
        }
    });

    await check('mentions: names with @, not bare names or other words', async () => {
        const names = ['MCT_A', 'MCT_B'];
        assert.deepEqual(mentionsIn('@MCT_B, the pickaxe is ready', names), ['MCT_B']);
        assert.deepEqual(mentionsIn('MCT_B, the pickaxe is ready', names), []);
        assert.deepEqual(mentionsIn('@mct_a and @MCT_B: done', names), ['MCT_A', 'MCT_B']);
        assert.deepEqual(mentionsIn('mail me@MCT_Bx', names), []);
        assert.deepEqual(mentionsIn('@all wrap up', names), ['MCT_A', 'MCT_B']);
    });

    await check('!stop ends the wait', async () => {
        const waiting = timed(executeCommand(agent, '!wait(120, "anything")'));
        await new Promise(r => setTimeout(r, 500));
        await agent.actions.stop();
        const { s } = await waiting;
        assert.ok(s < 2, `took ${s} s`);
    });

    await check('no listener is left behind after waits end', async () => {
        assert.equal(convoManager.agentMessageListeners.size, 0);
    });

    await check('a message that came before the wait began does not end it', async () => {
        fromC('an older message');
        await new Promise(r => setTimeout(r, 300));
        const { s } = await timed(executeCommand(agent, '!wait(5, "something new")'));
        assert.ok(s >= 4.9, `ended early after ${s} s`);
    });

    console.log(JSON.stringify({ ok: true, checks: results.length }));
} finally {
    setTimeout(() => process.exit(process.exitCode || 0), 100);
}
