// The long, cache-friendly context, without Minecraft or a model: the real
// History, Prompter.cacheFriendlyConvo and SelfPrompter message, over a stub
// agent. Checks that the history is kept whole up to the token budget, folded
// in one go at the budget with a command kept with its result, that the system
// prompt does not change between calls while the state message does, and that
// the default settings behave as before.
//   node tools/mct-mvp/context-smoke.mjs
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const settings = (await imp('src/agent/settings.js')).default;
const base = { minecraft_version: '1.20.1', language: 'en', max_messages: 15, num_examples: 0, base_profile: 'survival', blocked_actions: [] };
Object.assign(settings, base);
const { History } = await imp('src/agent/history.js');
const { Prompter } = await imp('src/models/prompter.js');
const { SelfPrompter } = await imp('src/agent/self_prompter.js');

const NAME = 'CTX_Smoke';
rmSync(`bots/${NAME}`, { recursive: true, force: true });
mkdirSync(`bots/${NAME}`, { recursive: true });

const results = [];
const check = async (label, fn) => { await fn(); results.push(label); console.log('PASS', label); };

// a stub agent: memory calls are counted, the summary is a fixed string
function stubAgent(summaries) {
    const agent = { name: NAME, self_prompter: { state: 0, isStopped: () => true, prompt: '' }, task: { taskStartTime: 0 }, last_sender: null };
    agent.prompter = { promptMemSaving: async turns => { summaries.push(turns); return `summary of ${turns.length} turns`; } };
    return agent;
}
const say = (h, who, n, size = 400) => h.add(who, `${who} line ${n} ` + 'x'.repeat(size));

await check('default settings: the 15-message window and 5-turn chunks as before', async () => {
    Object.assign(settings, base, { context_budget_tokens: 0, cache_friendly_prompt: false });
    const summaries = [];
    const h = new History(stubAgent(summaries));
    for (let i = 0; i < 15; i++) await say(h, i % 2 ? NAME : 'MCT_B', i, 10);
    assert.equal(summaries.length, 1);
    // 5 turns, plus the assistant turn after them so the rest starts at a user turn
    assert.equal(summaries[0].length, 6);
    assert.equal(h.turns.length, 9);
    assert.equal(h.turns[0].role, 'user');
});

await check('with a budget, nothing is folded below it: 200 turns all stay', async () => {
    Object.assign(settings, base, { context_budget_tokens: 272000, cache_friendly_prompt: true });
    const summaries = [];
    const h = new History(stubAgent(summaries));
    for (let i = 0; i < 200; i++) await say(h, i % 2 ? NAME : 'MCT_B', i);
    assert.equal(summaries.length, 0);
    assert.equal(h.turns.length, 200);
    assert.ok(h.tokenEstimate() < 272000);
});

await check('request formatting can change its snapshot without rewriting stored history', async () => {
    const { strictFormat } = await imp('src/utils/text.js');
    const h = new History(stubAgent([]));
    h.turns = [{ role: 'system', content: ' state ' }, { role: 'user', content: ' hello ' }];
    const snapshot = h.getHistory();
    strictFormat(snapshot);
    snapshot.push({ role: 'assistant', content: 'new' });
    assert.deepEqual(h.turns, [{ role: 'system', content: ' state ' }, { role: 'user', content: ' hello ' }]);
});

await check('at the budget, the older half is folded in one summary call', async () => {
    Object.assign(settings, base, { context_budget_tokens: 2000, context_compact_fraction: 0.5, cache_friendly_prompt: true });
    const summaries = [];
    const h = new History(stubAgent(summaries));
    let i = 0;
    while (summaries.length === 0) await say(h, i++ % 2 ? NAME : 'MCT_B', i, 200);
    assert.equal(summaries.length, 1);
    const folded = h.tokenEstimate(summaries[0]);
    const kept = h.tokenEstimate();
    assert.ok(folded >= 900 && folded <= 1300, `folded ${folded} tokens`);
    assert.ok(kept < 2000 * 0.7, `kept ${kept} tokens`);
    assert.equal(h.memory, `summary of ${summaries[0].length} turns`);
    // the fold is written to the full-history file
    const saved = JSON.parse(readFileSync(h.full_history_fp, 'utf8'));
    assert.equal(saved.length, summaries[0].length);
});

