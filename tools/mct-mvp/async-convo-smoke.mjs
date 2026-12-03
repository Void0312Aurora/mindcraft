// RFC #1 Phase 1 check without Minecraft or a model: a real MindServer and three
// scripted agents, each in its own process with the real ConversationManager
// and Agent.handleMessage. Checks 7-10 reproduce what async run 01 showed.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const { createMindServer, registerAgent } = await import('../../src/mindcraft/mindserver.js');
const PORT = 18131;
const server = createMindServer(false, PORT);
await new Promise(r => server.once('listening', r));
const names = ['MCT_A', 'MCT_B', 'MCT_C'];
for (const name of names) registerAgent({ profile: { name } }, 0);

const handled = [];
const models = [];
const events = [];
const chats = [];
const kids = {};
const states = {};
const sleep = ms => new Promise(r => setTimeout(r, ms));
for (const name of names) {
    const kid = fork(fileURLToPath(new URL('./async-convo-agent.mjs', import.meta.url)), [name, String(PORT)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    kids[name] = kid;
    kid.on('message', m => {
        if (m.type === 'handled') handled.push({ ...m, at: Date.now() });
        if (m.type === 'model') models.push({ ...m, at: Date.now() });
        if (m.type === 'event') events.push({ ...m.event, agent: m.name, at: Date.now() });
        if (m.type === 'openChat') chats.push(m);
        if (m.type === 'state') states[m.name] = m;
    });
    // a child that dies before it is ready (e.g. its MindServer connection timed
    // out) must fail the run at once, not leave it waiting until the timeout
    await new Promise((resolve, reject) => {
        kid.on('message', m => m.type === 'ready' && resolve());
        kid.once('exit', code => reject(new Error(`${name} exited with code ${code} before it was ready`)));
    });
}
await sleep(800); // agents-status reaches every agent
const send = (name, cmd) => kids[name].send(cmd);
const got = (name, re) => handled.filter(h => h.name === name && re.test(h.message));
const sentBy = (name, since) => events.filter(e => e.agent === name && e.kind === 'message.sent' && e.at >= since);
const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };
const state = async name => { send(name, { type: 'state' }); await sleep(200); return states[name]; };

try {
    await check('a third agent is not refused while two are talking', async () => {
        send('MCT_A', { type: 'direct', to: 'MCT_B', text: 'hello B, ping' });
        await sleep(400);
        send('MCT_C', { type: 'direct', to: 'MCT_A', text: 'hello A from C, ping' });
        await sleep(1500);
        assert.equal(got('MCT_A', /from C/).length, 1, 'A handled C\'s message');
        assert.equal(got('MCT_C', /pong from MCT_A/).length, 1, 'C got A\'s reply');
        assert.equal(handled.filter(h => /talking to someone else/.test(h.message)).length, 0);
        assert.deepEqual((await state('MCT_A')).partners.sort(), ['MCT_B', 'MCT_C'], 'A has two open conversations');
    });

    await check('a group message reaches both others; a tab reply stays silent', async () => {
        const before = handled.length;
        send('MCT_A', { type: 'group', text: 'team: stay quiet please' });
        await sleep(1200);
        const fresh = handled.slice(before);
        assert.equal(fresh.filter(h => h.name === 'MCT_B' && h.source === '#group').length, 1);
        assert.equal(fresh.filter(h => h.name === 'MCT_C' && h.source === '#group').length, 1);
        assert.equal(fresh.filter(h => h.name === 'MCT_A').length, 0, 'nobody replied, so A handled nothing');
    });

    await check('group replies go back to the group', async () => {
        const before = handled.length;
        send('MCT_A', { type: 'group', text: 'team: ping' });
        await sleep(1500);
        const fresh = handled.slice(before);
        assert.ok(fresh.some(h => h.name === 'MCT_A' && /pong from MCT_B/.test(h.message)), 'A hears B');
        assert.ok(fresh.some(h => h.name === 'MCT_A' && /pong from MCT_C/.test(h.message)), 'A hears C');
        assert.ok(fresh.some(h => h.name === 'MCT_B' && /pong from MCT_C/.test(h.message)), 'B hears C\'s group reply');
    });

    // async run 05: 97 of 146 messages were plain text from replies to group
    // messages, forwarded to the whole group; they caused 157 of 369 model calls.
    await check('a plain-text reply to a group message is monologue, not sent', async () => {
        const t = Date.now();
        const before = handled.length;
        send('MCT_A', { type: 'group', text: 'team: muse on the group' });
        await sleep(1200);
        assert.equal(sentBy('MCT_B', t).length + sentBy('MCT_C', t).length, 0, 'neither B nor C sent anything');
        assert.equal(handled.slice(before).filter(h => h.name === 'MCT_A').length, 0, 'A was not woken');
        const mono = events.filter(e => e.kind === 'decision.monologue' && e.at >= t);
        assert.deepEqual(mono.map(e => e.agent).sort(), ['MCT_B', 'MCT_C'], 'both kept it as monologue');
        assert.equal(mono[0].payload.text, 'Hmm, nice weather for chopping.');
    });

    await check('a burst from one sender is merged into one turn', async () => {
        const before = handled.length;
        send('MCT_B', { type: 'send', to: 'MCT_C', text: 'part one' });
        send('MCT_B', { type: 'send', to: 'MCT_C', text: 'part two' });
        send('MCT_B', { type: 'send', to: 'MCT_C', text: 'part three' });
        await sleep(1200);
        const turns = handled.slice(before).filter(h => h.name === 'MCT_C' && /part/.test(h.message));
        assert.equal(turns.length, 1, 'C handled the burst once');
        assert.match(turns[0].message, /part one[\s\S]*part two[\s\S]*part three/);
        assert.equal(turns[0].trigger_ids.length, 3, 'the turn knows all three message ids');
    });

    // Busy is the scripted agent's `executing` flag with no action label, as a
    // stand-in for a body action: messages are answered at once in a talk-only
    // turn (they used to wait until the action ended).
    await check('a message during an action is answered right away', async () => {
        send('MCT_C', { type: 'busy', value: true });
        const before = handled.length;
        send('MCT_A', { type: 'send', to: 'MCT_C', text: 'while you work: ping' });
        await sleep(1200);
        assert.equal(handled.slice(before).filter(h => h.name === 'MCT_C' && /while you work/.test(h.message)).length, 1, 'handled during the action');
        assert.ok(got('MCT_A', /pong from MCT_C/).some(h => handled.indexOf(h) >= before), 'A got the reply');
        send('MCT_C', { type: 'busy', value: false });
        await sleep(800);
    });

    await check('input queued from an ended conversation is dropped and recorded', async () => {
        send('MCT_B', { type: 'hold', value: true });
        const before = handled.length;
        const t = Date.now();
        send('MCT_A', { type: 'send', to: 'MCT_B', text: 'late news for B' });
        await sleep(500);
        send('MCT_B', { type: 'end', with: 'MCT_A' });
        await sleep(200);
        send('MCT_A', { type: 'send', to: 'MCT_B', text: 'even later news for B' });
        await sleep(300);
        send('MCT_B', { type: 'hold', value: false });
        await sleep(2000);
        assert.equal(handled.slice(before).filter(h => h.name === 'MCT_B' && /late news/.test(h.message)).length, 0);
        const drops = events.filter(e => e.agent === 'MCT_B' && e.kind === 'message.dropped' && e.at >= t);
        assert.equal(drops.length, 2, 'both the queued and the post-end message are recorded as dropped');
    });

    // async run 01: MCT_A's self-prompt chain held the turn; 43 group messages
    // waited 121 s and only one of six model calls in between could see them.
    await check('a self-prompt chain yields to waiting input between steps', async () => {
        send('MCT_C', { type: 'selfprompt', value: true });
        await sleep(900); // a few steps in
        const t = Date.now();
        send('MCT_A', { type: 'send', to: 'MCT_C', text: 'during your work: ping' });
        await sleep(1500);
        const answer = models.find(m => m.name === 'MCT_C' && /during your work/.test(m.input) && m.at >= t);
        assert.ok(answer, 'C\'s model saw the message while its goal was running');
        assert.ok(answer.at - t < 1000, `seen ${answer.at - t} ms after sending (one step is ~310 ms)`);
        assert.ok(got('MCT_A', /pong from MCT_C/).length >= 2, 'A got the reply');
        const steps = (await state('MCT_C')).steps;
        await sleep(800);
        assert.ok((await state('MCT_C')).steps > steps, 'the goal kept going afterwards');
        send('MCT_C', { type: 'selfprompt', value: false });
        await sleep(600);
    });

    // async run 01: 186 of 252 messages were bare commands such as "!inventory",
    // echoed to the group because last_sender was '#group'.
    await check('self-prompt commands are not echoed to other agents', async () => {
        send('MCT_B', { type: 'group', text: 'team: stay quiet please' }); // C's last_sender becomes '#group'
        await sleep(800);
        const t = Date.now();
        send('MCT_C', { type: 'selfprompt', value: true });
        await sleep(1500);
        send('MCT_C', { type: 'selfprompt', value: false });
        await sleep(600);
        const echoes = sentBy('MCT_C', t).filter(e => /^!\w+/.test((e.payload.text || '').trim()));
        assert.equal(echoes.length, 0, `C sent ${echoes.length} bare commands: ${echoes.map(e => e.payload.text).join(', ')}`);
        assert.equal(handled.filter(h => h.at >= t && h.name !== 'MCT_C' && /!stats/.test(h.message)).length, 0, 'nobody was woken by an echo');
    });

    await check('a command reply sends its words once, and !groupMessage sends its text once', async () => {
        const t = Date.now();
        send('MCT_A', { type: 'send', to: 'MCT_C', text: 'please announce' });
        await sleep(1500);
        const out = sentBy('MCT_C', t).map(e => e.payload.text);
        assert.deepEqual(out.sort(), ['Heads up team.', 'announced by MCT_C'].sort(), `C sent: ${JSON.stringify(out)}`);
    });

    // async run 01: one '(GROUP FROM MCT_C)' label covered 23 lines from C and
    // 20 from B; every group delivery also shared one event id across recipients.
    await check('a merged group turn names every sender; deliveries have unique ids', async () => {
        send('MCT_C', { type: 'hold', value: true });
        await sleep(100);
        const t = Date.now();
        send('MCT_A', { type: 'group', text: 'wood is ready' });
        await sleep(50);
        send('MCT_B', { type: 'group', text: 'stone is ready' });
        await sleep(50);
        send('MCT_A', { type: 'group', text: 'coming over' });
        await sleep(500);
        send('MCT_C', { type: 'hold', value: false });
        await sleep(1500);
        const turn = handled.find(h => h.name === 'MCT_C' && h.at >= t && /wood is ready/.test(h.message));
        assert.ok(turn, 'C handled the group burst');
        assert.match(turn.message, /^\(GROUP FROM MCT_A\) wood is ready\n\(GROUP FROM MCT_B\) stone is ready\n\(GROUP FROM MCT_A\) coming over\n\(Group message\. Plain text replies are not sent/);
        const processed = events.find(e => e.agent === 'MCT_C' && e.kind === 'message.processed' && e.at >= t);
        assert.deepEqual(processed.payload.senders, ['MCT_A', 'MCT_B']);
        const ids = events.map(e => e.id).filter(Boolean);
        assert.equal(ids.length, new Set(ids).size, 'every recorded event id is unique');
        const known = new Set(ids);
        const decision = events.find(e => e.agent === 'MCT_C' && e.kind === 'decision.requested' && e.at >= t);
        assert.ok(decision.parent_ids.length === 3 && decision.parent_ids.every(p => known.has(p)), 'the decision points at C\'s own three deliveries');
    });

    // Code review 2026-10-29: a turn running a talk-over action (stay,
    // followPlayer) held the turn lock, so no agent and no player's !stop got in.
    await check('during a talk-over action the agent still answers, and a player\'s !stop gets through', async () => {
        send('MCT_A', { type: 'send', to: 'MCT_C', text: 'please hold position' });
        await sleep(1200);
        assert.equal((await state('MCT_C')).action, 'action:stay', 'C is staying');
        const t = Date.now();
        // a new conversation: B's earlier one with C was ended in check 6
        send('MCT_B', { type: 'direct', to: 'MCT_C', text: 'while you stay: ping' });
        await sleep(1200);
        assert.ok(got('MCT_B', /pong from MCT_C/).some(h => h.at >= t), 'C answered B while staying');
        send('MCT_C', { type: 'player', from: 'Steve', text: '!stop' });
        await sleep(800);
        const s = await state('MCT_C');
        assert.equal(s.action, '', 'the player\'s !stop ended the stay');
        assert.equal(s.dequeued, 0, 'no reply left waiting on the lock');
        assert.equal(s.processing, false, 'the inbox is not stuck');
    });

    await check('an !endConversation naming someone else is not sent to the current partner', async () => {
        send('MCT_B', { type: 'direct', to: 'MCT_C', text: 'hi C' });
        await sleep(600);
        const t = Date.now();
        send('MCT_A', { type: 'send', to: 'MCT_C', text: 'close the other one' });
        await sleep(1200);
        const toA = sentBy('MCT_C', t).filter(e => e.payload.recipient === 'MCT_A').map(e => e.payload.text);
        assert.deepEqual(toA, ['Done with B.'], `C sent A: ${JSON.stringify(toA)}`);
        assert.ok((await state('MCT_A')).partners.includes('MCT_C'), 'A\'s conversation with C is still open');
    });

    // Code review: last_sender was set at dequeue. A message arriving while a
    // self-prompt step waits on the model (agent idle, so it is dequeued at
    // once) made that step's reply go to the message's sender.
    await check('last_sender changes only when the reply\'s turn starts', async () => {
        send('MCT_C', { type: 'end', with: 'MCT_A' });
        send('MCT_C', { type: 'end', with: 'MCT_B' });
        await sleep(200);
        send('MCT_C', { type: 'slowModel', value: true });
        send('MCT_C', { type: 'selfprompt', value: true });
        await sleep(300); // C's first self-prompt step is now waiting on its model
        send('MCT_A', { type: 'direct', to: 'MCT_C', text: 'stay quiet please' });
        await sleep(500); // delivered and dequeued; C's model call is still running
        const s = await state('MCT_C');
        assert.notEqual(s.last_sender, 'MCT_A', `last_sender was ${s.last_sender} before A's turn started`);
        send('MCT_C', { type: 'selfprompt', value: false });
        send('MCT_C', { type: 'slowModel', value: false });
        await sleep(3500);
    });

    // Code review: with the drain waiting for a whole turn, a second partner's
    // message queued behind the self-prompt loop's next step. Since replies
    // during an action run beside it (talk-only turns), the goal may take a step
    // between the two replies; what must hold is that neither waits for more
    // than about one step.
    await check('two partners writing during a goal are both answered within a step', async () => {
        send('MCT_C', { type: 'selfprompt', value: true });
        await sleep(700);
        const t = Date.now();
        send('MCT_A', { type: 'direct', to: 'MCT_C', text: 'first partner: ping' });
        await sleep(30);
        send('MCT_B', { type: 'direct', to: 'MCT_C', text: 'second partner: ping' });
        await sleep(2000);
        send('MCT_C', { type: 'selfprompt', value: false });
        await sleep(600);
        const seen = models.filter(m => m.name === 'MCT_C' && m.at >= t);
        const atA = seen.find(m => /first partner/.test(m.input))?.at;
        const atB = seen.find(m => /second partner/.test(m.input))?.at;
        const seq = seen.map(m => /first partner/.test(m.input) ? 'A' : /second partner/.test(m.input) ? 'B' : 'step').join(' ');
        assert.ok(atA && atB, `C answered both: ${seq}`);
        // one scripted step (the !stats stand-in) is 250 ms plus a 60 ms model call
        assert.ok(atA - t < 700 && atB - t < 700, `answered A after ${atA - t} ms and B after ${atB - t} ms: ${seq}`);
    });

    // async run 02: a group reply chain that began before MCT_C's goal ran 9
    // steps (32 s) while two more inputs waited; only self-prompt chains yielded.
    await check('a reply chain also yields to waiting input between steps', async () => {
        const t = Date.now();
        send('MCT_A', { type: 'group', text: 'start a long job' }); // C replies with !stats, then "Step done" -> !stats ...
        await sleep(700); // C's reply chain is a few steps in
        send('MCT_B', { type: 'direct', to: 'MCT_C', text: 'during your reply chain: ping' });
        await sleep(1500);
        const answer = models.find(m => m.name === 'MCT_C' && /during your reply chain/.test(m.input) && m.at >= t);
        assert.ok(answer, 'C\'s model saw B\'s message');
        const stepsBefore = models.filter(m => m.name === 'MCT_C' && m.at >= t && m.at < answer.at && /^Step done/.test(m.input)).length;
        assert.ok(stepsBefore <= 2, `C ran ${stepsBefore} more steps of the reply chain before answering`);
        await sleep(500);
    });

    // async run 03: MCT_A spent 74% of the run in actions, and 42 messages
    // waited a median 24 s for the action to end. Now it answers while working.
    await check('during a long action the agent answers in words and the action keeps running', async () => {
        const ended = [];
        const onEnd = m => { if (m.type === 'workEnded' && m.name === 'MCT_A') ended.push(m.how); };
        kids.MCT_A.on('message', onEnd);
        send('MCT_C', { type: 'direct', to: 'MCT_A', text: 'go chop wood' });
        await sleep(1000);
        assert.equal((await state('MCT_A')).action, 'action:moveAway', 'A is chopping');
        const t = Date.now();
        send('MCT_C', { type: 'send', to: 'MCT_A', text: 'how is the wood coming?' });
        await sleep(800);
        const reply = sentBy('MCT_A', t).map(e => e.payload.text);
        assert.deepEqual(reply, ['Still chopping, about halfway.'], `A sent: ${JSON.stringify(reply)}`);
        const answeredAt = events.find(e => e.agent === 'MCT_A' && e.kind === 'message.sent' && e.at >= t)?.at;
        assert.ok(answeredAt - t < 500, `answered ${answeredAt - t} ms after the question`);
        assert.equal((await state('MCT_A')).action, 'action:moveAway', 'the chopping was not interrupted');
        assert.deepEqual(ended, [], 'the action did not end');
        kids.MCT_A.off('message', onEnd);
    });

    await check('a talk-only turn may query state; a body action it picks is held, not run', async () => {
        const t = Date.now();
        send('MCT_C', { type: 'send', to: 'MCT_A', text: 'check your bag' });
        await sleep(800);
        assert.ok(sentBy('MCT_A', t).some(e => e.payload.text === 'I have 3 oak_log so far.'), 'the query ran and A answered from it');
        const t2 = Date.now();
        send('MCT_B', { type: 'direct', to: 'MCT_A', text: 'come here now' });
        await sleep(1000);
        const out = sentBy('MCT_A', t2).map(e => e.payload.text);
        assert.deepEqual(out, ['Coming.', 'I will come once I finish chopping.'], `A sent: ${JSON.stringify(out)}`);
        assert.equal(events.filter(e => e.agent === 'MCT_A' && e.kind === 'decision.command_held' && e.at >= t2).length, 1, 'the held command is recorded');
        assert.equal((await state('MCT_A')).action, 'action:moveAway', '!goToPlayer did not replace the chopping');
        send('MCT_A', { type: 'finishWork' });
        await sleep(800);
        assert.equal((await state('MCT_A')).action, '', 'the chopping finished normally');
    });

    await check('a body command survives the action-ending race in a talk-only turn', async () => {
        send('MCT_C', { type: 'direct', to: 'MCT_A', text: 'go chop wood' });
        await sleep(800);
        assert.equal((await state('MCT_A')).action, 'action:moveAway', 'A is chopping before the race');
        const t = Date.now();
        send('MCT_C', { type: 'direct', to: 'MCT_A', text: 'finish before command' });
        await sleep(1000);
        assert.equal((await state('MCT_A')).action, 'action:moveAway', 'the next body action was started after the first ended');
        assert.equal(events.filter(e => e.agent === 'MCT_A' && e.kind === 'decision.command_held' && e.at >= t).length, 0, 'an idle action was not incorrectly held');
        send('MCT_A', { type: 'finishWork' });
        await sleep(800);
        assert.equal((await state('MCT_A')).action, '', 'the replacement action finished');
    });

    // async run 04: a reply that queued on the lock while the holder was still
    // waiting on its model then waited out the action the holder started.
    await check('a reply queued before the action starts still answers during it', async () => {
        send('MCT_A', { type: 'slowModel', value: true });
        send('MCT_C', { type: 'direct', to: 'MCT_A', text: 'slowly start chopping' });
        await sleep(400); // A's model call (1.5 s) is running; no action yet
        const t = Date.now();
        send('MCT_B', { type: 'direct', to: 'MCT_A', text: 'how is the wood coming?' });
        await sleep(300);
        send('MCT_A', { type: 'slowModel', value: false });
        await sleep(2500); // A's model answers, it starts chopping, then B's question
        assert.equal((await state('MCT_A')).action, 'action:moveAway', 'A is chopping');
        const reply = sentBy('MCT_A', t).filter(e => e.payload.recipient === 'MCT_B').map(e => e.payload.text);
        assert.deepEqual(reply, ['Still chopping, about halfway.'], `A sent B: ${JSON.stringify(reply)}`);
        send('MCT_A', { type: 'finishWork' });
        await sleep(800);
    });

    // async run 06: B asked about the pickaxe three times in 17 s, reasoning "C
    // hasn't responded"; C's answers had arrived but were still unread, and
    // nothing in the prompt said how long ago anything happened. !timeline
    // gives the clock, ages and unread messages; whether to speak stays with
    // the model, and a message it decides to send goes out.
    await check('!timeline shows the time, ages and unread messages; speaking is not blocked', async () => {
        const t = Date.now();
        send('MCT_A', { type: 'send', to: 'MCT_B', text: 'ask the team then look' });
        await sleep(800);
        send('MCT_A', { type: 'send', to: 'MCT_B', text: 'ask the team then look' });
        await sleep(1000);
        const out = sentBy('MCT_B', t).filter(e => e.payload.channel === 'group').map(e => e.payload.text);
        assert.deepEqual(out, ['is the pickaxe ready?', 'is the pickaxe ready?'], `B sent both: ${JSON.stringify(out)}`);
        send('MCT_C', { type: 'hold', value: true });   // keep a message from C unread at B
        send('MCT_B', { type: 'hold', value: true });
        send('MCT_C', { type: 'group', text: 'pickaxe coming' });
        await sleep(400);
        send('MCT_B', { type: 'timeline' });
        const tl = await new Promise(r => kids.MCT_B.once('message', function on(m) { m.type === 'timeline' ? r(m.text) : kids.MCT_B.once('message', on); }));
        send('MCT_B', { type: 'hold', value: false });
        send('MCT_C', { type: 'hold', value: false });
        assert.match(tl, /- \d+s ago: you -> #group: "is the pickaxe ready\?"/, 'B\'s own question with its age');
        assert.match(tl, /- unread: MCT_C -> #group: "pickaxe coming"/, 'C\'s answer, not read yet');
        assert.ok(tl.split('\n').filter(l => l.startsWith('- ')).length <= 13, 'the timeline is short');
        send('MCT_A', { type: 'send', to: 'MCT_B', text: 'look before you speak' });
        await sleep(1200);
        assert.ok(models.some(m => m.name === 'MCT_B' && m.at >= t && /^\s*TIMELINE \(now \d\d:\d\d:\d\d UTC\)\n/.test(m.input)), 'the model can call !timeline');
    });

    console.log(JSON.stringify({ ok: true, checks: results.length }));
} finally {
    for (const k of Object.values(kids)) k.kill();
    server.close();
    setTimeout(() => process.exit(process.exitCode || 0), 200);
}
