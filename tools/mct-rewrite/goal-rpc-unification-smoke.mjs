import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort, RemoteCoordinationPort } from '../../src/mct/coordination/port.js';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { worldFixture } from './coordination-fixture.mjs';

const results = [];
const check = async (name, operation) => {
    let timer;
    try { await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scenario condition-wait exceeded 8000ms')), 8000); })]); results.push({ name, ok: true }); }
    catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); }
    finally { clearTimeout(timer); }
};
const yes = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
const no = result => { assert.equal(result?.ok, false, JSON.stringify(result)); return result.error; };
let fixtures = 0;
function fixture() {
    const runId = `run:goal-rpc:${++fixtures}`, now = 1000;
    const authority = new CoordinationAuthorityService({ runId, members: ['A', 'B', 'C'], now: () => now });
    const host = new MctTransportHost({ runId, authority, members: ['A', 'B', 'C'].map(agentId => ({ agentId, credential: `credential:${agentId}` })), now: () => now });
    yes(host.start());
    const sessions = {}, local = {}, remote = {}, worlds = {}, reads = {}, readers = {};
    let commands = 0, snapshots = 0;
    const next = () => `command:${++commands}`;
    for (const actor of ['A', 'B', 'C']) {
        sessions[actor] = yes(host.connect({ agentId: actor, credential: `credential:${actor}`, connectionId: `connection:${actor}` })).session.sessionId;
        local[actor] = new LocalCoordinationPort({ authority, identity: { actorId: actor, kind: 'agent', roles: ['agent'] } });
        remote[actor] = new RemoteCoordinationPort({ request: request => host.rpc({ ...request, sessionId: sessions[actor] }) });
        worlds[actor] = { dimension: 'overworld', inventory: [{ name: 'stone', count: 2, slot: 0 }], position: { x: 1, y: 64, z: 2 }, health: 20, food: 20 };
        reads[actor] = 0;
        readers[actor] = authority.registerWorldReader({ agentId: actor, reader: async () => {
            reads[actor]++;
            const snapshotId = `snapshot:${actor}:${++snapshots}`;
            return { complete: true, evidence: [{ id: `evidence:${snapshotId}`, runId, agentId: actor, worldSubjectId: actor, kind: 'world_state', snapshotId, observedAt: now, worldTick: 20, confidence: 1, complete: true, data: structuredClone(worlds[actor]) }] };
        } });
    }
    const contract = (id = 'goal:root', extra = {}) => ({ id, objective: 'hold stone at the target while healthy', participants: ['A', 'B'], acceptance: [{ id: 'inventory', type: 'inventory', subject: 'A', item: 'stone', min: 2, dimension: 'overworld' }, { id: 'health', type: 'health', subject: 'A', min: 10, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000, ...extra });
    const open = spec => { assert.equal(typeof authority.openGoal, 'function', 'real Authority.openGoal host API is not installed'); const value = authority.openGoal(spec); assert.equal(value?.then, undefined, 'openGoal is synchronous composition, not a wire command'); return value; };
    const goalRef = goalId => ({ runId, goalId });
    const command = (actor, type, ref, payload = {}, options = {}) => local[actor].command({ commandId: next(), type, ref, payload, ...options });
    const plan = (goalId, id = 'plan:one', extra = {}) => command('A', 'plan.create', { runId, planId: id }, { id, goalId, objective: 'model-owned decomposition', members: ['A', 'B'], tasks: [{ id: 'task:same', objective: 'small typed subtask', assignee: 'A', acceptance: [{ id: 'task-health', type: 'health', subject: 'A', min: 1, dimension: 'overworld' }] }], ...extra });
    const ready = async (goalId, planId = 'plan:one') => {
        yes(await plan(goalId, planId));
        const ref = { runId, planId, taskId: 'task:same' };
        yes(await command('A', 'plan.commit', { runId, planId }));
        yes(await command('B', 'plan.commit', { runId, planId }));
        yes(await command('A', 'task.commit', ref));
        const lease = yes(await command('A', 'task.claim', ref, { ttlMs: 10000 }));
        return { ref, lease };
    };
    return { runId, now, authority, host, sessions, local, remote, worlds, reads, readers, next, contract, open, goalRef, command, plan, ready, close: () => host.stop('goal_fixture_complete') };
}

await check('host opens one root record seen identically through Local and RPC', async () => {
    const f = fixture();
    try {
        const spec = f.contract(), root = f.open(spec);
        assert.equal(root.contract.id, spec.id);
        assert.equal(root.contract.objective, spec.objective);
        assert.deepEqual(root, yes(await f.local.A.query({ type: 'goal.get', ref: f.goalRef(spec.id) })));
        assert.deepEqual(root, yes(await f.remote.B.query({ type: 'goal.get', ref: f.goalRef(spec.id) })));
        assert.equal(yes(await f.remote.A.query({ type: 'goal.list', ref: { runId: f.runId } })).length, 1);
        try { spec.acceptance[0].min = 0; } catch { /* composition may also freeze the submitted contract */ }
        try { root.contract.objective = 'caller mutated copy'; } catch { /* a frozen Root view also preserves authority */ }
        const kept = yes(await f.remote.A.query({ type: 'goal.get', ref: f.goalRef('goal:root') }));
        assert.equal(kept.contract.acceptance[0].min, 2);
        assert.notEqual(kept.contract.objective, 'caller mutated copy');
    } finally { f.close(); }
});

await check('goal creation, contract revision and lifecycle are not model wire operations', async () => {
    const f = fixture();
    try {
        for (const type of ['goal.create', 'goal.open', 'openGoal', 'root.revise', 'goal.revise', 'goal.pause', 'goal.resume', 'goal.cancel']) no(await f.host.rpc({ sessionId: f.sessions.A, requestId: f.next(), type, ref: f.goalRef('goal:root'), payload: f.contract() }));
    } finally { f.close(); }
});

await check('goalId normalization preserves address and rejects conflicting sources', async () => {
    const f = fixture();
    try {
        for (const source of ['ref', 'params', 'payload']) {
            const request = { type: 'goal.get', [source]: { runId: f.runId, goalId: 'goal:expected' } };
            const operation = f.host.rpcBoundary.normalize(request);
            assert.deepEqual(operation.ref, f.goalRef('goal:expected'));
            assert.equal(operation.query, true);
        }
        for (const a of ['ref', 'params', 'payload']) for (const b of ['ref', 'params', 'payload']) if (a !== b) {
            no(await f.host.rpc({ sessionId: f.sessions.A, type: 'goal.get', [a]: { goalId: 'goal:one' }, [b]: { goalId: 'goal:two' } }));
        }
        no(await f.host.rpc({ sessionId: f.sessions.A, type: 'goal.get' }));
        no(await f.host.rpc({ sessionId: f.sessions.A, type: 'goal.get', ref: { ...f.goalRef('goal:one'), taskId: 'task:mixed' } }));
        no(await f.host.rpc({ sessionId: f.sessions.A, type: 'goal.get', ref: { ...f.goalRef('goal:one'), planId: 'plan:mixed' } }));
        no(await f.host.rpc({ sessionId: f.sessions.A, type: 'goal.get', ref: { runId: 'run:foreign', goalId: 'goal:one' } }));
    } finally { f.close(); }
});

await check('Local goal routes reject foreign runs and mixed task addresses just like RPC', async () => {
    const f = fixture();
    try {
        f.open(f.contract());
        for (const type of ['goal.get', 'goal.list']) {
            no(await f.local.A.query({ type, ref: { runId: 'run:foreign', goalId: 'goal:root' } }));
            no(await f.local.A.query({ type, ref: { ...f.goalRef('goal:root'), planId: 'plan:mixed' } }));
            no(await f.local.A.query({ type, ref: { ...f.goalRef('goal:root'), taskId: 'task:mixed' } }));
        }
        no(await f.local.A.command({ commandId: f.next(), type: 'goal.verify', ref: { ...f.goalRef('goal:root'), taskId: 'task:mixed' }, payload: {} }));
        assert.equal(f.reads.A + f.reads.B + f.reads.C, 0);
    } finally { f.close(); }
});

await check('read-only goal query cannot invoke goal.verify and caller proof fields are rejected', async () => {
    const f = fixture();
    try {
        f.open(f.contract());
        const ref = f.goalRef('goal:root');
        no(await f.remote.A.query({ commandId: f.next(), type: 'goal.verify', ref, payload: {} }));
        for (const payload of [{ verified: true }, { evidenceIds: [] }, { acceptance: [] }, { criteria: [] }, { constraints: [] }, { truth: true }]) no(await f.remote.A.command({ commandId: f.next(), type: 'goal.verify', ref, payload }));
        assert.equal(f.reads.A + f.reads.B + f.reads.C, 0);
        no(await f.remote.C.command({ commandId: f.next(), type: 'goal.verify', ref, payload: { actorId: 'A' } }));
        assert.equal(f.reads.A + f.reads.B + f.reads.C, 0);
    } finally { f.close(); }
});

await check('root verification uses typed world facts and returns a direct verdict, not a task verdict', async () => {
    const f = fixture();
    try {
        f.open(f.contract());
        f.worlds.A.inventory[0].count = 0;
        const failed = yes(await f.remote.A.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:root'), payload: {} }));
        assert.equal(failed.verified, false);
        assert.equal(failed.goalId, 'goal:root');
        f.worlds.A.inventory[0].count = 2;
        const passed = yes(await f.local.A.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:root'), payload: {} }));
        assert.equal(passed.verified, true, JSON.stringify(passed));
        assert.equal(passed.goalId, 'goal:root');
        assert.equal(passed.result, undefined);
        const root = yes(await f.remote.B.query({ type: 'goal.get', ref: f.goalRef('goal:root') }));
        assert.deepEqual(root.lastVerification, passed);
    } finally { f.close(); }
});

await check('each-participant root acceptance reads every required actor, not only the requester', async () => {
    const f = fixture();
    try {
        f.open(f.contract('goal:each', { acceptance: [{ id: 'each-health', type: 'health', subject: 'each', min: 18, dimension: 'overworld' }] }));
        f.worlds.B.health = 5;
        const failed = yes(await f.remote.A.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:each'), payload: {} }));
        assert.equal(failed.verified, false);
        assert.ok(f.reads.A > 0 && f.reads.B > 0);
        assert.equal(f.reads.C, 0);
        f.worlds.B.health = 20;
        assert.equal(yes(await f.remote.B.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:each'), payload: {} })).verified, true);
    } finally { f.close(); }
});

await check('plan membership is a root-participant subset and plan revisions cannot rebind or weaken the root', async () => {
    const f = fixture();
    try {
        f.open(f.contract('goal:one', { constraints: [{ id: 'remain-healthy', type: 'health', subject: 'each', min: 8, dimension: 'overworld' }] }));
        f.open(f.contract('goal:two'));
        const before = yes(await f.local.A.query({ type: 'goal.get', ref: f.goalRef('goal:one') }));
        no(await f.plan('goal:one', 'plan:bad-members', { members: ['A', 'C'] }));
        yes(await f.plan('goal:one'));
        const planRef = { runId: f.runId, planId: 'plan:one' };
        const expectedRevision = yes(await f.local.A.query({ type: 'plan.get', ref: planRef })).revision;
        const error = no(await f.remote.A.command({ commandId: f.next(), type: 'plan.revise', ref: planRef, expectedRevision, payload: { goalId: 'goal:two', tasks: [] } }));
        assert.equal(error.code, 'GOAL_BINDING_MISMATCH');
        yes(await f.remote.A.command({ commandId: f.next(), type: 'plan.revise', ref: planRef, expectedRevision, payload: { goalId: 'goal:one', objective: 'new model plan', tasks: [] } }));
        assert.deepEqual(yes(await f.local.A.query({ type: 'goal.get', ref: f.goalRef('goal:one') })).contract, before.contract);
        assert.equal(yes(await f.local.A.query({ type: 'plan.get', ref: planRef })).goalId, 'goal:one');
    } finally { f.close(); }
});

await check('Local goal-linked plan creation and RPC replay share one canonical command receipt', async () => {
    const f = fixture();
    try {
        f.open(f.contract());
        const request = { commandId: f.next(), type: 'plan.create', ref: { runId: f.runId, planId: 'plan:replayed' }, payload: { id: 'plan:replayed', goalId: 'goal:root', objective: 'same goal command on both ports', members: ['A', 'B'], tasks: [] } };
        const created = await f.local.A.command(request);
        yes(created);
        const replayed = await f.remote.A.command(structuredClone(request));
        yes(replayed);
        assert.deepEqual(replayed, created, 'RPC canonicalization changed the identity of the same accepted command');
        assert.equal(yes(await f.local.A.query({ type: 'plan.list', ref: { runId: f.runId } })).length, 1);
    } finally { f.close(); }
});

await check('contradictory plan GoalRefs are rejected before any plan or task is inserted', async () => {
    const f = fixture();
    try {
        f.open(f.contract('goal:one'));
        f.open(f.contract('goal:two'));
        for (const [index, port] of [f.local.A, f.remote.A].entries()) {
            const planId = `plan:contradictory:${index}`;
            no(await port.command({ commandId: f.next(), type: 'plan.create', ref: { runId: f.runId, planId, goalId: 'goal:two' }, payload: { id: planId, goalId: 'goal:one', objective: 'contradictory root association', members: ['A'], tasks: [{ id: 'task:no-partial', objective: 'must not be created', assignee: 'A', acceptance: [{ id: 'health', type: 'health', subject: 'A', min: 1, dimension: 'overworld' }] }] } }));
        }
        assert.equal(yes(await f.local.A.query({ type: 'plan.list', ref: { runId: f.runId } })).length, 0);
        assert.equal(f.authority.snapshot().tasks.length, 0);
    } finally { f.close(); }
});

await check('goal-linked model task predicates reject boolean/code instead of creating an alternate proof route', async () => {
    const f = fixture();
    try {
        f.open(f.contract());
        for (const [field, condition] of [['acceptance', true], ['preconditions', { type: 'code', code: 'return true' }], ['holds', false]]) {
            no(await f.plan('goal:root', `plan:invalid:${field}`, { tasks: [{ id: 'task:invalid', objective: 'invalid predicate', assignee: 'A', acceptance: [{ id: 'valid', type: 'health', subject: 'A', min: 1, dimension: 'overworld' }], [field]: [condition] }] }));
        }
        assert.equal(yes(await f.local.A.query({ type: 'plan.list', ref: { runId: f.runId } })).length, 0);
    } finally { f.close(); }
});

await check('task proof and same-name tasks stay scoped to their immutable plan goal', async () => {
    const f = fixture();
    try {
        f.open(f.contract('goal:one'));
        f.open(f.contract('goal:two'));
        const one = await f.ready('goal:one', 'plan:one'), two = await f.ready('goal:two', 'plan:two');
        const wrong = { ...one.ref, goalId: 'goal:two' };
        for (const port of [f.local.A, f.remote.A]) no(await port.query({ type: 'task.get', ref: wrong }));
        no(await f.remote.A.command({ commandId: f.next(), type: 'action.admit', ref: wrong, payload: { actionId: 'action:wrong-goal', intentId: 'intent:wrong-goal', leaseId: one.lease.id, fence: one.lease.fence, runtimeGeneration: 1, owner: 'B' } }));
        assert.equal(yes(await f.local.A.query({ type: 'task.get', ref: one.ref })).planId, 'plan:one');
        assert.equal(yes(await f.local.A.query({ type: 'task.get', ref: two.ref })).planId, 'plan:two');
        assert.equal(f.authority.snapshot().actions.length, 0);
        const bound = yes(await f.remote.A.command({ commandId: f.next(), type: 'action.admit', ref: { ...one.ref, goalId: 'goal:one' }, payload: { actionId: 'action:bound-actor', intentId: 'intent:bound-actor', leaseId: one.lease.id, fence: one.lease.fence, runtimeGeneration: 1, owner: 'B', actorId: 'B' } }));
        assert.equal(bound.agentId, 'A');
    } finally { f.close(); }
});

await check('a weak model subtask can pass while the immutable root still fails', async () => {
    const f = fixture();
    try {
        f.open(f.contract('goal:root', { acceptance: [{ id: 'root-health', type: 'health', subject: 'A', min: 18, dimension: 'overworld' }] }));
        const { ref, lease } = await f.ready('goal:root');
        f.worlds.A.health = 5;
        const taskVerdict = yes(await f.remote.A.command({ commandId: f.next(), type: 'task.verify', ref, payload: { leaseId: lease.id, fence: lease.fence } }));
        assert.equal(taskVerdict.result.verified, true, JSON.stringify(taskVerdict));
        const rootVerdict = yes(await f.remote.A.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:root'), payload: {} }));
        assert.equal(rootVerdict.verified, false, 'model Task acceptance replaced the root acceptance');
        f.worlds.A.health = 20;
        assert.equal(yes(await f.remote.A.command({ commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:root'), payload: {} })).verified, true);
    } finally { f.close(); }
});

await check('a real controller cannot omit goalId to claim or execute another root task', async () => {
    const f = fixture();
    let bootstrap, controller;
    try {
        const { UnifiedGoalController } = await import('../../src/mct/runtime/unified-goal-controller.js');
        f.open(f.contract('goal:current'));
        f.open(f.contract('goal:external'));
        const external = await f.ready('goal:external', 'plan:external');
        let requests = 0, sdkEffects = 0;
        bootstrap = new ProductionBootstrap({ agentId: 'A', runId: f.runId, coordinationAuthority: f.authority, worldEvidencePort: f.readers.A, now: () => f.now, worldAdapter: worldFixture({ runId: f.runId, agentId: 'A', now: () => f.now }), autoObserveWorld: false, drivers: { wait: async () => { sdkEffects++; return { waited: true }; } }, modelProvider: { async generate(request) {
            const choice = requests === 0
                ? { kind: 'coordination', input: { type: 'task.claim', ref: { planId: external.ref.planId, taskId: external.ref.taskId }, payload: { ttlMs: 10000 } } }
                : requests === 1
                    ? { kind: 'wait', taskRef: { planId: external.ref.planId, taskId: external.ref.taskId }, input: { durationMs: 1, timeoutMs: 1000 } }
                    : { kind: 'stop', input: { reason: 'cross-root attempts inspected' } };
            requests++;
            return { output: JSON.stringify({ intentId: request.context.intentId, choice }), usage: { totalTokens: 1 } };
        } } });
        bootstrap.start();
        controller = new UnifiedGoalController({ bootstrap, goalId: 'goal:current', now: () => f.now, maxDecisions: 4 });
        const result = await controller.run('goal:current');
        assert.equal(result.status, 'stopped', JSON.stringify(result));
        assert.equal(requests, 3, 'controller did not exercise both rejected cross-root operations');
        assert.equal(sdkEffects, 0, 'another root task crossed the physical execution boundary');
        const after = yes(await f.local.A.query({ type: 'task.get', ref: external.ref }));
        assert.equal(after.lease?.id, external.lease.id, 'foreign root lease was adopted then released by controller cleanup');
        assert.equal(after.lease?.owner, 'A');
        assert.equal(f.authority.snapshot().actions.length, 0);
    } finally { await controller?.stop('goal_test_cleanup'); await bootstrap?.dispose(); f.close(); }
});

await check('existing HTTP RPC serializes the same root record and awaits its real verification', async () => {
    const f = fixture();
    let socket;
    const network = new MctSocketIoHost({ transport: f.host });
    try {
        const root = f.open(f.contract());
        const address = await network.listen(), url = `http://${address.host}:${address.port}`;
        const response = await fetch(`${url}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: f.sessions.A, type: 'goal.get', ref: f.goalRef('goal:root') }) });
        assert.equal(response.status, 200);
        assert.deepEqual(yes(await response.json()), root);
        const connected = new Promise((resolve, reject) => {
            socket = io(url, { auth: { agentId: 'B', credential: 'credential:B' }, transports: ['websocket'], reconnection: false });
            socket.once('transport.connected', resolve);
            socket.once('connect_error', reject);
        });
        await connected;
        const verified = new Promise(resolve => { socket.once('rpc.result', resolve); socket.emit('rpc', { commandId: f.next(), type: 'goal.verify', ref: f.goalRef('goal:root'), payload: {} }); });
        assert.equal(yes(await verified).verified, true);
        assert.equal(yes(await f.local.A.query({ type: 'goal.get', ref: f.goalRef('goal:root') })).lastVerification.verified, true);
    } finally { socket?.disconnect(); await network.close('goal_network_fixture_complete'); }
});

const failures = results.filter(result => !result.ok);
console.log(JSON.stringify({ ok: failures.length === 0, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failures.length, failed: failures.length, results }, null, 2));
if (failures.length) process.exitCode = 1;
