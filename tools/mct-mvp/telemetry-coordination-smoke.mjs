import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMindServer, registerAgent, getPlanBook } from '../../src/mindcraft/mindserver.js';
import { serverProxy, createPlan, actOnPlan, castVote, getCoordinationState } from '../../src/agent/mindserver_proxy.js';
import { AgentTelemetry } from '../../src/observability/agent_telemetry.js';
import convoManager from '../../src/agent/conversation.js';

process.env.MCT_COORDINATION = '1';
process.env.MCT_TELEMETRY = '0';
const name = 'TelemetryAction_A';
registerAgent({ profile: { name } }, 0);
const server = createMindServer(false, 0);
const bot = new EventEmitter();
bot.username = name;
bot.game = { dimension: 'minecraft:overworld' };
bot.time = { age: 1 };
bot.entity = { position: { x: 0, y: 64, z: 0 } };
const agent = {
    name, bot, actions: { currentActionLabel: '' }, isIdle: () => true,
    handleMessage: async () => {}, cleanKill: () => {},
    history: { add: () => {} }, last_sender: null,
};
const telemetry = new AgentTelemetry(agent);
convoManager.initAgent(agent);
try {
    await new Promise(resolve => server.once('listening', resolve));
    const port = server.address().port;
    serverProxy.setAgent(agent);
    await serverProxy.connect(name, port);
    serverProxy.login();
    await new Promise(resolve => setTimeout(resolve, 80));

    let plan = (await createPlan({
        objective: 'Bind AgentTelemetry action lifecycle',
        tasks: ['Observe one world fact'],
        meeting: 'area(0,0,2)',
        meet_after_seconds: 60,
    })).plan;
    plan = (await actOnPlan({ id: plan.id, revision: plan.revision, operation: 'claim', task_id: 'task-1', reason: 'I own the action' })).plan;
    const submitted = await actOnPlan({ id: plan.id, revision: plan.revision, operation: 'submit', reason: 'Covered' });
    await castVote({ id: submitted.vote.id, choice: 'yes', reason: 'accept' });
    await new Promise(resolve => setTimeout(resolve, 80));

    const actionId = telemetry.actionStarted('collect');
    await new Promise(resolve => setTimeout(resolve, 120));
    let state = await getCoordinationState();
    let task = state.tasks.find(item => item.metadata?.plan_id === plan.id
        && item.metadata?.revision === getPlanBook().get(plan.id).revision
        && item.metadata?.task_id === 'task-1');
    assert.equal(task.state, 'running');
    assert.equal(task.action.id, actionId);
    console.log('PASS AgentTelemetry actionStarted binds the mirrored task');

    await new Promise(resolve => setTimeout(resolve, 30));
    telemetry.actionCompleted(actionId, { success: true, interrupted: false, timedout: false });
    await new Promise(resolve => setTimeout(resolve, 120));
    state = await getCoordinationState();
    task = state.tasks.find(item => item.id === task.id);
    assert.equal(task.action.status, 'completed');
    assert.equal(task.state, 'running');
    console.log('PASS AgentTelemetry actionCompleted stops stale tracking without verification');
    console.log(JSON.stringify({ ok: true, checks: 2, actionId, taskId: task.id }));
} finally {
    telemetry.detach?.();
    getPlanBook().stop();
    serverProxy.getSocket()?.close();
    serverProxy.connected = false;
    serverProxy.socket = null;
    await new Promise(resolve => server.close(() => resolve()));
}
