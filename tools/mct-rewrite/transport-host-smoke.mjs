import assert from 'node:assert/strict';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort } from '../../src/mct/coordination/port.js';
import * as exports from '../../src/mct/transport/index.js';

const runId = 'run:transport-smoke';
let now = 1000, sequence = 0;
const authority = new CoordinationAuthorityService({ runId, members: ['A', 'B'], now: () => now });
const localA = new LocalCoordinationPort({ authority, identity: { actorId: 'A', kind: 'agent', roles: ['agent'] } });
authority.registerVerifier({ serviceId: 'producer-A', agentIds: ['A'], source: 'server_fixture_A' });
authority.registerVerifier({ serviceId: 'producer-B', agentIds: ['B'], source: 'server_fixture_B' });
const host = new MctTransportHost({
    runId, authority, now: () => now,
    members: [{ agentId: 'A', credential: 'a' }, { agentId: 'B', credential: 'b' }],
    services: [
        { serviceId: 'producer-A', roles: ['verifier'], credential: 'verify-a' },
        { serviceId: 'producer-B', roles: ['verifier'], credential: 'verify-b' },
        { serviceId: 'unregistered', roles: ['verifier'], credential: 'not-registered' },
        { serviceId: 'observer-service', roles: ['observer'], credential: 'observe' },
    ],
});
const checks = [];
const check = (name, value = true) => { assert.ok(value, name); checks.push(name); };
const succeed = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.value; };
const ref = { runId, planId: 'plan:one', taskId: 'task:shared' };
const id = () => `request:${++sequence}`;
const rpc = (sessionId, type, taskRef = ref, payload = {}, expectedRevision) => host.rpc({ sessionId, requestId: id(), type, ref: taskRef, payload, expectedRevision });
const query = (sessionId, type, taskRef = ref, filter = {}) => host.rpc({ sessionId, type, ref: taskRef, filter });
const observed = (evidenceId, value = true) => ({ id: evidenceId, kind: 'world_state', observedAt: now, confidence: 1, complete: true, snapshotId: `snapshot:${evidenceId}`, payload: { goalSatisfied: value, dimension: 'overworld' } });

