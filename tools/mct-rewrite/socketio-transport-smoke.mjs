import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort } from '../../src/mct/coordination/port.js';

const runId = 'run:socket-smoke';
const authority = new CoordinationAuthorityService({ runId, members: ['A', 'B'] });
const localA = new LocalCoordinationPort({ authority, identity: { actorId: 'A', kind: 'agent', roles: ['agent'] } });
authority.registerVerifier({ serviceId: 'socket-verifier', agentIds: ['A'], source: 'socket-server-fixture' });
let operation = 0;
const next = () => `socket-command:${++operation}`;
const checks = [];
const check = name => checks.push(name);
const succeed = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const sockets = [];

for (const opaqueId of ['_starts-underscore', '-starts-dash', '5starts-digit']) {
    const fixtureAuthority = new CoordinationAuthorityService({ runId: 'run:opaque-socket-fixture', members: ['A'] });
    const adapter = new MctSocketIoHost({ transportOptions: { runId: 'run:opaque-socket-fixture', authority: fixtureAuthority, members: ['A'] } });
    try {
        succeed(adapter.transport.start());
        const replies = [];
        await adapter._connectSocket({ id: opaqueId, handshake: { auth: { agentId: 'A' } }, emit: (type, value) => replies.push({ type, value }), on() {}, disconnect() {} });
        const connected = replies.find(item => item.type === 'transport.connected');
        assert.ok(connected, `opaque Socket.IO id ${opaqueId} must become a valid domain connection ID`);
        assert.equal(connected.value.session.connectionId, `socket:${opaqueId}`);
    } finally { await adapter.close('opaque_fixture_complete'); }
}
check('opaque Socket.IO identifiers remain supported');

// A deferred facade is deliberately not a coordinator: all storage and behavior
// remain in the same real service. It proves each network layer awaits results.
const deferred = {
    runId,
    async command(request, identity) { await new Promise(resolve => setImmediate(resolve)); return await authority.command(request, identity); },
    async query(request, identity) { await new Promise(resolve => setImmediate(resolve)); return await authority.query(request, identity); },
    subscribe: listener => authority.subscribe(listener),
};
const host = new MctSocketIoHost({ transportOptions: {
    runId, authority: deferred,
    members: [{ agentId: 'A', credential: 'a' }, { agentId: 'B', credential: 'b' }],
    services: [{ serviceId: 'socket-verifier', roles: ['verifier'], credential: 'verifier-token' }, { serviceId: 'socket-observer', roles: ['observer'], credential: 'observer-token' }],
} });
const exchange = (socket, event, resultEvent, input) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(resultEvent, onResult); reject(new Error(`${event} response timeout`)); }, 5000);
    const onResult = value => { clearTimeout(timer); resolve(value); };
    socket.once(resultEvent, onResult);
    socket.emit(event, input);
});
const connect = url => ({ agentId, credential }) => new Promise((resolve, reject) => {
    const socket = io(url, { auth: { agentId, credential, metadata: { actorId: 'other', roles: ['verifier'] } }, transports: ['websocket'], reconnection: false });
    sockets.push(socket);
    const timer = setTimeout(() => { socket.disconnect(); reject(new Error('transport connection timeout')); }, 5000);
    socket.once('transport.connected', value => { clearTimeout(timer); resolve({ socket, value }); });
    socket.once('transport.error', value => { clearTimeout(timer); reject(new Error(JSON.stringify(value))); });
    socket.once('connect_error', error => { clearTimeout(timer); reject(error); });
});

