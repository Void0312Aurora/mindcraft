import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { worldFixture } from './coordination-fixture.mjs';

// Actual Host/controllers/default ModelGateway; only the provider/world/body SDK
// boundaries are offline fixtures. No verdict, decision context or budget stub.
const results = [];
const check = async (name, operation) => { try { await operation(); results.push({ name, ok: true }); } catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); } };
const bounded = async (promise, label, ms = 5000) => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms); })]); } finally { clearTimeout(timer); } };
const runId = 'run:participant-session-context';
const privateBNote = 'B-private-reasoning-checkpoint-not-for-A';
const privateANote = 'A-private-owned-checkpoint';
const stopReason = 'Model A elects to stop after observing B MODEL_OUTPUT_LIMIT';
const calls = [], bodies = [], quits = {}, actorCalls = { A: 0, B: 0 };
let entry, result, setupError = null;
const response = (context, choice, tokens) => ({ output: JSON.stringify({ intentId: context.intentId, choice }), usage: { totalTokens: tokens } });

try {
    const agentOverrides = {};
    for (const actor of ['B', 'A']) {
        const bot = new EventEmitter(); bot.entity = { position: { x: 0, y: 64, z: 0 } }; bot.player = { username: actor }; bot.quit = () => { quits[actor] = (quits[actor] ?? 0) + 1; };
        agentOverrides[actor] = { bot, capabilityFacadeFactory: null, worldAdapterFactory: () => worldFixture({ runId, agentId: actor }), driverFactory: () => ({ wait: async () => { bodies.push(actor); return { waited: true }; } }), modelProvider: { async generate(request) {
            const context = request.context, index = ++actorCalls[actor];
            const tokens = actor === 'A' ? 7 : index === 1 ? 11 : 13;
            const call = { actor, index, request: structuredClone(request), tokens, liveBStatus: entry.host.controllers.get('B').status, liveBReason: entry.host.controllers.get('B').result?.reason ?? null };
            calls.push(call);
            if (actor === 'B') {
                if (index === 1) { call.choice = { kind: 'observe', input: { scope: 'self' }, note: privateBNote }; return response(context, call.choice, tokens); }
                throw Object.assign(new Error('fixture provider truncated its output'), { code: 'MODEL_OUTPUT_LIMIT', usage: { totalTokens: tokens } });
            }
            if (index === 1) call.choice = { kind: 'observe', input: { scope: 'self' }, note: privateANote };
            else if (context.participantSessions?.B?.status === 'model_unavailable') call.choice = { kind: 'stop', input: { reason: stopReason } };
            else call.choice = { kind: 'observe', input: { scope: 'self' } };
            return response(context, call.choice, tokens);
        } } };
    }
    entry = await createProductionEntry({ config: { runId, agents: [{ agentId: 'B' }, { agentId: 'A' }], runtime: { autoObserveWorld: false } }, agentOverrides });
    await entry.host.start();
    assert.equal(calls.length, 0, 'Host startup made implicit model calls');
    result = await bounded(entry.host.startGoal({ id: 'goal:sessions', objective: 'Both models choose their own continuation from visible peer session facts', participants: ['A', 'B'], acceptance: [{ id: 'unmet-stone', type: 'inventory', subject: 'aggregate', item: 'stone', min: 99, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 }, { maxDecisions: 16, maxTotalTokens: 1000000, maxDurationMs: 5000, maxActions: 4, modelTimeoutMs: 1000, toolTimeoutMs: 500, actionTimeoutMs: 500 }), 'participant sessions goal');
} catch (error) { setupError = error; }

await check('the next actual A provider request after B becomes terminal includes B model_unavailable and its exact reason', async () => {
    if (setupError) throw setupError;
    assert.equal(actorCalls.B, 2, 'Host automatically retried the failed B provider');
    const b = entry.host.controllers.get('B');
    assert.equal(b.status, 'model_unavailable'); assert.equal(b.result.reason, 'MODEL_OUTPUT_LIMIT');
    const firstAfterTerminal = calls.find(call => call.actor === 'A' && call.liveBStatus === 'model_unavailable');
    assert.ok(firstAfterTerminal, 'A never issued a model request after B session finished');
    const projected = firstAfterTerminal.request.context.participantSessions.B;
    assert.equal(projected.agentId, 'B'); assert.equal(projected.status, 'model_unavailable'); assert.equal(projected.reason, 'MODEL_OUTPUT_LIMIT'); assert.equal(projected.decisions, b.decisions);
    assert.equal(firstAfterTerminal.liveBReason, projected.reason);
    assert.equal(entry.launchers.find(item => item.agentId === 'B').state, 'running', 'fixture hid the failed controller by disconnecting its bot');
    assert.ok(calls.every(call => call.request.context.participantSessions.A && call.request.context.participantSessions.B));
});

await check('session context shares lifecycle facts only and A itself returns the terminal stop choice without program fallback', async () => {
    if (setupError) throw setupError;
    const a = entry.host.controllers.get('A'), b = entry.host.controllers.get('B');
    assert.equal(a.notes, privateANote); assert.equal(b.notes, privateBNote);
    for (const call of calls) for (const [agentId, projection] of Object.entries(call.request.context.participantSessions)) {
        assert.deepEqual(Object.keys(projection).sort(), ['agentId', 'decisions', 'observedAt', 'reason', 'status']);
        assert.equal(projection.agentId, agentId); assert.ok(Number.isSafeInteger(projection.decisions)); assert.ok(Number.isFinite(projection.observedAt));
    }
    assert.ok(calls.filter(call => call.actor === 'A').every(call => !JSON.stringify(call.request.context).includes(privateBNote)), 'B private notes leaked into A provider context');
    assert.ok(calls.filter(call => call.actor === 'B').every(call => !JSON.stringify(call.request.context).includes(privateANote)), 'A private notes leaked into B provider context');
    const stopCalls = calls.filter(call => call.actor === 'A' && call.choice?.kind === 'stop');
    assert.equal(stopCalls.length, 1); assert.equal(stopCalls[0].choice.input.reason, stopReason);
    assert.equal(stopCalls[0].request.context.participantSessions.B.status, 'model_unavailable');
    assert.equal(a.result.status, 'stopped'); assert.equal(a.result.reason, stopReason);
    assert.equal(a.history.at(-1).choice.kind, 'stop'); assert.equal(a.history.at(-1).choice.input.reason, stopReason);
    assert.equal(a.controller.signal.aborted, false, 'Host cancelled A rather than allowing its model to choose stop');
    assert.notEqual(result.status, 'succeeded'); assert.equal(result.verification, null);
    assert.equal(entry.authority.snapshot().plans.length, 0); assert.equal(entry.authority.snapshot().tasks.length, 0);
    assert.equal(entry.authority.actions.size, 0); assert.equal(bodies.length, 0);
});

await check('known failed-provider usage and successful calls settle exactly once across the shared group budget', async () => {
    if (setupError) throw setupError;
    const expected = calls.reduce((sum, call) => sum + call.tokens, 0);
    assert.equal(result.budget.totalTokens, expected); assert.equal(result.budget.decisions, calls.length); assert.equal(result.budget.actions, 0);
    assert.equal(result.budget.accountingIncomplete, false); assert.equal(result.budget.pendingReservations, 0); assert.equal(result.budget.exhausted, false);
    assert.equal(entry.host.controllers.get('B').totalTokens, 24); assert.equal(entry.host.controllers.get('A').totalTokens, actorCalls.A * 7);
    assert.equal(new Set(calls.map(call => call.request.requestId)).size, calls.length); assert.equal(entry.host.budget.charges.size, calls.length);
    for (const call of calls) assert.equal(entry.host.budget.charges.get(call.request.requestId).tokens, call.tokens);
    assert.ok(entry.launchers.every(launcher => launcher.authority === entry.authority && launcher.bootstrap.authority === entry.authority)); assert.equal(entry.socketHost.transport.authority, entry.authority);
});

try { await bounded(entry?.host.stop('participant_context_fixture_complete') ?? Promise.resolve(), 'Host cleanup'); }
catch (error) { results.push({ name: 'fixture cleanup', ok: false, message: error.message }); }
if (entry) { assert.equal(entry.socketHost.httpServer.listening, false); assert.deepEqual(quits, { B: 1, A: 1 }); }
const failed = results.filter(item => !item.ok);
console.log(JSON.stringify({ ok: !failed.length, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failed.length, failed: failed.length, requests: calls.length, actions: bodies.length, totalTokens: result?.budget.totalTokens ?? null, results }, null, 2));
if (failed.length) process.exitCode = 1;
