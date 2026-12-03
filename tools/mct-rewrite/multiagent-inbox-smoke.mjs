import assert from 'node:assert/strict';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort, RemoteCoordinationPort } from '../../src/mct/coordination/port.js';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { worldFixture } from './coordination-fixture.mjs';

// Real Authority/Port integration. No substitute inbox, coordinator or controller.
const results = [];
const check = async (name, operation) => {
    let timer;
    try { await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scenario condition-wait exceeded 5000ms')), 5000); })]); results.push({ name, ok: true }); }
    catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); }
    finally { clearTimeout(timer); }
};
const yes = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
const no = result => { assert.equal(result?.ok, false, JSON.stringify(result)); return result.error; };
let fixtures = 0;
function fixture() {
    const runId = `run:multiagent-inbox:${++fixtures}`;
    const authority = new CoordinationAuthorityService({ runId, members: ['A', 'B', 'C'] });
    const host = new MctTransportHost({ runId, authority, members: ['A', 'B', 'C'].map(agentId => ({ agentId, credential: `credential:${agentId}` })) });
    yes(host.start());
    const sessions = {}, local = {}, remote = {};
    let commands = 0;
    const next = () => `command:${++commands}`;
    const connect = actor => {
        sessions[actor] = yes(host.connect({ agentId: actor, credential: `credential:${actor}`, connectionId: `connection:${actor}:${next()}` })).session.sessionId;
        remote[actor] = new RemoteCoordinationPort({ request: request => host.rpc({ ...request, sessionId: sessions[actor] }) });
        return sessions[actor];
    };
    for (const actor of ['A', 'B', 'C']) { local[actor] = new LocalCoordinationPort({ authority, identity: { actorId: actor, kind: 'agent', roles: ['agent'] } }); connect(actor); }
    const send = async (id, recipientIds = ['B', 'C'], extra = {}) => yes(await remote.A.command({ commandId: next(), type: 'message.send', payload: { message: { id, recipientIds, channel: 'direct', body: { kind: 'coordination', text: `context:${id}` }, ...extra } } }));
    const inbox = async (actor, port = remote[actor]) => yes(await port.query({ type: 'message.inbox', filter: { afterSequence: 0, limit: 64 } }));
    const ack = (actor, messageId, stage, port = remote[actor], extra = {}) => port.command({ commandId: next(), type: 'message.ack', payload: { messageId, stage, ...extra } });
    return { authority, host, runId, sessions, local, remote, next, connect, send, inbox, ack, close: () => host.stop('inbox_fixture_complete') };
}

await check('multi-recipient messages bind the sender and do not fake delivery on connection', async () => {
    const f = fixture();
    try {
        const message = await f.send('message:multi', ['B', 'C'], { senderId: 'C', acknowledgements: { B: { stage: 'consumed' } }, delivery: 'delivered', sentAt: 1 });
        assert.equal(message.senderId, 'A');
        assert.deepEqual(message.acknowledgements, {});
        assert.notEqual(message.delivery, 'delivered');
        assert.equal((await f.inbox('A')).length, 0);
        assert.equal((await f.inbox('B'))[0].id, message.id);
        assert.equal((await f.inbox('C'))[0].id, message.id);
        assert.deepEqual((await f.inbox('B'))[0].acknowledgements, {});
    } finally { f.close(); }
});

await check('each recipient owns its received/consumed ACK independently across Local and RPC', async () => {
    const f = fixture();
    try {
        const message = await f.send('message:per-actor');
        no(await f.ack('A', message.id, 'consumed'));
        yes(await f.ack('B', message.id, 'received', f.local.B, { actorId: 'C', recipientId: 'C', owner: 'C' }));
        let visible = (await f.inbox('C'))[0];
        assert.equal(visible.acknowledgements.B.stage, 'received');
        assert.equal(visible.acknowledgements.C, undefined);
        yes(await f.ack('C', message.id, 'consumed'));
        visible = (await f.inbox('B', f.local.B))[0];
        assert.equal(visible.acknowledgements.B.stage, 'received');
        assert.equal(visible.acknowledgements.C.stage, 'consumed');
        yes(await f.ack('B', message.id, 'consumed'));
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'consumed');
    } finally { f.close(); }
});