await check('the cut keeps a command with its result (run 13: a summary said a failed !vote was cast)', async () => {
    Object.assign(settings, base, { context_budget_tokens: 1500, context_compact_fraction: 0.5, cache_friendly_prompt: true });
    const summaries = [];
    const h = new History(stubAgent(summaries));
    // a run of command / result pairs, then teammate messages
    for (let i = 0; i < 40 && summaries.length === 0; i++) {
        await h.add(NAME, `!vote("vote-${i}", "yes", "${'r'.repeat(80)}")`);
        await h.add('system', `vote-${i} is already failed. ${'s'.repeat(80)}`);
        await h.add('MCT_B', `(GROUP FROM MCT_B) message ${i} ${'m'.repeat(80)}`);
    }
    assert.equal(summaries.length, 1);
    const chunk = summaries[0];
    assert.notEqual(chunk[chunk.length - 1].role, 'assistant', 'chunk must not end on a command');
    assert.notEqual(h.turns[0].role, 'assistant', 'the kept part does not start with a command');
    assert.ok(!/is already failed/.test(h.turns[0].content), 'nor with the result of a folded command');
});

await check('a long stretch of self-prompting without messages still folds about half, not all', async () => {
    Object.assign(settings, base, { context_budget_tokens: 1500, context_compact_fraction: 0.5, cache_friendly_prompt: true });
    const summaries = [];
    const h = new History(stubAgent(summaries));
    for (let i = 0; i < 60 && summaries.length === 0; i++) {
        await h.add('system', `You are self-prompting: continue with your goal. ${i} ${'p'.repeat(60)}`);
        await h.add(NAME, `!collectBlocks("oak_log", ${i})`);
        await h.add('system', `Action output: collected ${i} oak_log. ${'o'.repeat(60)}`);
    }
    assert.equal(summaries.length, 1);
    const kept = h.tokenEstimate();
    assert.ok(kept > 1500 * 0.3, `kept only ${kept} tokens`);
    assert.notEqual(h.turns[0].role, 'assistant');
    assert.notEqual(summaries[0][summaries[0].length - 1].role, 'assistant', 'a command stays with its result');
});

await check('an identical system notice right after itself is not added again', async () => {
    Object.assign(settings, base, { context_budget_tokens: 272000, cache_friendly_prompt: true });
    const h = new History(stubAgent([]));
    await h.add('system', 'You are still doing collectBlocks; it keeps running.');
    await h.add('system', 'You are still doing collectBlocks; it keeps running.');
    await h.add('MCT_B', 'hi');
    await h.add('system', 'You are still doing collectBlocks; it keeps running.');
    assert.equal(h.turns.length, 3);
});

await check('the memory limit is configurable (1500)', async () => {
    Object.assign(settings, base, { context_budget_tokens: 2000, memory_max_chars: 1500, cache_friendly_prompt: true });
    const agent = stubAgent([]);
    agent.prompter.promptMemSaving = async () => 'm'.repeat(2000);
    const h = new History(agent);
    await h.summarizeMemories([]);
    assert.ok(h.memory.startsWith('m'.repeat(1500) + '...(Memory truncated to 1500 chars'));
});

await check('a restart reloads the history and keeps writing the same history file', async () => {
    Object.assign(settings, base, { context_budget_tokens: 2000, cache_friendly_prompt: true });
    const agent = stubAgent([]);
    const h = new History(agent);
    let i = 0;
    while (!h.full_history_fp) await say(h, i++ % 2 ? NAME : 'MCT_B', i, 200);
    h.save();
    const h2 = new History(stubAgent([]));
    h2.load();
    assert.equal(h2.full_history_fp, h.full_history_fp);
    assert.deepEqual(h2.turns, h.turns);
});

