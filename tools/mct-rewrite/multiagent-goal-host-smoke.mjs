import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { GroupBudget } from '../../src/mct/runtime/group-budget.js';
import { worldFixture, openTask, portFor, query, succeed } from './coordination-fixture.mjs';

const results = [];
const check = async (name, operation) => { let timer; try { await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scenario exceeded 10000ms')), 10000); })]); results.push({ name, ok: true }); } catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); } finally { clearTimeout(timer); } };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const response = (context, choice, usage = { totalTokens: 10 }) => ({ output: JSON.stringify({ intentId: context.intentId, choice }), usage });
let fixtureId = 0;
async function fixture({ actors = ['A', 'B'], decide = async context => response(context, { kind: 'stop', input: { reason: 'fixture done' } }), effect = null, facade = null, failure = null } = {}) {
    const runId = `run:group-host:${++fixtureId}`, worlds = {}, bots = {}, requests = [], effects = [], quits = {};
    const agentOverrides = {};
    for (const actor of actors) {
        const bot = new EventEmitter(); bot.entity = { position: { x: 0, y: 64, z: 0 } }; bot.player = { username: actor }; bot.quit = () => { quits[actor] = (quits[actor] ?? 0) + 1; };
        bots[actor] = bot; worlds[actor] = worldFixture({ runId, agentId: actor });
        agentOverrides[actor] = { bot, capabilityFacadeFactory: facade ? () => facade(actor) : null, worldAdapterFactory: () => { if (failure === actor) throw new Error('fixture startup failure'); return worlds[actor]; }, driverFactory: () => ({ wait: async (input, context) => { effects.push(actor); return effect ? effect(actor, input, context, worlds) : { waited: true }; }, craft: async (input, context) => { effects.push(actor); return effect ? effect(actor, input, context, worlds) : { crafted: true }; } }), modelProvider: { async generate(request, options) { requests.push({ actor, request }); return decide(request.context, actor, { worlds, requests, options, effects }); } } };
    }
    const entry = await createProductionEntry({ config: { runId, agents: actors.map(agentId => ({ agentId })), runtime: { autoObserveWorld: false } }, agentOverrides });
    const goal = (id = 'goal:team', extra = {}) => ({ id, objective: 'model-owned cooperative goal', participants: actors, acceptance: [{ id: 'stone', type: 'inventory', subject: 'aggregate', item: 'stone', min: 4, dimension: 'overworld' }], constraints: [{ id: 'health', type: 'health', subject: 'each', min: 1, dimension: 'overworld' }], maxAgeMs: 5000, ...extra });
    return { ...entry, worlds, bots, requests, effects, quits, goal, options: { maxDecisions: 80, maxTotalTokens: 1000000, maxActions: 16, maxDurationMs: 8000, toolTimeoutMs: 1000, actionTimeoutMs: 1000, modelTimeoutMs: 2000 } };
}

await check('three agents start inertly on one authority and stop only their owned bots and socket', async () => {
    const f = await fixture({ actors: ['A', 'B', 'C'] });
    try {
        const started = await f.host.start();
        assert.equal(started.launchers.length, 3); assert.equal(started.launcher.agentId, 'A');
        assert.equal(f.host.launcher, f.launchers[0]);
        assert.ok(f.launchers.every(item => item.authority === f.authority && item.bootstrap.authority === f.authority));
        assert.equal(f.socketHost.transport.authority, f.authority);
        assert.equal(f.requests.length, 0); assert.equal(f.effects.length, 0); assert.equal(f.authority.listGoals().length, 0);
        assert.equal(typeof f.host.startNavigationGoal, 'undefined');
        assert.throws(() => { f.host.launcher = f.launchers[1]; }, TypeError);
    } finally { await f.host.stop(); }
    assert.deepEqual(f.quits, { A: 1, B: 1, C: 1 }); assert.equal(f.socketHost.httpServer.listening, false);
});

await check('first world reads from two agents append atomically to one shared EvidenceStore without ID collisions', async () => {
    const f = await fixture();
    try {
        await f.host.start();
        const sources = await Promise.all(f.launchers.map(launcher => launcher.bootstrap.worldEvidenceAdapter.read({ scope: 'self', requirements: ['inventory', 'dimension'] })));
        const evidence = sources.flatMap(source => source.evidence);
        assert.ok(evidence.length >= 2);
        assert.equal(new Set(evidence.map(item => item.id)).size, evidence.length);
        assert.equal(new Set(evidence.map(item => item.snapshotId)).size, evidence.length);
        f.authority.evidenceStore.appendObservedMany(evidence);
        assert.equal(f.authority.evidenceStore.size, evidence.length);
    } finally { await f.host.stop(); }
});

await check('three model scripts create a DAG, exchange inbox context, and finish only after a fresh group root check', async () => {
    const sent = new Set(); let messagesSeen = false;
    const f = await fixture({ actors: ['A', 'B', 'C'], effect: async (actor, input, context, worlds) => { worlds[actor].current.inventory = [{ name: 'stone', count: 2, slot: 0 }]; return { gathered: true }; }, decide: async (context, actor) => {
        const coord = (type, ref, payload = {}, expectedRevision) => response(context, { kind: 'coordination', input: { type, ref, payload, ...(expectedRevision !== undefined ? { expectedRevision } : {}) } });
        if (actor === 'B') messagesSeen ||= context.inbox.some(item => item.id === 'message:dag-ready');
        const plan = context.coordination.plans.find(item => item.id === 'plan:team');
        if (!plan) return actor === 'A' ? coord('plan.create', { planId: 'plan:team' }, { id: 'plan:team', members: ['A', 'B', 'C'], objective: 'explicit model fixture DAG', tasks: [{ id: 'gather:A', objective: 'A holds stone', assignee: 'A', acceptance: [{ id: 'a-stone', type: 'inventory', subject: 'A', item: 'stone', min: 2, dimension: 'overworld' }] }, { id: 'gather:B', objective: 'B after A', assignee: 'B', dependencies: ['gather:A'], acceptance: [{ id: 'b-stone', type: 'inventory', subject: 'B', item: 'stone', min: 2, dimension: 'overworld' }] }] }) : response(context, { kind: 'observe', input: { scope: 'self' } });
        if (!plan.commitments[actor]?.accepted) return coord('plan.commit', { planId: plan.id }, {}, plan.revision);
        if (actor === 'C') return response(context, { kind: 'stop', input: { reason: 'fixture observer committed' } });
        const task = context.coordination.tasks.find(item => item.taskRef.taskId === `gather:${actor}`);
        const ref = { planId: plan.id, taskId: task.taskRef.taskId };
        if (plan.status !== 'committed') return response(context, { kind: 'observe', input: { scope: 'self' } });
        if (!task.commitments[actor]?.accepted) return coord('task.commit', ref, {}, task.revision);
        if (task.state === 'draft') return response(context, { kind: 'observe', input: { scope: 'self' } });
        if (task.state === 'ready') return coord('task.claim', ref, { ttlMs: 10000 }, task.revision);
        if (task.state === 'assigned') return response(context, { kind: 'wait', taskRef: ref, input: { durationMs: 0, timeoutMs: 500 } });
        if (actor === 'A' && task.state === 'running') return coord('task.verify', ref);
        if (actor === 'A' && !sent.has(actor)) { sent.add(actor); return coord('message.send', {}, { message: { id: 'message:dag-ready', recipientIds: ['B'], body: { kind: 'report', text: 'A completed independently verified task' } } }); }
        if (actor === 'A') return response(context, { kind: 'stop', input: { reason: 'A waits for team root' } });
        messagesSeen ||= context.inbox.some(item => item.id === 'message:dag-ready');
        return messagesSeen ? response(context, { kind: 'verify_goal', input: {} }) : response(context, { kind: 'observe', input: { scope: 'self' } });
    } });
    try {
        await f.host.start(); const result = await f.host.startGoal(f.goal(), f.options);
        assert.equal(result.status, 'succeeded', JSON.stringify({ result, histories: [...f.host.controllers].map(([actor, controller]) => ({ actor, history: controller.history.slice(-4) })), inbox: await f.authority.query({ type: 'message.inbox' }, { actorId: 'B', roles: ['agent'] }) })); assert.equal(result.verification.verified, true);
        assert.equal(f.effects.filter(actor => actor === 'A').length, 1); assert.equal(f.effects.filter(actor => actor === 'B').length, 1);
        assert.equal(messagesSeen, true); assert.equal(result.budget.totalTokens, f.requests.length * 10, 'controller charges were counted twice');
        const root = f.authority.getGoal('goal:team'); assert.ok(root.verificationCount >= 2, 'host skipped final independent root read');
        assert.equal(f.authority.snapshot().tasks.find(task => task.id === 'gather:A').status, 'verified');
        assert.notEqual(f.authority.snapshot().tasks.find(task => task.id === 'gather:B').status, 'verified', 'program automatically verified a child Task');
        assert.equal(f.authority.bodySlots.size, 0);
        assert.ok(f.requests.every(({ request }) => Number.isInteger(request.generation.maxTokens) && request.generation.maxTokens <= 2048));
    } finally { await f.host.stop(); }
});

await check('all-group pause waits for unabortable SDK drain and resumes original notes/history without automatic plans or claims', async () => {
    let phase = 'initial', drained = true; const actorCalls = new Map();
    const entered = deferred(), releaseProvider = deferred(), pauseObserved = deferred();
    const f = await fixture({ facade: () => ({ isDrained: () => drained }), decide: async (context, actor, { options }) => {
        actorCalls.set(actor, (actorCalls.get(actor) ?? 0) + 1);
        if (actorCalls.get(actor) === 1) return response(context, { kind: 'observe', input: { scope: 'self' }, note: 'durable model checkpoint' });
        if (phase !== 'resumed') { entered.resolve(); await Promise.race([releaseProvider.promise, new Promise(resolve => options.signal?.addEventListener('abort', resolve, { once: true }))]); return response(context, { kind: 'observe', input: { scope: 'self' } }); }
        assert.equal(context.notes, 'durable model checkpoint');
        return response(context, { kind: 'stop', input: { reason: 'resumed without automatic strategy' } });
    } });
    try {
        await f.host.start(); f.host.startGoal(f.goal(), f.options); await entered.promise;
        const oldControllers = [...f.host.controllers.values()], oldHistory = oldControllers.map(item => item.history.length);
        drained = false; let pauseFinished = false;
        const paused = f.host.pause('checkpoint').then(value => { pauseFinished = true; return value; });
        setTimeout(() => pauseObserved.resolve(), 30); await pauseObserved.promise;
        assert.equal(pauseFinished, false, 'Runtime shell cancellation was mistaken for SDK drain');
        drained = true; releaseProvider.resolve(); assert.equal((await paused).ok, true);
        const previousCompletion = f.host.goalCompletion;
        assert.ok(f.launchers.every(item => item.bootstrap.runtime.state.status === 'paused'));
        assert.equal(f.host.group.status, 'paused'); assert.equal(f.authority.snapshot().plans.length, 0);
        phase = 'resumed'; await f.host.resume(); assert.notEqual(f.host.goalCompletion, previousCompletion);
        const result = await f.host.goalCompletion; assert.equal(result.status, 'stopped', JSON.stringify(result));
        assert.deepEqual([...f.host.controllers.values()], oldControllers);
        assert.ok(oldControllers.every((item, index) => item.history.length >= oldHistory[index]));
        assert.equal(f.authority.snapshot().plans.length, 0); assert.equal(f.authority.snapshot().leases.length, 0);
        assert.equal(f.effects.length, 0);
    } finally { drained = true; releaseProvider.resolve(); await f.host.stop(); }
});

await check('pause preserves an existing model Plan and route but resume never reacquires its released lease', async () => {
    let resuming = false;
    const entered = deferred();
    const f = await fixture({ decide: async (context, actor, { options }) => {
        const coord = (type, ref, payload = {}) => response(context, { kind: 'coordination', input: { type, ref, payload } });
        if (resuming) return response(context, { kind: 'stop', input: { reason: 'inspect retained state without reclaim' } });
        const plan = context.coordination.plans.find(item => item.id === 'plan:checkpoint');
        if (!plan) return actor === 'A' ? coord('plan.create', { planId: 'plan:checkpoint' }, { id: 'plan:checkpoint', objective: 'model checkpoint plan', members: ['A', 'B'], tasks: [{ id: 'checkpoint', objective: 'own a lease before checkpoint', assignee: 'A', acceptance: [{ type: 'health', subject: 'A', min: 1, dimension: 'overworld' }] }] }) : response(context, { kind: 'observe', input: { scope: 'self' } });
        if (!plan.commitments[actor]?.accepted) return coord('plan.commit', { planId: plan.id });
        if (actor === 'B' || plan.status !== 'committed') return response(context, { kind: 'observe', input: { scope: 'self' } });
        const task = context.coordination.tasks.find(item => item.taskRef.taskId === 'checkpoint');
        const ref = { planId: plan.id, taskId: 'checkpoint' };
        if (!task.commitments.A?.accepted) return coord('task.commit', ref);
        if (!context.ownedLeases.length) return coord('task.claim', ref, { ttlMs: 10000 });
        if (!context.notes) return response(context, { kind: 'route_plan', input: { waypoints: [{ x: 2, y: 64, z: 2, tolerance: 1 }] }, note: 'keep my explicit plan and route' });
        entered.resolve();
        await new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); });
        return response(context, { kind: 'observe', input: { scope: 'self' } });
    } });
    try {
        await f.host.start(); f.host.startGoal(f.goal(), f.options); await entered.promise;
        const controller = f.host.controllers.get('A');
        assert.equal(controller.leases.size, 1); const route = structuredClone(controller.route), notes = controller.notes, historyLength = controller.history.length;
        assert.equal((await f.host.pause('retain_model_plan')).ok, true);
        const pausedPlan = f.authority.collaboration.getPlan('plan:checkpoint');
        const pausedTask = f.authority.collaboration.getTask('checkpoint', { planId: 'plan:checkpoint' });
        assert.equal(pausedTask.lease, null); assert.equal(controller.leases.size, 0);
        resuming = true; await f.host.resume(); const result = await f.host.goalCompletion;
        assert.equal(result.status, 'stopped'); assert.equal(f.host.controllers.get('A'), controller);
        assert.equal(controller.notes, notes); assert.deepEqual(controller.route, route); assert.ok(controller.history.length >= historyLength);
        assert.deepEqual(f.authority.collaboration.getPlan('plan:checkpoint'), pausedPlan, 'resume rewrote an existing model plan');
        assert.deepEqual(f.authority.collaboration.getTask('checkpoint', { planId: 'plan:checkpoint' }), pausedTask, 'resume automatically claimed or retried a task');
        assert.equal(f.effects.length, 0);
    } finally { await f.host.stop(); }
});

