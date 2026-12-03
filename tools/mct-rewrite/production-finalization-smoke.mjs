import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { worldFixture } from './coordination-fixture.mjs';

const results = [];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bound = async (promise, label, ms = 1500) => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms); })]); } finally { clearTimeout(timer); } };
const check = async (name, operation) => { try { await bound(operation(), name, 5000); results.push({ name, ok: true }); } catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); } };
const reply = (context, choice) => ({ output: JSON.stringify({ intentId: context.intentId, choice }), usage: { totalTokens: 1 } });
let fixtures = 0;
async function fixture({ holdFinal = false, decide = async context => reply(context, { kind: 'verify_goal', input: {} }) } = {}) {
    const runId = `run:production-finalization:${++fixtures}`;
    const authority = new CoordinationAuthorityService({ runId, members: ['A'] });
    const entered = deferred(), release = deferred(); let rootReads = 0, quits = 0;
    const reader = authority.registerWorldReader({ agentId: 'A', reader: async request => {
        const index = ++rootReads;
        const evidence = { id: `evidence:finalization:${fixtures}:${index}`, runId, agentId: 'A', worldSubjectId: 'A', kind: 'world_state', snapshotId: `snapshot:${index}`, observedAt: Date.now(), worldTick: index, confidence: 1, complete: true, data: { health: 20, food: 20, dimension: 'overworld', position: { x: 0, y: 64, z: 0 }, inventory: [] } };
        if (holdFinal && index === 2) { entered.resolve(request); await release.promise; }
        return { complete: true, evidence: [evidence] }; // Deliberately ignores AbortSignal.
    } });
    const bot = new EventEmitter(); bot.entity = { position: { x: 0, y: 64, z: 0 } }; bot.quit = () => { quits++; };
    const entry = await createProductionEntry({ authority, config: { runId, agentId: 'A', runtime: { autoObserveWorld: false } }, launcherOverrides: { bot, capabilityFacadeFactory: null, bootstrapOptions: { worldEvidencePort: reader, autoObserveWorld: false }, worldAdapterFactory: () => worldFixture({ runId, agentId: 'A' }), driverFactory: () => ({ wait: async () => ({ waited: true }) }), modelProvider: { generate: async (request, options) => decide(request.context, options) } } });
    const goal = (id = 'goal:final', min = 1) => ({ id, objective: `health-root:${id}`, participants: ['A'], acceptance: [{ id: 'health', type: 'health', subject: 'A', min, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 });
    const options = { maxTotalTokens: 1000000, maxDecisions: 8, maxActions: 2, maxDurationMs: 2000, modelTimeoutMs: 1000, toolTimeoutMs: 500, actionTimeoutMs: 500 };
    await entry.host.start();
    const finalReceipts = () => [...authority.receipts.entries()].filter(([key]) => key.includes('host-root-final')).map(([, value]) => value);
    const drainLateRead = async () => { release.resolve(); await bound(Promise.all(finalReceipts().map(item => item.promise)), 'late final receipt'); };
    return { ...entry, entered, release, goal, options, rootReads: () => rootReads, quits: () => quits, drainLateRead, close: async () => { release.resolve(); await bound(entry.host.stop('finalization_fixture_complete'), 'host cleanup'); } };
}

await check('resume and a new goal expose current live snapshots rather than the prior paused/terminal summary', async () => {
    let mode = 'hold'; const entered = [], waiting = [];
    const f = await fixture({ decide: async (context, options) => {
        if (mode === 'stop') return reply(context, { kind: 'stop', input: { reason: 'snapshot inspected' } });
        const gate = deferred(); waiting.push(gate); entered.shift()?.resolve();
        await Promise.race([gate.promise, new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); })]);
        return reply(context, { kind: 'observe', input: { scope: 'self' } });
    } });
    try {
        const firstEntered = deferred(); entered.push(firstEntered);
        const initial = f.host.startGoal(f.goal('goal:first', 30), f.options); await bound(firstEntered.promise, 'first model request');
        assert.equal((await f.host.pause('snapshot_checkpoint')).ok, true);
        assert.equal((await initial).status, 'paused'); assert.equal(f.host.snapshot().goal.status, 'paused');
        const resumedEntered = deferred(); entered.push(resumedEntered); await f.host.resume();
        const resumed = f.host.goalCompletion;
        assert.notEqual(resumed, initial); assert.equal(f.host.snapshot().goal.status, 'running'); assert.equal(f.host.snapshot().goal.goalId, 'goal:first');
        await bound(resumedEntered.promise, 'resumed model request'); await f.host.stopGoal('old_goal_complete');
        assert.equal((await resumed).status, 'cancelled');
        mode = 'stop'; const next = f.host.startGoal(f.goal('goal:second', 30), f.options);
        assert.equal(f.host.snapshot().goal.goalId, 'goal:second'); assert.equal(f.host.snapshot().goal.status, 'running');
        const result = await next; assert.equal(result.status, 'stopped'); assert.equal(f.host.snapshot().goal.goalId, 'goal:second');
        assert.equal(f.authority.listGoals().length, 2);
    } finally { waiting.forEach(gate => gate.resolve()); await f.close(); }
});