// --- the prompt split, with the real Prompter on the survival profile
Object.assign(settings, base, { context_budget_tokens: 272000, cache_friendly_prompt: true, memory_max_chars: 1500 });
let stats = 'Health: 20';
const promptAgent = {
    name: NAME, blocked_actions: [],
    history: { memory: 'met MCT_B at the site' },
    self_prompter: { isStopped: () => false, prompt: 'Build the workshop at 18,99,32.' },
};
const prompter = new Prompter(promptAgent, { name: NAME, model: { api: 'deepseek', model: 'deepseek-flash' } });
// the agent runs initExamples (embeddings) at start; with num_examples 0 the
// examples come out empty, which is all this test needs
prompter.convo_examples = { createExampleMessage: async () => '' };
// what replaceStrings reads through commands; stubbed so no bot is needed
prompter.replaceStrings = (orig => async function (prompt, ...rest) {
    prompt = prompt.replaceAll('$STATS', `STATS\n- ${stats}`).replaceAll('$INVENTORY', 'INVENTORY\n- stick: 1');
    return orig.call(this, prompt, ...rest);
})(prompter.replaceStrings);

await check('cache-friendly prompt: the system message does not change between calls', async () => {
    const history = [{ role: 'user', content: 'MCT_B: hi' }];
    const a = await prompter.cacheFriendlyConvo(history);
    stats = 'Health: 7';
    promptAgent.history.memory = 'something new';
    const b = await prompter.cacheFriendlyConvo([...history, { role: 'assistant', content: '!stats' }]);
    assert.equal(a.prompt, b.prompt);
    for (const s of ['Health', 'Build the workshop', 'something new', 'INVENTORY', 'Summarized memory'])
        assert.ok(!a.prompt.includes(s), `system prompt must not hold "${s}"`);
    assert.ok(a.prompt.includes('COMMAND DOCS'), 'command docs stay in the system prompt');
    assert.ok(!/\$[A-Z_]{3,}/.test(a.prompt), 'no placeholder left');
});

await check('cache-friendly prompt: history is sent unchanged with the state message last', async () => {
    const history = [{ role: 'user', content: 'MCT_B: hi' }, { role: 'assistant', content: '!stats' }];
    const { request } = await prompter.cacheFriendlyConvo(history);
    assert.deepEqual(request.slice(0, 2), history);
    const last = request[request.length - 1];
    assert.equal(last.role, 'system');
    for (const s of ['CURRENT STATE', 'Build the workshop', 'Health: 7', 'INVENTORY', 'something new'])
        assert.ok(last.content.includes(s), `state message must hold "${s}"`);
    assert.equal(history.length, 2, 'the caller\'s history is not modified');
});

await check('self-prompt: the whole goal once, then a short line; again in full when the goal changes', async () => {
    const sp = new SelfPrompter({});
    sp.prompt = 'Build the workshop at 18,99,32.';
    const first = sp.nextPromptMessage();
    const second = sp.nextPromptMessage();
    assert.ok(first.includes('Build the workshop'));
    assert.ok(!second.includes('Build the workshop') && /continue with your goal/.test(second));
    assert.ok(/MUST contain a command/.test(second));
    sp.prompt = 'Stay safe overnight.';
    assert.ok(sp.nextPromptMessage().includes('Stay safe overnight.'));
    Object.assign(settings, { cache_friendly_prompt: false });
    assert.ok(sp.nextPromptMessage().includes('Stay safe overnight.'), 'without the setting the goal is always repeated');
});

rmSync(`bots/${NAME}`, { recursive: true, force: true });
console.log(JSON.stringify({ ok: true, checks: results.length }));
