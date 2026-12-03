import assert from 'node:assert/strict';
import { Coder } from '../../src/agent/coder.js';
import { Prompter } from '../../src/models/prompter.js';

const makePrompter = sendRequest => {
    const p = Object.create(Prompter.prototype);
    Object.assign(p, {
        awaiting_coding: false,
        profile: { coding: 'coding prompt' },
        coding_examples: null,
        checkCooldown: async () => {},
        replaceStrings: async value => value,
        code_model: { sendRequest },
        _saveLog: async () => {},
    });
    return p;
};

const busy = makePrompter(async () => 'unused');
busy.awaiting_coding = true;
assert.equal(await busy.promptCoding([]), null, 'a duplicate coding request is rejected explicitly');
assert.equal(busy.awaiting_coding, true, 'the original request remains marked in flight');

const failing = makePrompter(async () => { throw new Error('provider failed'); });
await assert.rejects(() => failing.promptCoding([]), /provider failed/);
assert.equal(failing.awaiting_coding, false, 'provider failures release the coding lock');

const successful = makePrompter(async () => '```return true```');
assert.equal(await successful.promptCoding([]), '```return true```');
assert.equal(successful.awaiting_coding, false, 'successful requests release the coding lock');

const attempts = [];
const coder = Object.create(Coder.prototype);
coder.agent = {
    bot: { interrupt_code: false, modes: { pause: () => {} } },
    history: { getHistory: () => [] },
    prompter: { promptCoding: async () => null },
    telemetry: { codeAttempt: (...args) => attempts.push(args) },
};
const result = await coder.generateCode(coder.agent.history);
assert.match(result, /another coding request is already in flight/);
assert.deepEqual(attempts[0].slice(0, 3), [1, null, 'busy'], 'busy coding is one recorded attempt, not a lint loop');

console.log('coding lifecycle tests: PASS');