await check('an unabortable craft keeps group pause pending until its actual SDK promise settles', async () => {
    let drained = true, resuming = false;
    const entered = deferred(), finishCraft = deferred();
    const f = await fixture({ actors: ['A'], facade: () => ({ isDrained: () => drained }), effect: async () => { drained = false; entered.resolve(); await finishCraft.promise; drained = true; return { partialCraftFinished: true }; }, decide: async context => {
        if (resuming) return response(context, { kind: 'stop', input: { reason: 'do not replay the partially cancelled craft' } });
        const taskRef = { planId: 'plan:craft', taskId: 'task:craft' };
        return !context.ownedLeases.length ? response(context, { kind: 'coordination', input: { type: 'task.claim', ref: taskRef, payload: { ttlMs: 10000 } } }) : response(context, { kind: 'craft', taskRef, input: { item: 'stone', recipeId: 'fixture-recipe', crafts: 1, timeoutMs: 1000 } });
    } });
    try {
        await f.host.start(); f.authority.openGoal(f.goal()); const port = portFor(f.authority, 'A');
        succeed(await port.command({ commandId: 'create:craft', type: 'plan.create', ref: { runId: f.config.runId, planId: 'plan:craft' }, payload: { id: 'plan:craft', goalId: 'goal:team', objective: 'explicit craft fixture', members: ['A'], tasks: [{ id: 'task:craft', objective: 'craft once', assignee: 'A', acceptance: [{ type: 'inventory', subject: 'A', item: 'stone', min: 4, dimension: 'overworld' }] }] } }));
        succeed(await port.command({ commandId: 'commit:craft', type: 'plan.commit', ref: { runId: f.config.runId, planId: 'plan:craft' }, payload: {} }));
        succeed(await port.command({ commandId: 'commit:craft-task', type: 'task.commit', ref: { runId: f.config.runId, planId: 'plan:craft', taskId: 'task:craft' }, payload: {} }));
        f.host.startGoal('goal:team', f.options); await entered.promise;
        let paused = false; const completion = f.host.pause('pause_uncancellable_sdk').then(value => { paused = true; return value; });
        await new Promise(resolve => setTimeout(resolve, 30)); assert.equal(paused, false); assert.equal(drained, false);
        finishCraft.resolve(); assert.equal((await completion).ok, true); assert.equal(drained, true);
        assert.equal(f.effects.length, 1); resuming = true; await f.host.resume(); await f.host.goalCompletion; assert.equal(f.effects.length, 1);
        assert.equal(f.authority.getGoal('goal:team').lastVerification, null);
    } finally { drained = true; finishCraft.resolve(); await f.host.stop(); }
});

