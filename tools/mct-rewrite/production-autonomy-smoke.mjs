import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { createProductionConfig } from '../../src/mct/runtime/production-config.js';

// Real production HTTP/model wire, with local scripted responses and world facts.
const directory = await mkdtemp(join(tmpdir(), 'mct-unified-entry-'));
let position = { x: 0, y: 64, z: 0 }, sequence = 0, bodyActions = 0;
const requests = [], goalId = 'goal:position', actor = 'fixture-agent', planId = 'plan:model-route', taskId = 'task:model-route';
const taskRef = { planId, taskId }, target = { x: 7, y: 64, z: 3 };
const choices = [
    { kind: 'coordination', input: { type: 'plan.create', ref: { planId }, payload: { id: planId, objective: 'model explicit route subtask', members: [actor], tasks: [{ id: taskId, objective: 'arrive', assignee: actor, acceptance: [{ id: 'arrive', type: 'position', subject: actor, target, radius: 1, dimension: 'overworld' }] }] } } },
    { kind: 'coordination', input: { type: 'plan.commit', ref: { planId }, payload: {}, expectedRevision: 1 } },
    { kind: 'coordination', input: { type: 'task.commit', ref: taskRef, payload: {} } },
    { kind: 'coordination', input: { type: 'task.claim', ref: taskRef, payload: { ttlMs: 30000 } } },
    { kind: 'navigate', taskRef, input: { target, range: 1, timeoutMs: 1000, previewTimeoutMs: 1000 } },
    { kind: 'verify_goal', input: {} },
];
const provider = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body), context = JSON.parse(payload.messages[1].content);
    requests.push(context);
    assert.ok(Number.isInteger(payload.max_tokens) && payload.max_tokens <= 2048);
    const choice = choices[requests.length - 1] ?? { kind: 'stop', input: { reason: 'unexpected extra model request' } };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ intentId: context.intentId, choice }) } }], usage: { total_tokens: 12 } }));
});
await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
const bot = new EventEmitter(); bot.entity = { position }; bot.quit = () => {};
let entry;
try {
    assert.throws(() => createProductionConfig({ autonomy: { maxDecisions: 0 } }), /maxDecisions/);
    assert.throws(() => createProductionConfig({ autonomy: { goal: { target: { x: null, z: 0 } } } }), /typed GoalContract/);
    entry = await startProductionEntry({ evidenceDirectory: directory, config: { agentId: actor, runId: 'run:unified-entry', model: { providerUrl: `http://127.0.0.1:${provider.address().port}`, apiKeyEnv: null, modelName: 'fixture' }, autonomy: { goal: { id: goalId, objective: 'Reach fixture destination', participants: [actor], acceptance: [{ id: 'destination', type: 'position', subject: actor, target, radius: 1, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 }, maxDecisions: 8, maxDurationMs: 5000, modelTimeoutMs: 1000, maxTotalTokens: 500000 }, runtime: { autoObserveWorld: false } }, launcherOverrides: { bot, capabilityFacadeFactory: null, worldAdapterFactory: () => ({ snapshot() { return [{ id: `fixture:observation:${++sequence}`, kind: 'self_state', source: 'minecraft', value: { position: { ...position }, dimension: 'minecraft:overworld', inventory: [], health: 20, food: 20 }, observedAt: Date.now(), worldTick: sequence, confidence: 1, complete: true }]; }, previewNavigation({ target }) { return { status: 'reachable', pathfinderStatus: 'success', path: [position, target], endpointDistance: 0 }; }, close() {} }), driverFactory: () => ({ navigate: async input => { bodyActions++; position = { ...input.target }; return { arrived: true }; } }) } });
    const result = await entry.goalCompletion;
    assert.equal(result.status, 'succeeded', JSON.stringify({ result, history: entry.host.controllers.get(actor).history }));
    assert.equal(entry.launcher.bootstrap.authority, entry.authority); assert.equal(entry.socketHost.transport.authority, entry.authority);
    assert.equal(entry.authority.bodySlots.size, 0); assert.equal(requests.length, 6); assert.equal(bodyActions, 1);
    assert.deepEqual(requests[0].route.waypoints, []); assert.equal(requests[0].coordination.plans.length, 0);
    assert.ok(requests.at(-1).history.some(item => item.choice.kind === 'navigate'));
    assert.equal(result.budget.totalTokens, 72); assert.equal(entry.authority.getGoal(goalId).verificationCount, 2);
    const events = (await readFile(entry.autonomyRecordPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(event => event.type === 'autonomy.goal.context'));
    assert.ok(events.some(event => event.type === 'autonomy.goal.verification' && event.payload.result.verified));
    assert.equal(events.at(-1).type, 'autonomy.goal.group.finished');
    const snapshot = entry.socketHost.transport.snapshot({}); assert.ok(JSON.stringify(snapshot).includes('autonomy.goal.'));
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, requests: requests.length, bodyActions, goal: result.status, recordedEvents: events.length, typedGoal: true }));
} finally { await entry?.host.stop(); provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); }
