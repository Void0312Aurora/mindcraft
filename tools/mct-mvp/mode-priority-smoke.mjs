import assert from 'node:assert/strict';
import { initModes } from '../../src/agent/modes.js';

const agent = { bot: {}, task: null, prompter: { getInitModes: () => null } };
initModes(agent);
const modes = agent.bot.modes;
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log('PASS', name); };

check('mode coordination policy defaults to runnable', () => {
    assert.deepEqual(modes.getCoordinationPolicy('torch_placing'), {
        priority: 0, cooldownMs: 0, blocked: false, cooldownUntil: 0, runnable: true,
    });
});
check('blocked policy prevents a mode from running', () => {
    modes.setCoordinationPolicy('torch_placing', { priority: 10, blocked: true });
    assert.equal(modes.getCoordinationPolicy('torch_placing').runnable, false);
});
check('failed mode result enters configured cooldown', () => {
    modes.setCoordinationPolicy('item_collecting', { priority: 5, cooldownMs: 60_000 });
    modes.noteCoordinationResult('item_collecting', { success: false });
    const policy = modes.getCoordinationPolicy('item_collecting');
    assert.equal(policy.runnable, false);
    assert.ok(policy.cooldownUntil > Date.now());
});
check('successful mode result does not extend cooldown', () => {
    const before = modes.getCoordinationPolicy('item_collecting').cooldownUntil;
    modes.noteCoordinationResult('item_collecting', { success: true });
    assert.equal(modes.getCoordinationPolicy('item_collecting').cooldownUntil, before);
});
console.log(JSON.stringify({ ok: true, checks }));
