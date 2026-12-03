import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { createMindServer, registerAgent } from '../../src/mindcraft/mindserver.js';

process.env.MCT_COORDINATION_VERIFIER_TOKEN = 'smoke-token';
const name = 'Verifier_A';
registerAgent({ profile: { name } }, 0);
const server = createMindServer(false, 0);
const rpc = (socket, event, payload) => new Promise((resolve, reject) => {
    socket.emit(event, payload, result => result?.error ? reject(new Error(result.error)) : resolve(result));
});
let socket;
try {
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    socket = io(`http://127.0.0.1:${port}`, { reconnection: false });
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
    socket.emit('login-agent', name);
    await new Promise(resolve => setTimeout(resolve, 50));
    const task = (await rpc(socket, 'coordination-create-task', {
        id: 'http-evidence-task', objective: 'Verify world evidence over HTTP',
        acceptance: [{ type: 'world_state', match: { task_id: 'http-evidence-task', verified: true } }],
    })).result;
    const ready = (await rpc(socket, 'coordination-mark-ready', { id: task.id, expectedRevision: task.revision })).result;
    const claimed = (await rpc(socket, 'coordination-claim-task', { id: ready.id, expectedRevision: ready.revision })).result;
    const started = (await rpc(socket, 'coordination-start-task', { id: claimed.id, leaseId: claimed.lease.id, expectedRevision: claimed.revision })).result;
    const headers = { 'x-mct-coordination-token': 'smoke-token', 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${port}/mct/coordination`;
    const state = await (await fetch(`${base}/state`, { headers })).json();
    assert.equal(state.tasks.find(item => item.id === task.id).state, 'running');
    const evidence = await (await fetch(`${base}/evidence`, {
        method: 'POST', headers,
        body: JSON.stringify({ taskId: task.id, expectedRevision: started.revision, verify: true, evidence: [{ type: 'world_state', data: { task_id: task.id, verified: true } }] }),
    })).json();
    assert.equal(evidence.recorded.verified, false);
    assert.equal(evidence.verified.verified, true);
    console.log('PASS HTTP verifier records world evidence and closes task');
    console.log(JSON.stringify({ ok: true, checks: 1, taskId: task.id }));
} finally {
    socket?.close();
    await new Promise(resolve => server.close(() => resolve()));
}
