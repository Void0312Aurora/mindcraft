import assert from 'node:assert/strict';
import { io } from 'socket.io-client';
import { createMindServer, registerAgent, getPlanBook } from '../../src/mindcraft/mindserver.js';

const names = ['Action_A', 'Action_B'];
const rpc = (socket, event, payload = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timed out`)), 10000);
    socket.emit(event, payload, result => {
        clearTimeout(timer);
        if (result?.error) reject(new Error(`${event}: ${result.error}`));
        else resolve(result);
    });
});
const connect = socket => new Promise((resolve, reject) => {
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
    await Promise.all(sockets.map(connect));
    sockets.forEach((socket, i) => socket.emit('login-agent', names[i]));
    await new Promise(resolve => setTimeout(resolve, 100));

    let plan = (await rpc(sockets[0], 'create-plan', {
        objective: 'Exercise action lifecycle adapter',
        tasks: ['Collect a world fact', 'Prepare a second fact'],
        meeting: 'area(1,3,3)',
        meet_after_seconds: 120,
    })).plan;
    plan = (await rpc(sockets[0], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'claim', task_id: 'task-1', reason: 'I own the first action',
    })).plan;
    plan = (await rpc(sockets[1], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'claim', task_id: 'task-2', reason: 'I own the second action',
    })).plan;
    const submitted = await rpc(sockets[0], 'plan-action', {
        id: plan.id, revision: plan.revision, operation: 'submit', reason: 'Both actions are covered',
    });
    const voteId = submitted.vote.id;
    await rpc(sockets[0], 'cast-vote', { id: voteId, choice: 'yes', reason: 'accept' });
    await rpc(sockets[1], 'cast-vote', { id: voteId, choice: 'yes', reason: 'accept' });
    plan = getPlanBook().get(plan.id);

    let state = await rpc(sockets[0], 'coordination-state');
    const current = state.tasks.find(task => task.metadata?.plan_id === plan.id
        && task.metadata?.revision === plan.revision && task.metadata?.task_id === 'task-1');
    assert.equal(current.state, 'assigned');
    console.log('PASS mirrored task is assigned before action start');

    const started = await rpc(sockets[0], 'coordination-action-start', { action_id: 'action-live-1', label: 'action:collectBlocks' });
    assert.equal(started.result.matched, true);
    assert.equal(started.result.task.state, 'running');
    console.log('PASS action start promotes the mirrored lease to running');

    const beat = await rpc(sockets[0], 'coordination-action-heartbeat', { action_id: 'action-live-1' });
    assert.equal(beat.result.matched, true);
    assert.equal(beat.result.task.action.heartbeatCount, 1);
    console.log('PASS action heartbeat renews the lease');

    const finished = await rpc(sockets[0], 'coordination-action-finish', {
        action_id: 'action-live-1', success: true, interrupted: false, timedout: false,
    });
    assert.equal(finished.result.matched, true);
    assert.equal(finished.result.task.action.status, 'completed');
    assert.equal(finished.result.task.state, 'running');
    console.log('PASS successful action stops stale watchdog without verifying the task');

    const failedStart = await rpc(sockets[1], 'coordination-action-start', { action_id: 'action-live-fail', label: 'prepare' });
    assert.equal(failedStart.result.matched, true);
    const failedFinish = await rpc(sockets[1], 'coordination-action-finish', {
        action_id: 'action-live-fail', success: false, interrupted: false, timedout: false,
    });
    assert.equal(failedFinish.result.matched, true);
    assert.equal(failedFinish.result.failure.state, 'failed');
    assert.equal(failedFinish.result.retryable, true);
    assert.equal(failedFinish.result.task.state, 'assigned');
    console.log('PASS failed action transitions through bounded retry and reassignment');

    const verified = await rpc(sockets[0], 'coordination-verify-task', {
        id: finished.result.task.id,
        leaseId: finished.result.task.lease.id,
        expectedRevision: finished.result.task.revision,
        evidence: [{ type: 'world_state', data: { task_id: finished.result.task.id, verified: true } }],
    });
    assert.equal(verified.result.verified, true);
    assert.equal(verified.result.task.state, 'verified');
    console.log('PASS world evidence verifies after action completion');
    console.log(JSON.stringify({ ok: true, checks: 6, taskId: finished.result.task.id }));
} finally {
    getPlanBook().stop();
    for (const socket of sockets) socket.close();
    await new Promise(resolve => server.close(() => resolve()));
}