await check('one participant disconnect cancels and flushes the entire group', async () => {
    const entered = deferred();
    const f = await fixture({ decide: async (context, actor, { options }) => { entered.resolve(); await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true })); return response(context, { kind: 'stop', input: { reason: 'cancelled provider returned' } }); } });
    try {
        await f.host.start(); f.host.startGoal(f.goal(), f.options); await entered.promise;
        f.bots.B.emit('end', 'fixture connection lost');
        await f.host.disconnectCompletion;
        const result = await f.host.goalCompletion; assert.equal(result.status, 'cancelled');
        assert.ok(f.launchers.every(item => item.state === 'stopped')); assert.equal(f.socketHost.httpServer.listening, false);
        assert.deepEqual(f.quits, { A: 1, B: 1 }); assert.equal(f.authority.bodySlots.size, 0);
    } finally { await f.host.stop(); }
});

await check('a provisional root success is withheld when final post-drain world facts no longer satisfy it', async () => {
    const f = await fixture({ actors: ['A'], decide: async context => response(context, { kind: 'verify_goal', input: {} }) });
    try {
        await f.host.start(); f.worlds.A.current.inventory = [{ name: 'stone', count: 4, slot: 0 }];
        const off = f.authority.subscribe(event => { if (event.type === 'goal.verification.completed' && event.payload.result.verified) f.worlds.A.current.inventory = []; });
        const result = await f.host.startGoal(f.goal(), f.options); off();
        assert.equal(result.status, 'not_verified'); assert.equal(result.verification.verified, false); assert.equal(f.authority.getGoal('goal:team').verificationCount, 2);
    } finally { await f.host.stop(); }
});