try {
    const address = await host.listen();
    const url = `http://${address.host}:${address.port}`;
    const post = async (path, body) => { const response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: response.status, value: await response.json() }; };
    const a = await connect(url)({ agentId: 'A', credential: 'a' });
    const b = await connect(url)({ agentId: 'B', credential: 'b' });
    assert.equal(a.value.session.agentId, 'A');
    assert.equal(b.value.session.agentId, 'B');
    check('registered session credentials bind network actors');
    const sessionId = a.value.session.sessionId;
    const ref = { runId, planId: 'plan:socket', taskId: 'task:socket' };
    const localCreated = succeed(await localA.command({ commandId: next(), type: 'plan.create', ref: { runId, planId: ref.planId }, payload: { id: ref.planId, objective: 'network and local share state', members: ['A'], tasks: [{ id: ref.taskId, objective: 'confirm world fixture', assignee: 'A', acceptance: [{ type: 'world_state', match: { ready: true } }] }] } }));
    const remoteRead = succeed(await exchange(a.socket, 'rpc', 'rpc.result', { type: 'plan.get', ref: { runId, planId: ref.planId } }));
    assert.deepEqual(remoteRead, localCreated);
    assert.ok(remoteRead.tasks);
    check('socket query awaits deferred port and sees local creation');
    const rpc = async (type, taskRef = ref, payload = {}, expectedRevision) => succeed(await exchange(a.socket, 'rpc', 'rpc.result', { requestId: next(), type, ref: taskRef, payload, expectedRevision }));
    const httpRpc = async request => (await post('/rpc', { sessionId, ...request })).value;
    succeed(await httpRpc({ requestId: next(), type: 'plan.commit', ref: { runId, planId: ref.planId }, expectedRevision: remoteRead.revision, payload: {} }));
    let task = await rpc('task.get');
    await rpc('task.commit', ref, {}, task.revision);
    task = await rpc('task.get');
    const claimRequest = { requestId: next(), type: 'task.claim', ref, expectedRevision: task.revision, payload: { ttlMs: 10000, owner: 'B', actorId: 'B' } };
    const lease = succeed(await httpRpc(claimRequest));
    assert.equal(lease.owner, 'A');
    assert.equal(succeed(await localA.query({ type: 'task.get', ref })).lease.id, lease.id);
    const sameClaim = succeed(await exchange(a.socket, 'rpc', 'rpc.result', claimRequest));
    assert.deepEqual(sameClaim, lease);
    check('HTTP command and socket retry share authoritative receipt and identity');
    task = await rpc('task.get');
    await rpc('task.start', ref, { leaseId: lease.id, fence: lease.fence }, task.revision);
    const spoof = await exchange(a.socket, 'rpc', 'rpc.result', { requestId: next(), method: 'coordination-verify-task', params: { planId: ref.planId, taskId: ref.taskId } });
    assert.equal(spoof.ok, false);
    const wrongRef = await httpRpc({ requestId: next(), type: 'task.verify', ref: { ...ref, runId: 'run:other' }, payload: { leaseId: lease.id, fence: lease.fence } });
    assert.equal(wrongRef.ok, false);
    check('HTTP/socket reject legacy aliases and wrong-run TaskRefs');
    const recordedResponse = await post('/evidence', { serviceId: 'socket-verifier', credential: 'verifier-token', requestId: next(), ref, evidence: [{ id: 'evidence:socket', observedAt: Date.now(), confidence: 1, complete: true, snapshotId: 'snapshot:socket', payload: { ready: true, dimension: 'overworld' } }] });
    assert.equal(recordedResponse.status, 200);
    const recorded = succeed(recordedResponse.value);
    assert.equal(recorded.evidence[0].source, 'socket-server-fixture');
    assert.equal(recorded.evidence[0].independent, true);
    const verified = await rpc('task.verify', ref, { leaseId: lease.id, fence: lease.fence, evidenceIds: recorded.evidence.map(item => item.id) });
    assert.equal(verified.result.verified, true, JSON.stringify(verified.result));
    assert.equal(succeed(await localA.query({ type: 'task.get', ref })).status, 'verified');
    const observerEvidence = await post('/evidence', { serviceId: 'socket-observer', credential: 'observer-token', requestId: next(), ref, evidence: [{ id: 'evidence:observer' }], roles: ['verifier'] });
    assert.equal(observerEvidence.status, 400);
    assert.equal(observerEvidence.value.error.code, 'FORBIDDEN');
    check('HTTP evidence producer identity reaches the same verification chain');

    const messageRequest = { requestId: next(), message: { id: 'message:socket:one', recipientIds: ['B'], senderId: 'B', body: { kind: 'report', data: { ready: true } }, taskRefs: [ref] } };
    const message = succeed(await exchange(a.socket, 'message', 'message.result', messageRequest));
    assert.equal(message.senderId, 'A');
    assert.equal(message.delivery, undefined);
    assert.deepEqual(message.acknowledgements, {});
    const inbox = succeed(await exchange(b.socket, 'inbox', 'inbox.result', { filter: { afterSequence: 0 } }));
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].id, message.id);
    assert.deepEqual(inbox[0].taskRefs, [ref]);
    assert.deepEqual(inbox[0].acknowledgements, {});
    check('socket message remains stored until explicit recipient acknowledgement');
    const received = succeed(await exchange(b.socket, 'inbox.ack', 'inbox.ack.result', { requestId: next(), payload: { messageId: message.id, stage: 'received' } }));
    assert.equal(received.acknowledgements.B.stage, 'received');
    b.socket.disconnect();
    const b2 = await connect(url)({ agentId: 'B', credential: 'b' });
    const reconnectedInbox = succeed((await post('/inbox', { sessionId: b2.value.session.sessionId, filter: { afterSequence: 0 } })).value);
    assert.equal(reconnectedInbox[0].acknowledgements.B.stage, 'received');
    const consumed = succeed((await post('/inbox/ack', { sessionId: b2.value.session.sessionId, requestId: next(), payload: { messageId: message.id, stage: 'consumed' } })).value);
    assert.equal(consumed.acknowledgements.B.stage, 'consumed');
    check('inbox pull and received/consumed ACK work across socket reconnect and HTTP');
    // Query receipt with explicit filter; no alternate command IDs are generated.
    const status = succeed(await exchange(a.socket, 'rpc', 'rpc.result', { type: 'command.status', filter: { commandId: claimRequest.requestId } }));
    assert.equal(status.state, 'completed');
    assert.deepEqual(status.result.value, lease);
    const snapshot = await exchange(a.socket, 'snapshot', 'snapshot.result', {});
    assert.equal(snapshot.run_id, runId);
    assert.ok(snapshot.events.some(event => event.type === 'message.stored'));
    assert.ok(snapshot.events.some(event => event.type === 'verification.completed'));
    const health = await fetch(`${url}/health`).then(response => response.json());
    assert.equal(health.run.status, 'running');
    check('read-only event snapshots and health remain available');
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, port: address.port, checks: checks.length, scenarios: checks, eventSequence: snapshot.sequence }));
} finally {
    for (const socket of sockets) socket.disconnect();
    await host.close('socket_smoke_complete');
}
