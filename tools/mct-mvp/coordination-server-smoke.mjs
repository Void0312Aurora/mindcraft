import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { createMindServer, registerAgent } from '../../src/mindcraft/mindserver.js';

const server = createMindServer(false, 0);
await new Promise(resolve => server.once('listening', resolve));
const port = server.address().port;
registerAgent({ profile: { name: 'Coord_A' } }, 0);
registerAgent({ profile: { name: 'Coord_B' } }, 0);
const sockets = [io(`http://127.0.0.1:${port}`), io(`http://127.0.0.1:${port}`)];
await Promise.all(sockets.map(socket => new Promise(resolve => socket.once('connect', resolve))));
for (const [socket, name] of sockets.map((socket, i) => [socket, `Coord_${String.fromCharCode(65 + i)}`])) {
    socket.emit('login-agent', name);
    await new Promise(resolve => setTimeout(resolve, 10));
}
const rpc = (socket, event, payload) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timeout`)), 3000);
    socket.emit(event, payload, result => { clearTimeout(timer); resolve(result); });
});
let checks = 0;
const check = async (name, fn) => { await fn(); checks++; console.log('PASS', name); };
try {
    const created = await rpc(sockets[0], 'coordination-create-task', {
        id: 'coord-task-1', objective: 'Collect evidence', acceptance: [{ type: 'inventory', key: 'count', min: 2 }],
    });
    assert.equal(created.ok, true);
    await check('authenticated socket creates a coordination task', async () => assert.equal(created.result.state, 'draft'));
    await check('task becomes ready through socket', async () => {
        const ready = await rpc(sockets[0], 'coordination-mark-ready', { id: 'coord-task-1', expectedRevision: created.result.revision });
        assert.equal(ready.result.state, 'ready');
    });
    const claim = await rpc(sockets[1], 'coordination-claim-task', { id: 'coord-task-1' });
    assert.equal(claim.ok, true);
    const lease = claim.result.lease;
    const start = await rpc(sockets[1], 'coordination-start-task', { id: 'coord-task-1', leaseId: lease.id, actionId: 'action-1' });
    assert.equal(start.result.state, 'running');
    await check('claim and start bind the current agent lease', async () => assert.equal(start.result.assignee, 'Coord_B'));
    const beat = await rpc(sockets[1], 'coordination-heartbeat', { id: 'coord-task-1', leaseId: lease.id, actionId: 'action-1', expectedRevision: start.result.revision });
    assert.equal(beat.ok, true);
    await check('heartbeat is acknowledged', async () => assert.equal(beat.result.action.heartbeatCount, 1));
    const evidence = await rpc(sockets[1], 'coordination-verify-task', {
        id: 'coord-task-1', leaseId: lease.id, actionId: 'action-1',
        evidence: [{ type: 'inventory', data: { count: 2 } }], expectedRevision: beat.result.revision,
    });
    await check('evidence verifies and releases the task', async () => assert.equal(evidence.result.task.state, 'verified'));
    const barrier = await rpc(sockets[0], 'coordination-create-barrier', { id: 'coord-barrier', type: 'all_of', members: ['Coord_A', 'Coord_B'] });
    assert.equal(barrier.result.state, 'waiting');
    const signal = await rpc(sockets[1], 'coordination-signal-barrier', { id: 'coord-barrier' });
    assert.equal(signal.result.state, 'waiting');
    const final = await rpc(sockets[0], 'coordination-signal-barrier', { id: 'coord-barrier', expectedRevision: signal.result.revision });
    await check('all-of barrier releases after both socket members signal', async () => assert.equal(final.result.state, 'released'));
    const state = await rpc(sockets[0], 'coordination-state', {});
    await check('state endpoint returns tasks, barriers and events', async () => {
        assert.equal(state.tasks.length, 1); assert.equal(state.barriers.length, 1); assert.ok(state.events.length >= 10);
    });
    const outsider = io(`http://127.0.0.1:${port}`);
    await new Promise(resolve => outsider.once('connect', resolve));
    const denied = await rpc(outsider, 'coordination-state', {});
    await check('anonymous socket cannot read coordination state', async () => assert.match(denied.error, /Log in/));
    outsider.close();
    console.log(JSON.stringify({ ok: true, checks }));
} finally {
    for (const socket of sockets) socket.close();
    server.close();
}