await check('partial startup failure cleans all constructed launchers and the socket', async () => {
    const f = await fixture({ actors: ['A', 'B', 'C'], failure: 'B' });
    await assert.rejects(f.host.start(), /fixture startup failure/);
    assert.equal(f.socketHost.httpServer.listening, false); assert.ok(f.launchers.every(item => item.state === 'stopped')); assert.ok(f.quits.A && f.quits.B && f.quits.C);
});

await check('shared reservation serializes agents, enforces overall counts, and deduplicates controller charge IDs', async () => {
    const budget = new GroupBudget({ maxTotalTokens: 100, maxDecisions: 2, maxActions: 1, maxOutputTokens: 20 }); budget.resume();
    const first = await budget.reserve({ agentId: 'A', goalId: 'g', inputTokens: 10 }); let secondReady = false;
    const next = budget.reserve({ agentId: 'B', goalId: 'g', inputTokens: 10 }).then(value => { secondReady = true; return value; });
    await Promise.resolve(); assert.equal(secondReady, false); assert.equal(budget.snapshot().pendingReservations, 1);
    budget.complete(first, { totalTokens: 15 }); budget.charge(15, { agentId: 'A', goalId: 'g', requestId: first.requestId });
    const second = await next; budget.complete(second, { totalTokens: 10 }); assert.equal(budget.totalTokens, 25);
    await assert.rejects(budget.reserve({ agentId: 'A', goalId: 'g' }), error => error.code === 'GROUP_BUDGET_EXHAUSTED');
    const actions = new GroupBudget({ maxActions: 1 }); actions.consumeAction(); assert.throws(() => actions.consumeAction(), error => error.code === 'GROUP_BUDGET_EXHAUSTED');
});