try {
    assert.throws(() => new MctTransportHost({ runId }), /explicit.*authority|authority.*required/i);
    assert.throws(() => new MctTransportHost({ runId, authority: localA }), /fixed-identity/);
    check('explicit authority required; fixed-identity ports and production fallback excluded');
    check('InMemoryCoordinator is not exported', !('InMemoryCoordinator' in exports));
    check('transport has no task/evidence/message authority maps', !('coordinator' in host) && !('messages' in host) && !('messageQueues' in host) && !('requests' in host.rpcBoundary) && !('revisions' in host.rpcBoundary));
    succeed(host.start());
    const sessionA = succeed(host.connect({ agentId: 'A', credential: 'a', connectionId: 'conn:a', metadata: { roles: ['verifier'], actorId: 'B' } })).session.sessionId;
    let sessionB = succeed(host.connect({ agentId: 'B', credential: 'b', connectionId: 'conn:b' })).session.sessionId;
    assert.equal(host.connect({ agentId: 'A', credential: 'wrong', connectionId: 'conn:bad' }).ok, false);
    check('session identity comes from registered credentials, not handshake metadata');

    const created = await localA.command({ commandId: id(), type: 'plan.create', ref: { runId, planId: ref.planId }, payload: { id: ref.planId, objective: 'transport shared authority', members: ['A', 'B'], tasks: [{ id: ref.taskId, objective: 'observe goal condition', assignee: 'A', acceptance: [{ type: 'world_state', match: { goalSatisfied: true } }] }] } });
    succeed(created);
    const remotePlan = succeed(await query(sessionA, 'plan.get', { runId, planId: ref.planId }));
    assert.deepEqual(remotePlan, succeed(await localA.query({ type: 'plan.get', ref: { runId, planId: ref.planId } })));
    check('local create and RPC read share one plan record');
    succeed(await rpc(sessionA, 'plan.commit', { runId, planId: ref.planId }, {}, remotePlan.revision));
    succeed(await rpc(sessionB, 'plan.commit', { runId, planId: ref.planId }, {}, remotePlan.revision));
    let task = succeed(await query(sessionA, 'task.get'));
    succeed(await rpc(sessionA, 'task.commit', ref, {}, task.revision));
    task = succeed(await query(sessionA, 'task.get'));
    const command = { sessionId: sessionA, requestId: id(), method: 'task.claim', params: { runId, planId: ref.planId, taskId: ref.taskId, ttlMs: 10000, owner: 'B', actorId: 'B', expectedRevision: task.revision } };
    const [claim1, claim2] = await Promise.all([host.rpc(command), host.rpc(command)]);
    const lease = succeed(claim1);
    assert.deepEqual(claim1, claim2);
    assert.equal(lease.owner, 'A');
    assert.equal(authority.snapshot().leases.length, 1);
    assert.equal(claim1.meta.commandId, command.requestId);
    check('concurrent duplicate requestId is authority-idempotent and actor is bound');
    const localTask = succeed(await localA.query({ type: 'task.get', ref }));
    assert.equal(localTask.lease.id, lease.id);
    assert.equal(localTask.planId, ref.planId);
    check('params TaskRef reaches authority without losing planId');
    const changed = await host.rpc({ ...command, params: { ...command.params, ttlMs: 20000 } });
    assert.equal(changed.ok, false);
    assert.equal(changed.error.code, 'COMMAND_ID_CONFLICT');
    check('requestId reuse with changed content is not re-executed');
    const stale = await rpc(sessionA, 'task.start', ref, { leaseId: lease.id, fence: lease.fence }, task.revision);
    assert.equal(stale.ok, false);
    assert.equal(stale.error.code, 'REVISION_CONFLICT');
    task = succeed(await query(sessionA, 'task.get'));
    succeed(await rpc(sessionA, 'task.start', ref, { leaseId: lease.id, fence: lease.fence }, task.revision));
    check('revision and lease checks use authoritative task state');

    for (const method of ['coordination-create-task', 'task.create', 'task.markReady']) {
        const result = await host.rpc({ sessionId: sessionA, requestId: id(), method, params: { planId: ref.planId, taskId: ref.taskId } });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'INVALID_INPUT');
    }
    const missing = await host.rpc({ sessionId: sessionA, requestId: id(), type: 'task.verify', payload: { taskId: ref.taskId, leaseId: lease.id } });
    assert.equal(missing.ok, false);
    const wrongRun = await rpc(sessionA, 'task.get', { ...ref, runId: 'run:other' });
    assert.equal(wrongRun.ok, false);
    check('legacy RPCs, incomplete TaskRef and wrong run are rejected');
    for (const request of [
        { type: 'task.get', ref, params: { planId: 'plan:other' } },
        { type: 'task.get', method: 'task.list', ref },
        { requestId: 'request:one', commandId: 'request:two', type: 'task.claim', ref, payload: {} },
        { requestId: id(), type: 'task.claim', ref, expectedRevision: 3, params: { expectedRevision: 4 } },
    ]) assert.equal((await host.rpc({ sessionId: sessionA, ...request })).error.code, 'INVALID_INPUT');
    check('conflicting operation, command ID, TaskRef and revision sources are rejected');

    const report = succeed(await rpc(sessionA, 'evidence.record', ref, { evidence: [{ ...observed('evidence:reported'), trust: 'observed', independent: true, source: 'server_fixture_A' }] }));
    assert.equal(report.evidence[0].independent, false);
    const reportVerdict = succeed(await rpc(sessionA, 'task.verify', ref, { leaseId: lease.id, fence: lease.fence, evidenceIds: report.evidence.map(item => item.id) }));
    assert.equal(reportVerdict.result.verified, false);
    check('agent-supplied observed/independent flags remain reported');
    const unregistered = await host.submitEvidence({ serviceId: 'unregistered', credential: 'not-registered', requestId: id(), ref, evidence: [observed('evidence:unregistered')] });
    assert.equal(unregistered.error.code, 'VERIFIER_UNREGISTERED');
    const notVerifier = await host.submitEvidence({ serviceId: 'observer-service', credential: 'observe', requestId: id(), ref, evidence: [observed('evidence:observer')], producerScopes: ['A'] });
    assert.equal(notVerifier.error.code, 'FORBIDDEN');
    const wrongScope = await host.submitEvidence({ serviceId: 'producer-B', credential: 'verify-b', requestId: id(), ref, evidence: [observed('evidence:wrong-scope')], producerScopes: ['A'] });
    assert.equal(wrongScope.error.code, 'EVIDENCE_SCOPE_MISMATCH');
    check('verifier role, registration and producer scope derive from bound identity');
    const trusted = succeed(await host.submitEvidence({ serviceId: 'producer-A', credential: 'verify-a', requestId: id(), ref, evidence: [observed('evidence:trusted')] }));
    assert.equal(trusted.evidence[0].independent, true);
    assert.equal(trusted.evidence[0].source, 'server_fixture_A');
    const verdict = succeed(await rpc(sessionA, 'task.verify', ref, { leaseId: lease.id, fence: lease.fence, evidenceIds: trusted.evidence.map(item => item.id) }));
    assert.equal(verdict.result.verified, true, JSON.stringify(verdict.result));
    assert.equal(succeed(await localA.query({ type: 'task.get', ref })).status, 'verified');
    check('RPC evidence and local Runtime verification share EvidenceStore and Policy');

    const sent = succeed(await host.sendMessage({ sessionId: sessionA, requestId: id(), message: { id: 'message:one', senderId: 'B', recipientIds: ['B'], body: { kind: 'report', data: { ready: true } }, taskRefs: [ref] } }));
    assert.equal(sent.senderId, 'A');
    assert.deepEqual(sent.acknowledgements, {});
    assert.equal(sent.delivery, undefined);
    assert.equal(succeed(await host.inbox({ sessionId: sessionA })).length, 0);
    const inbox = succeed(await host.inbox({ sessionId: sessionB, filter: { afterSequence: 0, limit: 8 } }));
    assert.equal(inbox.length, 1);
    assert.deepEqual(inbox[0].taskRefs, [ref]);
    check('connected recipients do not imply delivery or LLM consumption');
    const wrongAck = await host.ackMessage({ sessionId: sessionA, requestId: id(), messageId: sent.id, stage: 'consumed' });
    assert.equal(wrongAck.ok, false);
    succeed(await host.ackMessage({ sessionId: sessionB, requestId: id(), messageId: sent.id, stage: 'received' }));
    succeed(host.disconnect(sessionB));
    sessionB = succeed(host.connect({ agentId: 'B', credential: 'b', connectionId: 'conn:b:reconnected' })).session.sessionId;
    assert.equal(succeed(await host.inbox({ sessionId: sessionB }))[0].acknowledgements.B.stage, 'received');
    succeed(await host.ackMessage({ sessionId: sessionB, requestId: id(), messageId: sent.id, stage: 'consumed' }));
    assert.equal(succeed(await host.inbox({ sessionId: sessionB }))[0].acknowledgements.B.stage, 'consumed');
    check('authority inbox and per-recipient acknowledgements survive reconnect');

    const otherRef = { ...ref, planId: 'plan:two' };
    succeed(await rpc(sessionB, 'plan.create', { runId, planId: otherRef.planId }, { id: otherRef.planId, objective: 'same short task ID in another plan', members: ['B'], tasks: [{ id: otherRef.taskId, objective: 'independent task', assignee: 'B', acceptance: ['world_state'] }] }));
    assert.equal(succeed(await query(sessionA, 'task.get', ref)).status, 'verified');
    assert.equal(succeed(await query(sessionB, 'task.get', otherRef)).status, 'draft');
    check('same taskId in different plans is isolated');
    const filtered = succeed(await host.rpc({ sessionId: sessionA, method: 'task.list', params: { planId: ref.planId } }));
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].planId, ref.planId);
    check('task.list keeps plan filtering when params are normalized into TaskRef');
    const receipt = succeed(await query(sessionA, 'command.status', { runId }, { commandId: command.requestId }));
    assert.equal(receipt.state, 'completed');
    assert.deepEqual(receipt.result, claim1);
    check('command status query preserves authority receipt identity');
    const snapshot = host.snapshot({ runId, after: 0 });
    assert.ok(snapshot.events.some(event => event.type === 'message.stored'));
    assert.ok(snapshot.events.some(event => event.type === 'verification.completed'));
    assert.ok(snapshot.events.some(event => event.type === 'coordinator.rpc.completed'));
    assert.throws(() => host.snapshot({ runId: 'run:other' }));
    check('EventSnapshot contains read-only authority projections');
    succeed(host.requestPause());
    assert.equal((await host.sendMessage({ sessionId: sessionA, requestId: id(), message: { id: 'message:paused', recipientIds: ['B'], body: { kind: 'info' } } })).error.code, 'PAUSED');
    succeed(await host.inbox({ sessionId: sessionB }));
    succeed(host.resume());
    check('paused transport remains queryable without accepting domain writes');
} finally {
    host.stop('transport_smoke_complete');
}
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks: checks.length, scenarios: checks, run: host.runRecord().status }));
