import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { createMindServer, registerAgent, getPlanBook } from '../../src/mindcraft/mindserver.js';

const names = ['Adapter_A', 'Adapter_B'];
const rpc = (socket, event, payload = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timed out`)), 10000);
    socket.emit(event, payload, result => {
        clearTimeout(timer);
        if (result?.error) reject(new Error(`${event}: ${result.error}`));
        else resolve(result);
    });
});
const login = socket => new Promise((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
});

for (const name of names) registerAgent({ profile: { name } }, 0);
const server = createMindServer(false, 0);
const sockets = [];
try {
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    sockets.push(...names.map(() => io(`http://127.0.0.1:${port}`, { reconnection: false })));
    await Promise.all(sockets.map(login));
    sockets.forEach((socket, index) => socket.emit('login-agent', names[index]));
    await new Promise(resolve => setTimeout(resolve, 100));

    let plan = (await rpc(sockets[0], 'create-plan', {
        objective: 'Mirror a plan task and require world evidence',
        tasks: ['collect wood', 'deliver wood'],
        meeting: 'area(1,3,3)',
        meet_after_seconds: 120,
    })).plan;
    plan = (await rpc(sockets[0], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'claim', task_id: 'task-1', reason: 'I will collect wood',
    })).plan;
    plan = (await rpc(sockets[1], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'claim', task_id: 'task-2', reason: 'I will deliver wood',
    })).plan;
    const voteResult = await rpc(sockets[0], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'submit', reason: 'All tasks are covered',
    });
    const voteId = voteResult.vote.id;
    await rpc(sockets[0], 'cast-vote', { id: voteId, choice: 'yes', reason: 'accept' });
    await rpc(sockets[1], 'cast-vote', { id: voteId, choice: 'yes', reason: 'accept' });

    plan = getPlanBook().get(plan.id);
    let state = await rpc(sockets[0], 'coordination-state');
    const mirrored = state.tasks.filter(task => task.metadata?.plan_id === plan.id
        && task.metadata?.revision === plan.revision);
    assert.equal(mirrored.length, 2);
    assert.deepEqual(mirrored.map(task => task.state), ['assigned', 'assigned']);
    assert.deepEqual(mirrored.map(task => task.lease.owner), names);
    assert.equal(mirrored[0].acceptance[0].type, 'world_state');
    console.log('PASS approved PlanBook tasks mirror to assigned coordination leases');

    plan = (await rpc(sockets[0], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'done', task_id: 'task-1', reason: 'I collected wood',
    })).plan;
    state = await rpc(sockets[0], 'coordination-state');
    const reported = state.tasks.find(task => task.id === `plan-${plan.id.split('-')[1]}.r${plan.revision}:task-1`)
        || state.tasks.find(task => task.metadata?.plan_id === plan.id && task.metadata?.task_id === 'task-1' && task.metadata?.revision === plan.revision);
    assert.ok(reported);
    assert.equal(reported.state, 'assigned');
    assert.equal(reported.evidence[0].type, 'plan_report');
    console.log('PASS !plan done is recorded as pending evidence, not verified');

    const recorded = await rpc(sockets[0], 'coordination-record-evidence', {
        id: reported.id,
        expectedRevision: reported.revision,
        evidence: [{ type: 'world_state', data: { task_id: reported.id, verified: true } }],
    });
    assert.equal(recorded.result.recorded, true);
    assert.equal(recorded.result.verified, false);
    const verified = await rpc(sockets[0], 'coordination-verify-task', {
        id: reported.id,
        leaseId: reported.lease.id,
        expectedRevision: recorded.result.task.revision,
        evidence: [],
    });
    assert.equal(verified.result.verified, true);
    assert.equal(verified.result.task.state, 'verified');
    console.log('PASS world evidence closes the mirrored task through the socket API');
    console.log(JSON.stringify({ ok: true, checks: 3, taskId: reported.id }));
} finally {
    getPlanBook().stop();
    for (const socket of sockets) socket.close();
    await new Promise(resolve => server.close(() => resolve()));
}