await check('unknown provider usage freezes the whole group before another model call', async () => {
    const f = await fixture({ decide: async context => response(context, { kind: 'observe', input: { scope: 'self' } }, null) });
    try { await f.host.start(); const result = await f.host.startGoal(f.goal(), f.options); assert.equal(f.requests.length, 1); assert.equal(result.budget.accountingIncomplete, true); assert.notEqual(result.status, 'succeeded'); assert.equal(f.effects.length, 0); }
    finally { await f.host.stop(); }
});

await check('insufficient aggregate prompt reservation never calls a provider or body driver', async () => {
    const f = await fixture();
    try { await f.host.start(); const result = await f.host.startGoal(f.goal(), { ...f.options, maxTotalTokens: 1 }); assert.equal(f.requests.length, 0); assert.equal(f.effects.length, 0); assert.equal(result.status, 'budget_exhausted'); }
    finally { await f.host.stop(); }
});

await check('the shared action cap blocks a second agent before any extra SDK effect', async () => {
    const acted = new Set();
    const f = await fixture({ decide: async (context, actor) => {
        const task = context.coordination.tasks.find(item => item.assignee === actor);
        if (!task) return response(context, { kind: 'stop', input: { reason: 'no task' } });
        if (!context.ownedLeases.length) return response(context, { kind: 'coordination', input: { type: 'task.claim', ref: task.taskRef, payload: { ttlMs: 10000 } } });
        if (!acted.has(actor)) { acted.add(actor); return response(context, { kind: 'wait', taskRef: task.taskRef, input: { durationMs: 0, timeoutMs: 500 } }); }
        return response(context, { kind: 'stop', input: { reason: 'action cap inspected' } });
    } });
    try {
        await f.host.start(); f.authority.openGoal(f.goal());
        for (const actor of ['A', 'B']) {
            const planId = `plan:${actor}`, taskId = `task:${actor}`, port = portFor(f.authority, actor);
            succeed(await port.command({ commandId: `create:${actor}`, type: 'plan.create', ref: { runId: f.config.runId, planId }, payload: { id: planId, goalId: 'goal:team', objective: 'explicit fixture action', members: [actor], tasks: [{ id: taskId, objective: 'one action', assignee: actor, acceptance: [{ type: 'health', subject: actor, dimension: 'overworld', min: 1 }] }] } }));
            succeed(await port.command({ commandId: `commit:${actor}`, type: 'plan.commit', ref: { runId: f.config.runId, planId }, payload: {} }));
            succeed(await port.command({ commandId: `taskcommit:${actor}`, type: 'task.commit', ref: { runId: f.config.runId, planId, taskId }, payload: {} }));
        }
        const result = await f.host.startGoal('goal:team', { ...f.options, maxActions: 1 });
        assert.equal(f.effects.length, 1); assert.equal(result.budget.actions, 1); assert.equal(result.budget.reason, 'action_budget_exhausted'); assert.notEqual(result.status, 'succeeded');
    } finally { await f.host.stop(); }
});

