import { pathToFileURL, fileURLToPath } from 'node:url';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('../../', import.meta.url)); process.chdir(root);
const { Prompter } = await import(pathToFileURL(join(root, 'src/models/prompter.js')).href);
// Minimal stand-in: only what promptConvo touches.
function fake(replies) {
  const p = Object.create(Prompter.prototype);
  let calls = 0;
  Object.assign(p, {
    agent: { name: 'T', task: {} }, profile: { conversing: 'x' }, convo_examples: null, cooldown: 0, last_prompt_time: 0,
    chat_model: { sendRequest: async () => replies[Math.min(calls++, replies.length - 1)] },
    checkCooldown: async () => {}, replaceStrings: async s => s, _saveLog: async () => {},
  });
  return { p, calls: () => calls };
}
let f = fake(['', '!stats']); assert.equal(await f.p.promptConvo([]), '!stats'); assert.equal(f.calls(), 2, 'empty reply retried once');
f = fake(['', '']); assert.equal(await f.p.promptConvo([]), ''); assert.equal(f.calls(), 2, 'only one retry');
f = fake(['\t']); assert.equal(await f.p.promptConvo([]), '\t'); assert.equal(f.calls(), 1, 'deliberate tab kept, no retry');
f = fake(['ok']); assert.equal(await f.p.promptConvo([]), 'ok'); assert.equal(f.calls(), 1);
console.log('retry tests: PASS');

// A talk-only turn (an agent answering while it works) calls the model beside
// the main turn. Neither call may discard the other: a newer call normally makes
// an older one in flight return '' as stale.
function slow(reply, ms) {
  const p = Object.create(Prompter.prototype);
  Object.assign(p, {
    agent: { name: 'T', task: {} }, profile: { conversing: 'x' }, convo_examples: null, cooldown: 0, last_prompt_time: 0,
    chat_model: { sendRequest: async messages => { await new Promise(r => setTimeout(r, messages.ms)); return messages.reply; } },
    checkCooldown: async () => {}, replaceStrings: async s => s, _saveLog: async () => {},
  });
  return p;
}
const p = slow();
const main = p.promptConvo(Object.assign([], { reply: '!collectBlocks("oak_log", 4)', ms: 120 }));
await new Promise(r => setTimeout(r, 20));
const talk = p.promptConvo(Object.assign([], { reply: 'Still chopping.', ms: 30 }), { independent: true });
assert.equal(await talk, 'Still chopping.', 'the talk-only call returns its reply');
assert.equal(await main, '!collectBlocks("oak_log", 4)', 'the main call is not discarded by the talk-only call');
const older = p.promptConvo(Object.assign([], { reply: 'old', ms: 80 }));
await new Promise(r => setTimeout(r, 20));
const newer = p.promptConvo(Object.assign([], { reply: 'new', ms: 10 }));
assert.equal(await newer, 'new'); assert.equal(await older, '', 'two main calls: the older is still discarded');
console.log('talk-turn overlap: PASS');