await check('an ignored final world reader cannot hold the Host beyond the aggregate deadline or commit late trusted evidence', async () => {
    const f = await fixture({ holdFinal: true });
    try {
        const pending = f.host.startGoal(f.goal(), { ...f.options, maxDurationMs: 180, toolTimeoutMs: 1000 });
        await bound(f.entered.promise, 'host final world reader entered');
        const beforeStore = f.authority.evidenceStore.snapshot(), beforeGoal = f.authority.getGoal('goal:final');
        assert.equal(beforeGoal.verificationCount, 1, 'fixture did not pass the provisional independent Root check');
        const result = await bound(pending, 'group deadline completion');
        assert.equal(result.status, 'budget_exhausted', JSON.stringify(result)); assert.equal(result.verification, null);
        assert.equal(f.rootReads(), 2); assert.deepEqual(f.authority.evidenceStore.snapshot(), beforeStore);
        await bound(f.host.stop('deadline_cleanup_before_reader_returns'), 'Host stop with ignored final reader');
        assert.equal(f.socketHost.httpServer.listening, false); assert.equal(f.quits(), 1);
        await f.drainLateRead();
        assert.deepEqual(f.authority.evidenceStore.snapshot(), beforeStore, 'late final reader inserted trusted evidence after cancellation');
        assert.deepEqual(f.authority.getGoal('goal:final'), beforeGoal, 'late final reader overwrote the last verified Root record');
    } finally { await f.close(); }
});

await check('final world verification has its own bounded toolTimeout failure and never reports provisional success as final', async () => {
    const f = await fixture({ holdFinal: true });
    try {
        const pending = f.host.startGoal(f.goal(), { ...f.options, maxDurationMs: 2000, toolTimeoutMs: 60 });
        await bound(f.entered.promise, 'toolTimeout final reader entered');
        const beforeStore = f.authority.evidenceStore.snapshot(), beforeGoal = f.authority.getGoal('goal:final');
        const result = await bound(pending, 'final toolTimeout completion');
        assert.equal(result.status, 'failed', JSON.stringify(result)); assert.equal(result.reason, 'FINAL_VERIFICATION_TIMEOUT'); assert.equal(result.verification, null);
        assert.ok(result.budget.durationMs < 2000, 'toolTimeout was replaced with the entire duration budget');
        await bound(f.host.stop('tool_timeout_cleanup'), 'Host stop after final toolTimeout');
        await f.drainLateRead();
        assert.deepEqual(f.authority.evidenceStore.snapshot(), beforeStore); assert.deepEqual(f.authority.getGoal('goal:final'), beforeGoal);
    } finally { await f.close(); }
});

await check('startGoal has exactly one immutable root per ID and cannot create a second active root as a side effect', async () => {
    const entered = deferred();
    const f = await fixture({ decide: async (context, options) => { entered.resolve(); await new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); }); return reply(context, { kind: 'stop', input: { reason: 'stopped by test' } }); } });
    try {
        const contract = f.goal('goal:unique', 30); f.authority.openGoal(contract);
        const pending = f.host.startGoal(contract, f.options); await bound(entered.promise, 'active unique root');
        assert.equal(f.authority.listGoals().length, 1);
        assert.throws(() => f.host.startGoal(f.goal('goal:never-opened', 30)), /already active/);
        assert.equal(f.authority.listGoals().length, 1, 'rejected concurrent start inserted an orphan root');
        await f.host.stopGoal('unique_root_checked'); await pending;
        assert.throws(() => f.host.startGoal({ ...contract, objective: 'replace immutable contract' }), error => error.code === 'GOAL_IMMUTABLE');
        assert.throws(() => f.host.startGoal('goal:missing'), error => error.code === 'GOAL_NOT_FOUND');
        assert.throws(() => f.host.startGoal({ ...f.goal('goal:unavailable'), participants: ['A', 'B'] }), error => error.code === 'GOAL_PARTICIPANT_UNAVAILABLE');
        assert.equal(f.authority.listGoals().length, 1); assert.deepEqual(f.authority.getGoal(contract.id).contract, contract);
        assert.equal(f.authority.snapshot().plans.length, 0); assert.equal(f.authority.snapshot().tasks.length, 0);
    } finally { await f.close(); }
});

await check('pausing final verification preserves the original controller and requires a fresh Root proof on resume', async () => {
    const f = await fixture({ holdFinal: true });
    try {
        f.host.startGoal(f.goal(), f.options); await bound(f.entered.promise, 'paused final reader entered');
        const controller = f.host.controllers.get('A'), before = f.authority.getGoal('goal:final'), size = f.authority.evidenceStore.size;
        const paused = await bound(f.host.pause('final_check_checkpoint'), 'pause during final IO');
        assert.equal(paused.ok, true); assert.equal(f.host.snapshot().goal.status, 'paused'); assert.equal(f.authority.evidenceStore.size, size);
        await f.drainLateRead(); assert.deepEqual(f.authority.getGoal('goal:final'), before);
        await f.host.resume(); const result = await bound(f.host.goalCompletion, 'fresh resumed Root');
        assert.equal(result.status, 'succeeded', JSON.stringify(result)); assert.equal(result.verification.verified, true);
        assert.equal(f.host.controllers.get('A'), controller); assert.equal(f.rootReads(), 4, 'resume reused provisional proof instead of controller and host fresh reads');
        assert.equal(f.authority.getGoal('goal:final').verificationCount, 3); assert.equal(f.authority.snapshot().actions.length, 0);
    } finally { await f.close(); }
});

const failed = results.filter(item => !item.ok);
console.log(JSON.stringify({ ok: !failed.length, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exitCode = 1;