await check('known usage on a failed model request is charged once before another call is permitted', async () => {
    const f = await fixture({ actors: ['A'], decide: async () => { throw Object.assign(new Error('completed provider failure'), { code: 'MODEL_OUTPUT_LIMIT', usage: { totalTokens: 25 } }); } });
    try { await f.host.start(); const result = await f.host.startGoal(f.goal(), f.options); assert.equal(result.status, 'model_unavailable'); assert.equal(result.budget.totalTokens, 25); assert.equal(result.budget.accountingIncomplete, false); assert.equal(result.budget.pendingReservations, 0); assert.equal(f.effects.length, 0); }
    finally { await f.host.stop(); }
});

await check('the aggregate duration deadline aborts provider work across all participants', async () => {
    const f = await fixture({ decide: async (context, actor, { options }) => { await new Promise(resolve => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); }); return response(context, { kind: 'stop', input: { reason: 'provider observed group deadline' } }); } });
    try { await f.host.start(); const before = Date.now(); const result = await f.host.startGoal(f.goal(), { ...f.options, maxDurationMs: 60 }); assert.equal(result.status, 'budget_exhausted'); assert.equal(f.requests.length, 1, 'a queued agent started another billed call after group cancellation'); assert.equal(f.effects.length, 0); assert.ok(Date.now() - before < 2000); }
    finally { await f.host.stop(); }
});

const failed = results.filter(item => !item.ok);
console.log(JSON.stringify({ ok: !failed.length, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failed.length, failed: failed.length, results }, null, 2));
if (failed.length) process.exitCode = 1;
