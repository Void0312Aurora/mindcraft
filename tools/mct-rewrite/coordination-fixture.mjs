// Test-only composition helpers. Never imported by production: each fixture
// explicitly creates the real authority and only world adapters produce observed facts.
import assert from 'node:assert/strict';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort } from '../../src/mct/coordination/port.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { io } from 'socket.io-client';

let sequence = 0;
export const commandId = prefix => `${prefix ?? 'fixture-command'}:${++sequence}`;
export const succeed = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
export const newAuthority = ({ runId, members = ['A'], ...options }) => new CoordinationAuthorityService({ runId, members, ...options });
export const portFor = (authority, actorId) => new LocalCoordinationPort({ authority, identity: { actorId, roles: ['agent'] } });
export async function command(port, type, ref, payload = {}, expectedRevision) {
    return succeed(await port.command({ commandId: commandId(), type, ref, payload, expectedRevision }));
}
export async function query(port, type, ref, filter = {}) { return succeed(await port.query({ type, ref, filter })); }
export async function openTask({ authority, agentId = 'A', members = [agentId], planId = 'plan:fixture', taskId = 'task:fixture', objective = 'Execute an explicit offline fixture task', acceptance = [{ type: 'world_state', key: 'position' }], ttlMs = 30000 } = {}) {
    const port = portFor(authority, agentId), taskRef = { runId: authority.runId, planId, taskId };
    const plan = await command(port, 'plan.create', { runId: authority.runId, planId }, { id: planId, objective, members, tasks: [{ id: taskId, objective, assignee: agentId, acceptance }] });
    for (const member of members) await command(portFor(authority, member), 'plan.commit', { runId: authority.runId, planId }, {}, plan.revision);
    let task = await query(port, 'task.get', taskRef);
    task = await command(port, 'task.commit', taskRef, {}, task.revision);
    const lease = await command(port, 'task.claim', taskRef, { ttlMs }, task.revision);
    return { authority, port, taskRef, lease, plan: await query(port, 'plan.get', { runId: authority.runId, planId }), task: await query(port, 'task.get', taskRef) };
}
export function createBootstrapFixture(options) {
    const { agentId = 'A', runId, members = [agentId], coordinationAuthority = newAuthority({ runId, members, now: options.now }), ...rest } = options;
    const bootstrap = new ProductionBootstrap({ ...rest, agentId, runId, members, coordinationAuthority });
    return { bootstrap, authority: coordinationAuthority, port: portFor(coordinationAuthority, agentId) };
}
export function worldFixture({ runId, agentId = 'A', now = () => Date.now(), state = {} } = {}) {
    let observationSequence = 0;
    const current = { position: { x: 0, y: 64, z: 0 }, dimension: 'overworld', health: 20, food: 20, inventory: [], ...state };
    return {
        current,
        snapshot() { return [{ id: `observation:fixture:${++observationSequence}`, runId, agentId, kind: 'self_state', source: 'offline_world_fixture', value: structuredClone(current), observedAt: now(), worldTick: observationSequence, confidence: 1 }]; },
        subscribe() { return { unsubscribe() {} }; },
        close() {},
    };
}
export function withTimeout(promise, label = 'offline operation', timeoutMs = 4000) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + ' timed out')), timeoutMs); })]).finally(() => clearTimeout(timer));
}
export async function runIntent(bootstrap, input, context) {
    return withTimeout(bootstrap.execute({ intentId: input.id, choice: input.choice, status: 'accepted' }, context), `intent ${input.id}`);
}
export function connectAgent(url, agentId) {
    const parsed = new URL(url);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname), 'fixture transport must be loopback');
    return new Promise((resolve, reject) => {
        const socket = io(url, { auth: { agentId }, transports: ['websocket'], forceNew: true, reconnection: false });
        const fail = error => { clearTimeout(timer); socket.disconnect(); reject(error); };
        const timer = setTimeout(() => fail(new Error(`transport handshake timeout for ${agentId}`)), 4000);
        socket.once('transport.connected', value => { clearTimeout(timer); resolve({ socket, value }); });
        socket.once('transport.error', value => fail(new Error(JSON.stringify(value))));
        socket.once('connect_error', fail);
    });
}
export function socketExchange(socket, event, resultEvent, input) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.off(resultEvent, onResult); reject(new Error(event + ' timed out')); }, 4000);
        const onResult = value => { clearTimeout(timer); resolve(value); };
        socket.once(resultEvent, onResult); socket.emit(event, input);
    });
}
export async function waitForIntent(runtime, id, admit) {
    let unsubscribe;
    const completion = new Promise(resolve => { unsubscribe = runtime.subscribe(event => {
        let item = event;
        while (item.payload?.event?.type) item = item.payload.event;
        if (item.payload?.intentId === id && ['action.completed', 'action.failed'].includes(item.type)) resolve(item);
    }); });
    try { const accepted = await admit(); assert.equal(accepted.accepted, true, JSON.stringify(accepted)); return await withTimeout(completion, `intent ${id}`); }
    finally { unsubscribe?.(); }
}