await check('a late received ACK never regresses an already consumed recipient', async () => {
    const f = fixture();
    try {
        const message = await f.send('message:monotonic');
        yes(await f.ack('B', message.id, 'received'));
        yes(await f.ack('B', message.id, 'consumed'));
        await f.ack('B', message.id, 'received', f.local.B);
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'consumed');
        assert.equal((await f.inbox('C'))[0].acknowledgements.C, undefined);
    } finally { f.close(); }
});

await check('reconnecting preserves inbox truth and invalidates the disconnected session', async () => {
    const f = fixture();
    try {
        const message = await f.send('message:reconnect');
        yes(await f.ack('B', message.id, 'received'));
        const previousSession = f.sessions.B;
        yes(f.host.disconnect(previousSession, 'test_reconnect'));
        f.connect('B');
        no(await f.host.rpc({ sessionId: previousSession, commandId: f.next(), type: 'message.ack', payload: { messageId: message.id, stage: 'consumed' } }));
        const restored = (await f.inbox('B'))[0];
        assert.equal(restored.acknowledgements.B.stage, 'received');
        assert.equal(restored.acknowledgements.C, undefined);
        yes(await f.ack('B', message.id, 'consumed'));
        assert.equal((await f.inbox('B', f.local.B))[0].acknowledgements.B.stage, 'consumed');
    } finally { f.close(); }
});

await check('concurrent duplicate ACKs share one authoritative command receipt', async () => {
    const f = fixture();
    try {
        const message = await f.send('message:idempotent');
        const command = { commandId: f.next(), type: 'message.ack', payload: { messageId: message.id, stage: 'received' } };
        const [rpc, local] = await Promise.all([f.remote.B.command(command), f.local.B.command(structuredClone(command))]);
        assert.deepEqual(rpc, local);
        yes(rpc);
        const events = yes(await f.local.B.query({ type: 'events', filter: { afterSequence: 0, limit: 256 } }));
        assert.equal(events.filter(event => event.type === 'message.received' && event.payload.messageId === message.id && event.payload.recipientId === 'B').length, 1);
        no(await f.remote.B.command({ ...command, payload: { ...command.payload, stage: 'consumed' } }));
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'received');
    } finally { f.close(); }
});

await check('message TaskRefs retain run/plan/task and wrong-run/incomplete references are rejected atomically', async () => {
    const f = fixture();
    try {
        const ref = { runId: f.runId, planId: 'plan:message', taskId: 'task:message' };
        yes(await f.local.A.command({ commandId: f.next(), type: 'plan.create', ref: { runId: f.runId, planId: ref.planId }, payload: { id: ref.planId, objective: 'inbox task linking', members: ['A', 'B'], tasks: [{ id: ref.taskId, objective: 'referenced task', assignee: 'A', acceptance: [] }] } }));
        const message = await f.send('message:task-ref', ['B'], { taskRefs: [ref] });
        assert.deepEqual(message.taskRefs, [ref]);
        assert.deepEqual((await f.inbox('B'))[0].taskRefs, [ref]);
        for (const badRef of [{ ...ref, runId: 'run:foreign' }, { runId: f.runId, taskId: ref.taskId }, { ...ref, planId: 'plan:missing' }]) {
            const result = await f.remote.A.command({ commandId: f.next(), type: 'message.send', payload: { message: { id: `message:bad:${f.next()}`, recipientIds: ['B'], body: { text: 'bad reference' }, taskRefs: [badRef] } } });
            no(result);
        }
        assert.equal((await f.inbox('B')).length, 1, 'invalid message references were partially stored');
    } finally { f.close(); }
});

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

