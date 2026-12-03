import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { worldFixture } from './coordination-fixture.mjs';
const results = [];
for (const expected of ['succeeded', 'stopped']) {
    const runId = `run:final-observer:${expected}`, ids = ['A', 'B'];
    const entry = await createProductionEntry({ config: { runId, agents: ids.map(agentId => ({ agentId })), runtime: { autoObserveWorld: false } },
        launcherOverrides: { capabilityFacadeFactory: null, driverFactory: () => ({ wait: async () => ({}) }),
            modelProvider: { async generate(request) { return { output: JSON.stringify({ intentId: request.context.intentId, choice: expected === 'succeeded' ? { kind: 'verify_goal', input: {} } : { kind: 'stop', input: { reason: 'explicit model stop' } } }), usage: { totalTokens: 1 } }; } } },
        agentOverrides: Object.fromEntries(ids.map(agentId => { const bot = new EventEmitter(); bot.entity = { position: { x: 0, y: 64, z: 0 } }; bot.quit = () => {}; return [agentId, { bot, worldAdapterFactory: () => worldFixture({ runId, agentId }) }]; })) });
    try {
        await entry.host.start(); const recorded = [];
        const result = await entry.host.startGoal({ id: 'goal:final-observer', objective: 'Both currently healthy', participants: ids,
            acceptance: [{ type: 'health', subject: 'each', min: 1, dimension: 'overworld' }] }, { maxTotalTokens: 1000000, maxDecisions: 4, onEvent: event => recorded.push(event) });
        assert.equal(result.status, expected);
        const events = entry.socketHost.transport.snapshot().events.filter(event => event.type === 'autonomy.goal.group.finished');
        assert.equal(events.length, 1); assert.equal(recorded.filter(event => event.type === 'autonomy.goal.group.finished').length, 1);
        assert.equal(events[0].payload.status, expected); assert.deepEqual(events[0].payload.participants, ids);
        assert.equal(events[0].payload.goalId, 'goal:final-observer');
        assert.equal(events[0].payload.verification?.verified === true, expected === 'succeeded');
        results.push({ name: `real Host publishes one post-drain ${expected} event with participants and actual final proof`, ok: true });
    } finally { await entry.host.stop(); }
}
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, results }));