await check('controller includes received messages in the real provider request and consumes only after acceptance', async () => {
    const f = fixture();
    let bootstrap, controller;
    const entered = deferred(), release = deferred();
    try {
        const { UnifiedGoalController } = await import('../../src/mct/runtime/unified-goal-controller.js');
        assert.equal(typeof f.authority.openGoal, 'function');
        const goal = { id: 'goal:consume', objective: 'collect stone after reading team context', participants: ['A', 'B'], acceptance: [{ id: 'inventory', type: 'inventory', subject: 'B', item: 'stone', min: 2, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 };
        f.authority.openGoal(goal);
        const message = await f.send('message:controller-success', ['B', 'C']);
        let requests = 0;
        bootstrap = new ProductionBootstrap({ agentId: 'B', runId: f.runId, coordinationAuthority: f.authority, worldAdapter: worldFixture({ runId: f.runId, agentId: 'B' }), autoObserveWorld: false, drivers: { wait: async () => ({ waited: true }) }, modelProvider: { async generate(request) {
            requests++;
            assert.equal(request.kind, 'decision');
            assert.ok(request.context.inbox.some(item => item.id === message.id), 'received message never entered the provider request');
            const visible = (await f.inbox('B'))[0];
            assert.equal(visible.acknowledgements.B.stage, 'received');
            assert.equal(visible.acknowledgements.C, undefined);
            entered.resolve();
            await release.promise;
            return { output: JSON.stringify({ intentId: request.context.intentId, choice: { kind: 'stop', input: { reason: 'inbox fixture complete' } } }), usage: { totalTokens: 1 } };
        } } });
        bootstrap.start();
        controller = new UnifiedGoalController({ bootstrap, goalId: goal.id });
        const pending = controller.run(goal.id);
        await Promise.race([entered.promise, pending.then(result => { throw new Error(`controller ended before sending inbox to provider: ${JSON.stringify(result)}`); })]);
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'received', 'provider in flight was falsely marked consumed');
        release.resolve();
        await pending;
        assert.equal(requests, 1);
        const consumed = (await f.inbox('B'))[0];
        assert.equal(consumed.acknowledgements.B.stage, 'consumed');
        assert.equal(consumed.acknowledgements.C, undefined, 'one controller consumed another actor inbox');
    } finally { release.resolve(); await controller?.stop('inbox_test_cleanup'); await bootstrap?.dispose(); f.close(); }
});

await check('provider failure leaves received messages retryable after reconnect and never fakes consumption', async () => {
    const f = fixture();
    let bootstrap, failedController, retryController;
    try {
        const { UnifiedGoalController } = await import('../../src/mct/runtime/unified-goal-controller.js');
        assert.equal(typeof f.authority.openGoal, 'function');
        const goal = { id: 'goal:retry-inbox', objective: 'retry team context after provider outage', participants: ['A', 'B'], acceptance: [{ id: 'inventory', type: 'inventory', subject: 'B', item: 'stone', min: 2, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 };
        f.authority.openGoal(goal);
        const message = await f.send('message:controller-retry', ['B', 'C']);
        let providerFails = true, requests = 0;
        bootstrap = new ProductionBootstrap({ agentId: 'B', runId: f.runId, coordinationAuthority: f.authority, worldAdapter: worldFixture({ runId: f.runId, agentId: 'B' }), autoObserveWorld: false, drivers: { wait: async () => ({ waited: true }) }, modelProvider: { async generate(request) {
            requests++;
            assert.ok(request.context.inbox.some(item => item.id === message.id), 'retry request omitted the unconsumed message');
            assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'received');
            if (providerFails) throw new Error('deterministic offline provider outage');
            return { output: JSON.stringify({ intentId: request.context.intentId, choice: { kind: 'stop', input: { reason: 'retry succeeded' } } }), usage: { totalTokens: 1 } };
        } } });
        bootstrap.start();
        failedController = new UnifiedGoalController({ bootstrap, goalId: goal.id });
        const failed = await failedController.run(goal.id);
        assert.equal(failed.status, 'model_unavailable');
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'received');
        assert.equal((await f.inbox('C'))[0].acknowledgements.C, undefined);
        const previousSession = f.sessions.B;
        yes(f.host.disconnect(previousSession, 'provider_outage_reconnect'));
        f.connect('B');
        no(await f.host.rpc({ sessionId: previousSession, type: 'message.inbox' }));
        providerFails = false;
        retryController = new UnifiedGoalController({ bootstrap, goalId: goal.id });
        await retryController.run(goal.id);
        assert.equal(requests, 2);
        assert.equal((await f.inbox('B'))[0].acknowledgements.B.stage, 'consumed');
        assert.equal((await f.inbox('C'))[0].acknowledgements.C, undefined);
    } finally { await retryController?.stop('inbox_test_cleanup'); await failedController?.stop('inbox_test_cleanup'); await bootstrap?.dispose(); f.close(); }
});

await check('Gateway clipping consumes only messages really delivered to the provider, not the entire inbox', async () => {
    const f = fixture();
    let bootstrap, controller;
    try {
        const { UnifiedGoalController } = await import('../../src/mct/runtime/unified-goal-controller.js');
        f.authority.openGoal({ id: 'goal:clipped-inbox', objective: 'consume only delivered context', participants: ['A', 'B'], acceptance: [{ id: 'inventory', type: 'inventory', subject: 'B', item: 'stone', min: 2, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 });
        for (let index = 0; index < 40; index++) await f.send(`message:many:${index}`, ['B']);
        const delivered = new Set();
        bootstrap = new ProductionBootstrap({ agentId: 'B', runId: f.runId, coordinationAuthority: f.authority, worldAdapter: worldFixture({ runId: f.runId, agentId: 'B' }), autoObserveWorld: false, drivers: { wait: async () => ({}) }, modelProvider: { async generate(request) {
            assert.equal(request.context.inbox.length, 32, 'fixture did not cross the real Gateway message limit');
            for (const item of request.context.inbox) delivered.add(item.id);
            return { output: JSON.stringify({ intentId: request.context.intentId, choice: { kind: 'stop', input: { reason: 'bounded inbox processed' } } }), usage: { totalTokens: 1 } };
        } } });
        bootstrap.start();
        controller = new UnifiedGoalController({ bootstrap, goalId: 'goal:clipped-inbox', maxInboxMessages: 64 });
        await controller.run('goal:clipped-inbox');
        const messages = await f.inbox('B');
        assert.equal(messages.length, 40);
        assert.equal(delivered.size, 32);
        for (const message of messages) assert.equal(message.acknowledgements.B.stage, delivered.has(message.id) ? 'consumed' : 'received', `wrong delivery ACK for ${message.id}`);
    } finally { await controller?.stop('inbox_test_cleanup'); await bootstrap?.dispose(); f.close(); }
});

await check('a provider-visible message with clipped body is not falsely marked fully consumed', async () => {
    const f = fixture();
    let bootstrap, controller;
    try {
        const { UnifiedGoalController } = await import('../../src/mct/runtime/unified-goal-controller.js');
        f.authority.openGoal({ id: 'goal:clipped-body', objective: 'preserve unconsumed full context', participants: ['A', 'B'], acceptance: [{ id: 'inventory', type: 'inventory', subject: 'B', item: 'stone', min: 2, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000 });
        const original = 'world-context:'.repeat(500);
        const large = await f.send('message:large-body', ['B'], { body: { kind: 'coordination', text: original } });
        const short = await f.send('message:short-body', ['B']);
        let seen = false;
        bootstrap = new ProductionBootstrap({ agentId: 'B', runId: f.runId, coordinationAuthority: f.authority, worldAdapter: worldFixture({ runId: f.runId, agentId: 'B' }), autoObserveWorld: false, drivers: { wait: async () => ({}) }, modelProvider: { async generate(request) {
            const clipped = request.context.inbox.find(item => item.id === large.id);
            assert.ok(clipped);
            assert.notEqual(clipped.body.text, original, 'fixture did not cross the real Gateway string limit');
            seen = true;
            return { output: JSON.stringify({ intentId: request.context.intentId, choice: { kind: 'stop', input: { reason: 'clipped body is not full delivery' } } }), usage: { totalTokens: 1 } };
        } } });
        bootstrap.start();
        controller = new UnifiedGoalController({ bootstrap, goalId: 'goal:clipped-body' });
        await controller.run('goal:clipped-body');
        assert.equal(seen, true);
        const messages = await f.inbox('B');
        assert.equal(messages.find(item => item.id === large.id).acknowledgements.B.stage, 'received');
        assert.equal(messages.find(item => item.id === short.id).acknowledgements.B.stage, 'consumed');
    } finally { await controller?.stop('inbox_test_cleanup'); await bootstrap?.dispose(); f.close(); }
});

const failures = results.filter(result => !result.ok);
console.log(JSON.stringify({ ok: failures.length === 0, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failures.length, failed: failures.length, results }, null, 2));
if (failures.length) process.exitCode = 1;
