import assert from 'node:assert/strict';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort, RemoteCoordinationPort } from '../../src/mct/coordination/port.js';
import { MctTransportHost } from '../../src/mct/transport/mct-transport-host.js';

// Independent integration assertions. No bot, model, SDK execution or world server.
const results = [];
const check = async (name, operation) => {
    let timer;
    try {
        await Promise.race([operation(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('scenario exceeded its 5000ms condition-wait budget')), 5000); })]);
        results.push({ name, ok: true });
    } catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); }
    finally { clearTimeout(timer); }
};
const yes = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
const no = (result, codes = null) => {
    assert.equal(result?.ok, false, `expected structured failure, received ${JSON.stringify(result)}`);
    if (codes) assert.ok(codes.includes(result.error?.code), JSON.stringify(result));
    return result.error;
};
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
let fixtures = 0;
function fixture({ members = ['A', 'B'], maxAgeMs = 30000 } = {}) {
    const runId = `run:authority-unification:${++fixtures}`;
    let now = 1000, commands = 0;
    const service = new CoordinationAuthorityService({ runId, members, now: () => now });
    service.verificationPolicy.maxAgeMs = maxAgeMs;
    const identities = Object.fromEntries(members.map(actorId => [actorId, { actorId, kind: 'agent', roles: ['agent'] }]));
    const ports = Object.fromEntries(members.map(actorId => [actorId, new LocalCoordinationPort({ authority: service, identity: identities[actorId] })]));
    const producer = { actorId: 'verifier', serviceId: 'verifier', kind: 'service', roles: ['verifier'] };
    service.registerVerifier({ serviceId: producer.serviceId, agentIds: members, source: 'independent_server_fixture' });
    const next = () => `command:${++commands}`;
    const command = (type, ref, payload = {}, actor = members[0], options = {}) => ports[actor].command({ commandId: next(), type, ref, payload, ...options });
    const query = async (type, ref, filter = {}, actor = members[0]) => yes(await ports[actor].query({ type, ref, filter }));
    const evidence = (id, payload = { goalSatisfied: true }, extra = {}) => ({ id, kind: 'world_state', confidence: 1, complete: true, observedAt: now, snapshotId: `snapshot:${id}`, payload: { dimension: 'overworld', ...payload }, ...extra });
    const record = (ref, items, identity = producer) => service.command({ commandId: next(), type: 'evidence.record', ref, payload: { evidence: items } }, identity);
    const open = async ({ planId = 'plan:one', taskId = 'task:one', assignee = 'A', claim = true, ttlMs = 10000, acceptance = [{ type: 'world_state', match: { goalSatisfied: true } }], planMembers = members } = {}) => {
        const ref = { runId, planId, taskId };
        const task = { id: taskId, objective: 'independent acceptance', acceptance, ...(assignee ? { assignee } : {}) };
        yes(await command('plan.create', { runId, planId }, { id: planId, objective: 'authority integration fixture', members: planMembers, tasks: [task] }, planMembers[0]));
        for (const actor of planMembers) yes(await command('plan.commit', { runId, planId }, {}, actor));
        for (const actor of assignee ? [assignee] : planMembers) yes(await command('task.commit', ref, {}, actor));
        const lease = claim ? yes(await command('task.claim', ref, { ttlMs }, assignee ?? planMembers[0])) : null;
        return { ref, lease, spec: task };
    };
    const action = (lease, id, generation = 1) => ({ actionId: id, intentId: `intent:${id}`, leaseId: lease.id, fence: lease.fence, runtimeGeneration: generation });
    const verify = (ref, lease, evidenceIds = [], payload = {}, actor = 'A') => command('task.verify', ref, { leaseId: lease.id, fence: lease.fence, evidenceIds, ...payload }, actor);
    return { service, runId, identities, ports, producer, next, command, query, evidence, record, open, action, verify, now: () => now, advance: amount => { now += amount; } };
}

await check('local and RPC ports address the same task/lease/evidence record', async () => {
    const f = fixture();
    const host = new MctTransportHost({ runId: f.runId, authority: f.service, members: ['A', 'B'] });
    yes(host.start());
    try {
        const sessionId = yes(host.connect({ agentId: 'A', connectionId: 'connection:a' })).session.sessionId;
        const remote = new RemoteCoordinationPort({ request: request => host.rpc({ ...request, sessionId }) });
        const { ref, lease } = await f.open();
        assert.deepEqual(yes(await remote.query({ type: 'task.get', ref })), await f.query('task.get', ref));
        assert.equal(yes(await remote.query({ type: 'task.get', ref })).lease.id, lease.id);
        const recorded = yes(await f.record(ref, [f.evidence('evidence:shared')]));
        const verified = yes(await remote.command({ commandId: f.next(), type: 'task.verify', ref, payload: { leaseId: lease.id, fence: lease.fence, evidenceIds: recorded.evidence.map(item => item.id) } }));
        assert.equal(verified.result.verified, true, JSON.stringify(verified));
        assert.equal((await f.query('task.get', ref)).status, 'verified');
        assert.equal(f.service.snapshot().evidence.size, 1);
    } finally { host.stop('fixture_complete'); }
});

await check('remote query is read-only just like local query even for command-shaped input', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    const host = new MctTransportHost({ runId: f.runId, authority: f.service, members: ['A', 'B'] });
    yes(host.start());
    try {
        const sessionId = yes(host.connect({ agentId: 'A', connectionId: 'connection:query' })).session.sessionId;
        const remote = new RemoteCoordinationPort({ request: request => host.rpc({ ...request, sessionId }) });
        const input = { commandId: 'command:query-cannot-release', type: 'task.release', ref, payload: { leaseId: lease.id, fence: lease.fence } };
        no(await f.ports.A.query(input));
        no(await remote.query(input));
        assert.equal((await f.query('task.get', ref)).lease.id, lease.id);
    } finally { host.stop('query_fixture_complete'); }
});

await check('concurrent same-ID pending verification has one world read and one verdict', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    const entered = deferred(), release = deferred();
    let reads = 0;
    f.service.registerWorldReader({ agentId: 'A', reader: async () => { reads++; entered.resolve(); await release.promise; return { complete: true, evidence: [f.evidence('evidence:pending')] }; } });
    const request = { commandId: 'command:same', type: 'task.verify', ref, payload: { leaseId: lease.id, fence: lease.fence } };
    const first = f.ports.A.command(request);
    await entered.promise;
    const second = f.ports.A.command(structuredClone(request));
    assert.equal(reads, 1, 'duplicate delivery must not start another world read');
    assert.equal((await f.query('command.status', null, { commandId: request.commandId })).state, 'pending');
    no(await f.ports.A.command({ ...request, payload: { ...request.payload, scope: 'full' } }), ['COMMAND_ID_CONFLICT']);
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, b);
    assert.equal(yes(a).result.verified, true);
    assert.equal(reads, 1);
    assert.equal(f.service.snapshot().verifications.length, 1);
    assert.equal((await f.query('command.status', null, { commandId: request.commandId })).state, 'completed');
});

await check('same task revision concurrent claims grant exactly one owner', async () => {
    const f = fixture(), { ref } = await f.open({ assignee: null, claim: false });
    const task = await f.query('task.get', ref);
    const requests = ['A', 'B'].map(actor => f.command('task.claim', ref, { ttlMs: 10000 }, actor, { expectedRevision: task.revision }));
    const results = await Promise.all(requests);
    assert.equal(results.filter(result => result.ok).length, 1);
    assert.equal(f.service.snapshot().leases.length, 1);
    const losing = results.find(result => !result.ok);
    assert.ok(['REVISION_CONFLICT', 'LEASE_CONFLICT'].includes(losing.error.code));
});

for (const variant of ['invalid-confidence', 'duplicate-in-batch', 'conflicting-task-ref', 'conflicting-payload-alias', 'existing-id']) {
    await check(`evidence batch is atomic when later item has ${variant}`, async () => {
        const f = fixture(), { ref } = await f.open();
        let second;
        if (variant === 'invalid-confidence') second = f.evidence('evidence:bad', undefined, { confidence: 2 });
        if (variant === 'duplicate-in-batch') second = f.evidence('evidence:first');
        if (variant === 'conflicting-task-ref') second = f.evidence('evidence:bad', undefined, { taskRef: { ...ref, planId: 'plan:wrong' } });
        if (variant === 'conflicting-payload-alias') second = f.evidence('evidence:bad', undefined, { data: { goalSatisfied: false } });
        if (variant === 'existing-id') { yes(await f.record(ref, [f.evidence('evidence:existing')])); second = f.evidence('evidence:existing'); }
        const before = f.service.evidenceStore.snapshot();
        const eventCount = f.service.snapshot().events.filter(event => event.type === 'evidence.recorded').length;
        no(await f.record(ref, [f.evidence('evidence:first'), second]));
        assert.deepEqual(f.service.evidenceStore.snapshot(), before, 'failed batch inserted partial authority evidence');
        assert.equal(f.service.snapshot().events.filter(event => event.type === 'evidence.recorded').length, eventCount);
        assert.equal(f.service.evidenceStore.get('evidence:first'), null);
    });
}

await check('reported evidence and forged client verdict never verify task', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    const reported = yes(await f.record(ref, [{ ...f.evidence('evidence:reported'), independent: true, trust: 'observed', source: 'independent_server_fixture' }], f.identities.A));
    assert.equal(reported.evidence[0].independent, false);
    assert.equal(yes(await f.verify(ref, lease, ['evidence:reported'])).result.verified, false);
    no(await f.verify(ref, lease, [], { verified: true }), ['PROOF_NOT_ACCEPTED']);
    no(await f.verify(ref, lease, [], { verification: { verified: true } }), ['PROOF_NOT_ACCEPTED']);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('a successful action result is reported and cannot complete its world task', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    const action = f.action(lease, 'action:success-only');
    yes(await f.command('action.admit', ref, action));
    yes(await f.command('action.started', ref, action));
    const finished = yes(await f.command('action.result', ref, { ...action, result: { ok: true, verified: true, goalSatisfied: true, trust: 'observed' } }));
    assert.equal(finished.evidence.independent, false);
    assert.equal(finished.evidence.trust, 'reported');
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
    const value = yes(await f.verify(ref, lease, [finished.evidence.id]));
    assert.equal(value.result.verified, false);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('task.verify claim cannot replace task acceptance or canonical scope', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    yes(await f.record(ref, [f.evidence('evidence:false', { goalSatisfied: false })]));
    const value = yes(await f.verify(ref, lease, ['evidence:false'], { claim: { type: 'reported', acceptance: ['world_state'], taskId: 'other', taskRef: { ...ref, planId: 'other' }, value: true, expected: true } }));
    assert.equal(value.result.verified, false);
    assert.deepEqual(value.verification.taskRef, ref);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('same short task IDs across plans cannot share world proofs', async () => {
    const f = fixture(), first = await f.open({ planId: 'plan:first', taskId: 'same' }), second = await f.open({ planId: 'plan:second', taskId: 'same' });
    yes(await f.record(first.ref, [f.evidence('evidence:first-plan')]));
    const value = yes(await f.verify(second.ref, second.lease, ['evidence:first-plan']));
    assert.equal(value.result.verified, false);
    assert.notEqual((await f.query('task.get', second.ref)).status, 'verified');
    assert.equal(f.service.evidenceStore.forTask(second.ref).length, 0);
    assert.equal(yes(await f.verify(first.ref, first.lease, ['evidence:first-plan'])).result.verified, true);
    assert.notEqual((await f.query('task.get', second.ref)).status, 'verified');
});

await check('stored proof from an older task specification cannot verify its replacement', async () => {
    const f = fixture(), { ref, lease, spec } = await f.open();
    yes(await f.record(ref, [f.evidence('evidence:before-revision')]));
    const oldSpec = (await f.query('task.get', ref)).specRevision;
    yes(await f.command('task.release', ref, { leaseId: lease.id, fence: lease.fence }));
    const plan = await f.query('plan.get', { runId: f.runId, planId: ref.planId });
    yes(await f.command('plan.revise', { runId: f.runId, planId: ref.planId }, { tasks: [{ ...spec, objective: 'revised world objective' }] }, 'A', { expectedRevision: plan.revision }));
    yes(await f.command('plan.commit', { runId: f.runId, planId: ref.planId }, {}, 'A'));
    yes(await f.command('plan.commit', { runId: f.runId, planId: ref.planId }, {}, 'B'));
    yes(await f.command('task.commit', ref));
    const current = await f.query('task.get', ref);
    assert.ok(current.specRevision > oldSpec);
    const replacementLease = yes(await f.command('task.claim', ref, { ttlMs: 10000 }));
    const value = yes(await f.verify(ref, replacementLease, ['evidence:before-revision']));
    assert.equal(value.result.verified, false);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('producer-declared stale task versions are rejected rather than silently relabelled', async () => {
    const f = fixture(), { ref, lease, spec } = await f.open();
    const oldTask = await f.query('task.get', ref);
    const oldPlan = await f.query('plan.get', { runId: f.runId, planId: ref.planId });
    yes(await f.command('task.release', ref, { leaseId: lease.id, fence: lease.fence }));
    yes(await f.command('plan.revise', { runId: f.runId, planId: ref.planId }, { tasks: [{ ...spec, objective: 'new version after old observation' }] }, 'A', { expectedRevision: oldPlan.revision }));
    assert.ok((await f.query('task.get', ref)).specRevision > oldTask.specRevision);
    const before = f.service.evidenceStore.snapshot();
    no(await f.record(ref, [f.evidence('evidence:declared-old-version', { goalSatisfied: true }, { specRevision: oldTask.specRevision, taskSpecRevision: oldTask.specRevision, planRevision: oldPlan.revision })]));
    assert.deepEqual(f.service.evidenceStore.snapshot(), before, 'old producer version was replaced with current task revision');
});

await check('a fresh unrelated observation does not renew stale required proof', async () => {
    const f = fixture(), { ref, lease } = await f.open({ ttlMs: 100000 });
    yes(await f.record(ref, [f.evidence('evidence:old-goal')]));
    f.advance(31000);
    yes(await f.record(ref, [f.evidence('evidence:fresh-health', { health: 20 })]));
    const value = yes(await f.verify(ref, lease, ['evidence:old-goal', 'evidence:fresh-health']));
    assert.equal(value.result.verified, false);
    assert.ok(value.result.reasons.includes('evidence_stale'), JSON.stringify(value.result));
});

await check('producer registration/subject/dimension are checked independently of payload flags', async () => {
    const f = fixture(), { ref, lease } = await f.open({ acceptance: [{ type: 'world_state', match: { goalSatisfied: true }, subjectId: 'A', dimension: 'overworld' }] });
    f.service.registerVerifier({ serviceId: 'only-b', agentIds: ['B'], source: 'b-only' });
    no(await f.record(ref, [f.evidence('evidence:wrong-producer')], { actorId: 'only-b', serviceId: 'only-b', roles: ['verifier'] }), ['EVIDENCE_SCOPE_MISMATCH']);
    yes(await f.record(ref, [f.evidence('evidence:wrong-subject', { goalSatisfied: true }, { worldSubjectId: 'B' })]));
    assert.equal(yes(await f.verify(ref, lease, ['evidence:wrong-subject'])).result.verified, false);
    yes(await f.record(ref, [f.evidence('evidence:wrong-dimension', { goalSatisfied: true, dimension: 'the_nether' })]));
    assert.equal(yes(await f.verify(ref, lease, ['evidence:wrong-dimension'])).result.verified, false);
});

await check('admission queues up to 32 actions without taking a body slot or probing SDK state', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    let probes = 0, cancelRequests = 0;
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => { probes++; return false; }, cancel: () => { cancelRequests++; } });
    const actions = Array.from({ length: 32 }, (_, index) => f.action(lease, `action:pending:${index}`));
    for (const action of actions) assert.equal(yes(await f.command('action.admit', ref, action)).status, 'admitted');
    assert.equal(f.service.snapshot().actions.filter(action => action.status === 'admitted').length, 32);
    assert.equal(f.service.snapshot().actions.some(action => action.status === 'running'), false);
    assert.equal(f.service.bodySlots.size, 0, 'admission reserved the physical body slot');
    assert.equal(probes, 0, 'admission queried physical SDK state instead of only validating execution identity');
    const overflow = f.action(lease, 'action:pending:overflow');
    no(await f.command('action.admit', ref, overflow));
    assert.equal(f.service.snapshot().actions.length, 32, 'queue overflow partially inserted an action');
    yes(await f.command('action.cancel', ref, actions[0]));
    assert.equal(cancelRequests, 0, 'cancelling a never-started action sent a physical SDK cancel');
    assert.equal(yes(await f.command('action.admit', ref, overflow)).status, 'admitted');
    assert.equal(f.service.snapshot().actions.filter(action => action.status === 'admitted').length, 32);
    assert.equal(f.service.bodySlots.size, 0);
});

await check('multiple admitted actions still permit only one physical start and one SDK effect', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    const first = f.action(lease, 'action:concurrent-start:one'), second = f.action(lease, 'action:concurrent-start:two');
    yes(await f.command('action.admit', ref, first));
    yes(await f.command('action.admit', ref, second));
    let sdkEffects = 0;
    const physicalStart = async action => {
        const result = await f.command('action.started', ref, action);
        if (result.ok) sdkEffects++;
        return result;
    };
    const starts = await Promise.all([physicalStart(first), physicalStart(second)]);
    assert.equal(starts.filter(result => result.ok).length, 1);
    no(starts.find(result => !result.ok), ['BODY_BUSY', 'SDK_DRAINING']);
    assert.equal(sdkEffects, 1, 'more than one SDK effect crossed the physical-start gate');
    assert.equal(f.service.snapshot().actions.filter(action => action.status === 'running').length, 1);
    assert.equal(f.service.snapshot().actions.filter(action => action.status === 'admitted').length, 1);
});

await check('cancelling queued work preserves a physically running external task owner', async () => {
    const f = fixture();
    const external = await f.open({ planId: 'plan:external', taskId: 'task:external' });
    const owned = await f.open({ planId: 'plan:owned', taskId: 'task:owned' });
    let drained = true;
    const cancellations = [];
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => drained, cancel: request => { cancellations.push(request); } });
    const externalAction = f.action(external.lease, 'action:external-running');
    yes(await f.command('action.admit', external.ref, externalAction));
    yes(await f.command('action.started', external.ref, externalAction));
    drained = false;
    const queued = f.action(owned.lease, 'action:owned-queued');
    yes(await f.command('action.admit', owned.ref, queued));
    assert.equal(yes(await f.command('action.cancel', owned.ref, queued)).status, 'cancelled');
    assert.equal(cancellations.length, 0, 'targeted queue cancellation cancelled an unrelated running task');
    const anotherQueued = f.action(owned.lease, 'action:owned-second-queued');
    yes(await f.command('action.admit', owned.ref, anotherQueued));
    yes(await f.command('task.cancel', owned.ref, { reason: 'cancel only this task queue' }));
    assert.equal(cancellations.length, 0, 'task cancellation sent an SDK cancel for an external body owner');
    const actions = f.service.snapshot().actions;
    assert.equal(actions.find(action => action.actionId === externalAction.actionId).status, 'running');
    assert.equal(actions.find(action => action.actionId === anotherQueued.actionId).status, 'cancelled');
    const externalNext = f.action(external.lease, 'action:external-next');
    yes(await f.command('action.admit', external.ref, externalNext));
    no(await f.command('action.started', external.ref, externalNext), ['BODY_BUSY', 'SDK_DRAINING']);
    assert.equal(f.service.snapshot().actions.find(action => action.actionId === externalAction.actionId).status, 'running');
});

await check('queue cancellation for one agent does not touch another agent body owner', async () => {
    const f = fixture();
    const a = await f.open({ planId: 'plan:agent-a', taskId: 'task:a', assignee: 'A' });
    const b = await f.open({ planId: 'plan:agent-b', taskId: 'task:b', assignee: 'B' });
    const cancelledA = [], cancelledB = [];
    let bDrained = true;
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true, cancel: request => { cancelledA.push(request); } });
    f.service.registerAgentEndpoint({ agentId: 'B', isDrained: () => bDrained, cancel: request => { cancelledB.push(request); } });
    const aQueued = f.action(a.lease, 'action:a-queued'), bRunning = f.action(b.lease, 'action:b-running');
    yes(await f.command('action.admit', b.ref, bRunning, 'B'));
    yes(await f.command('action.started', b.ref, bRunning, 'B'));
    bDrained = false;
    yes(await f.command('action.admit', a.ref, aQueued));
    yes(await f.command('action.cancel', a.ref, aQueued));
    assert.equal(cancelledA.length, 0);
    assert.equal(cancelledB.length, 0);
    assert.equal(f.service.snapshot().actions.find(action => action.actionId === bRunning.actionId).status, 'running');
    const bNext = f.action(b.lease, 'action:b-next');
    yes(await f.command('action.admit', b.ref, bNext, 'B'));
    no(await f.command('action.started', b.ref, bNext, 'B'), ['BODY_BUSY', 'SDK_DRAINING']);
});

await check('queued action cancellation prevents its physical start', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    const action = f.action(lease, 'action:queued');
    assert.equal(yes(await f.command('action.admit', ref, action)).status, 'admitted');
    assert.equal(yes(await f.command('action.cancel', ref, action)).status, 'cancelled');
    no(await f.command('action.started', ref, action), ['ACTION_NOT_ADMITTED']);
    assert.equal(f.service.snapshot().actions.find(item => item.actionId === action.actionId).status, 'cancelled');
});

await check('SDK draining allows admission but blocks physical start until an explicit drained observation', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    let drained = true;
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => drained });
    const first = f.action(lease, 'action:first'), next = f.action(lease, 'action:next');
    yes(await f.command('action.admit', ref, first));
    yes(await f.command('action.started', ref, first));
    drained = false;
    const partial = yes(await f.command('action.result', ref, { ...first, result: { ok: false, effectStatus: 'unknown', error: { code: 'ACTION_TIMEOUT' } } }));
    assert.equal(partial.action.status, 'draining');
    assert.equal(partial.evidence.independent, false);
    assert.equal(yes(await f.command('action.admit', ref, next)).status, 'admitted');
    no(await f.command('action.started', ref, next), ['BODY_BUSY', 'SDK_DRAINING']);
    no(await f.verify(ref, lease), ['SDK_DRAINING']);
    drained = true;
    assert.equal(yes(await f.command('action.started', ref, next)).status, 'running');
});

for (const lateOperation of ['action.result', 'action.cancel']) {
    await check(`late ${lateOperation} of cancelled predecessor preserves successor body slot`, async () => {
        const f = fixture(), { ref, lease } = await f.open();
        f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
        const first = f.action(lease, 'action:old'), next = f.action(lease, 'action:current'), third = f.action(lease, 'action:third');
        yes(await f.command('action.admit', ref, first));
        yes(await f.command('action.started', ref, first));
        yes(await f.command('action.cancel', ref, first));
        yes(await f.command('action.admit', ref, next));
        yes(await f.command('action.started', ref, next));
        await f.command(lateOperation, ref, { ...first, result: { ok: false, effectStatus: 'unknown' } });
        assert.equal(yes(await f.command('action.admit', ref, third)).status, 'admitted');
        no(await f.command('action.started', ref, third), ['BODY_BUSY', 'SDK_DRAINING']);
        assert.equal(f.service.snapshot().actions.find(item => item.actionId === next.actionId).status, 'running');
        assert.equal(f.service.snapshot().actions.find(item => item.actionId === first.actionId).status, 'cancelled');
    });
}

await check('endpoint replacement does not pretend a previous SDK operation is drained', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    let oldDrained = true;
    const disconnectOld = f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => oldDrained });
    const first = f.action(lease, 'action:old-endpoint');
    yes(await f.command('action.admit', ref, first));
    yes(await f.command('action.started', ref, first));
    oldDrained = false;
    assert.equal(yes(await f.command('action.cancel', ref, first)).status, 'draining');
    disconnectOld();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    const next = f.action(lease, 'action:new-endpoint', 2);
    assert.equal(yes(await f.command('action.admit', ref, next)).status, 'admitted');
    no(await f.command('action.started', ref, next), ['SDK_DRAINING', 'TASK_DRAINING', 'BODY_BUSY', 'PREVIOUS_ATTEMPT_ACTIVE', 'PREVIOUS_ATTEMPT_NOT_DRAINED']);
    oldDrained = true;
    assert.equal(yes(await f.command('action.started', ref, next)).status, 'running');
});

await check('body authorization requires an explicit valid runtime generation', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    for (const generation of [undefined, null, -1, 1.5, '1']) {
        const input = f.action(lease, `action:bad-generation:${String(generation)}`);
        if (generation === undefined) delete input.runtimeGeneration;
        else input.runtimeGeneration = generation;
        no(await f.command('action.admit', ref, input));
    }
    assert.equal(f.service.snapshot().actions.length, 0, 'invalid admission must not reserve a body slot');
    yes(await f.command('action.admit', ref, f.action(lease, 'action:valid-generation')));
});

await check('task cancellation notifies its running endpoint once and preserves unknown SDK effects', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    let drained = true;
    const cancellations = [];
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => drained, cancel: request => { cancellations.push(request); } });
    const action = f.action(lease, 'action:task-cancel');
    yes(await f.command('action.admit', ref, action));
    yes(await f.command('action.started', ref, action));
    drained = false;
    const request = { commandId: 'command:cancel-task-once', type: 'task.cancel', ref, payload: { reason: 'test-owned cancellation' } };
    yes(await f.ports.A.command(request));
    yes(await f.ports.A.command(structuredClone(request)));
    assert.equal(cancellations.length, 1, 'task revocation did not notify its registered physical execution endpoint');
    assert.notEqual(f.service.snapshot().actions.find(item => item.actionId === action.actionId).status, 'completed');
    assert.equal((await f.query('task.get', ref)).status, 'cancelled');
});

await check('lease expiry blocks a queued action even when it was previously admitted', async () => {
    const f = fixture(), { ref, lease } = await f.open({ ttlMs: 100 });
    const action = f.action(lease, 'action:expiring');
    yes(await f.command('action.admit', ref, action));
    f.advance(101);
    no(await f.command('action.started', ref, action), ['LEASE_EXPIRED', 'STALE_ACTION', 'LEASE_NOT_FOUND']);
    assert.notEqual(f.service.snapshot().actions.find(item => item.actionId === action.actionId).status, 'running');
});

await check('expired running task cannot be physically reassigned while previous owner is draining', async () => {
    const f = fixture(), { ref, lease } = await f.open({ assignee: null, ttlMs: 100 });
    let aDrained = true;
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => aDrained });
    f.service.registerAgentEndpoint({ agentId: 'B', isDrained: () => true });
    const first = f.action(lease, 'action:a');
    yes(await f.command('action.admit', ref, first));
    yes(await f.command('action.started', ref, first));
    aDrained = false;
    f.advance(101);
    const blocked = await f.query('task.get', ref);
    assert.equal(blocked.status, 'blocked');
    yes(await f.command('task.retry', ref, {}, 'B'));
    const replacementLease = yes(await f.command('task.claim', ref, { ttlMs: 10000 }, 'B'));
    const next = f.action(replacementLease, 'action:b');
    assert.equal(yes(await f.command('action.admit', ref, next, 'B')).status, 'admitted');
    no(await f.command('action.started', ref, next, 'B'), ['TASK_DRAINING', 'SDK_DRAINING', 'PREVIOUS_ATTEMPT_ACTIVE', 'PREVIOUS_ATTEMPT_NOT_DRAINED', 'BODY_BUSY']);
    const actions = f.service.snapshot().actions;
    assert.equal(actions.find(item => item.actionId === next.actionId).status, 'admitted', 'queued successor must not acquire physical execution while old SDK is draining');
    assert.ok(['running', 'draining', 'cancel_requested'].includes(actions.find(item => item.actionId === first.actionId).status));
    aDrained = true;
    assert.equal(yes(await f.command('action.started', ref, next, 'B')).status, 'running');
});

await check('asynchronous world read is discarded atomically if task state changes', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    const entered = deferred(), release = deferred();
    f.service.registerWorldReader({ agentId: 'A', reader: async () => { entered.resolve(); await release.promise; return { complete: true, evidence: [f.evidence('evidence:read-before-start')] }; } });
    const pending = f.verify(ref, lease);
    await entered.promise;
    yes(await f.command('task.start', ref, { leaseId: lease.id, fence: lease.fence }));
    const before = f.service.evidenceStore.snapshot();
    release.resolve();
    no(await pending, ['STALE_VERIFICATION', 'REVISION_CONFLICT']);
    assert.deepEqual(f.service.evidenceStore.snapshot(), before, 'stale read was committed before its CAS validation');
    assert.equal(f.service.snapshot().verifications.length, 0);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('body execution during world IO invalidates verification even when task revision stays unchanged', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    // A task attempt and physical SDK operations have separate lifecycles.
    yes(await f.command('task.start', ref, { leaseId: lease.id, fence: lease.fence }));
    const first = f.action(lease, 'action:before-verification');
    yes(await f.command('action.admit', ref, first));
    yes(await f.command('action.started', ref, first));
    yes(await f.command('action.result', ref, { ...first, result: { ok: true } }));
    const beforeRead = await f.query('task.get', ref);
    assert.equal(beforeRead.status, 'running');
    assert.equal(f.service.bodySlots.size, 0, 'completed physical action still owns the body');
    const entered = deferred(), release = deferred();
    const oldWorld = f.evidence('evidence:before-second-body-start');
    f.service.registerWorldReader({ agentId: 'A', reader: async () => { entered.resolve(); await release.promise; return { complete: true, evidence: [oldWorld] }; } });
    const pending = f.verify(ref, lease);
    await entered.promise;
    const second = f.action(lease, 'action:during-verification');
    yes(await f.command('action.admit', ref, second));
    yes(await f.command('action.started', ref, second));
    yes(await f.command('action.result', ref, { ...second, result: { ok: true } }));
    const afterBody = await f.query('task.get', ref);
    assert.equal(afterBody.status, 'running');
    assert.equal(afterBody.revision, beforeRead.revision, 'physical action lifecycles were conflated with task-attempt revision');
    assert.equal(f.service.bodySlots.size, 0, 'second body action has not finished its drain');
    const beforeCommit = f.service.evidenceStore.snapshot();
    assert.equal(f.service.evidenceStore.independent().length, 0);
    release.resolve();
    no(await pending, ['STALE_VERIFICATION']);
    assert.deepEqual(f.service.evidenceStore.snapshot(), beforeCommit, 'world evidence from the prior body epoch was inserted');
    assert.equal(f.service.evidenceStore.get(oldWorld.id), null);
    assert.equal(f.service.evidenceStore.independent().length, 0);
    assert.equal(f.service.snapshot().verifications.length, 0);
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('a running physical action blocks verification even when the SDK probe reports drained', async () => {
    const f = fixture(), { ref, lease } = await f.open();
    f.service.registerAgentEndpoint({ agentId: 'A', isDrained: () => true });
    const proof = yes(await f.record(ref, [f.evidence('evidence:valid-before-running-body')]));
    yes(await f.command('task.start', ref, { leaseId: lease.id, fence: lease.fence }));
    const action = f.action(lease, 'action:still-running-with-true-probe');
    yes(await f.command('action.admit', ref, action));
    assert.equal(yes(await f.command('action.started', ref, action)).status, 'running');
    let worldReads = 0;
    f.service.registerWorldReader({ agentId: 'A', reader: async () => { worldReads++; return { complete: true, evidence: [f.evidence('evidence:must-not-read')] }; } });
    const before = f.service.evidenceStore.snapshot();
    no(await f.verify(ref, lease), ['SDK_DRAINING']);
    no(await f.verify(ref, lease, proof.evidence.map(item => item.id)), ['SDK_DRAINING']);
    assert.equal(worldReads, 0, 'verification read the world while an active action still owned the body');
    assert.deepEqual(f.service.evidenceStore.snapshot(), before);
    assert.equal(f.service.snapshot().verifications.length, 0);
    assert.equal(f.service.snapshot().actions.find(item => item.actionId === action.actionId).status, 'running');
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('plan revision during world IO does not stamp old facts as a new specification', async () => {
    const f = fixture(), { ref, lease, spec } = await f.open();
    const entered = deferred(), release = deferred();
    f.service.registerWorldReader({ agentId: 'A', reader: async request => { entered.resolve(request); await release.promise; return { complete: true, evidence: [f.evidence('evidence:old-spec', { goalSatisfied: true }, { specRevision: request.taskSpecRevision, planRevision: request.planRevision })] }; } });
    const pending = f.verify(ref, lease);
    await entered.promise;
    yes(await f.command('task.release', ref, { leaseId: lease.id, fence: lease.fence }));
    const plan = await f.query('plan.get', { runId: f.runId, planId: ref.planId });
    yes(await f.command('plan.revise', { runId: f.runId, planId: ref.planId }, { tasks: [{ ...spec, acceptance: [{ type: 'world_state', match: { goalSatisfied: true, extraCondition: true } }] }] }, 'A', { expectedRevision: plan.revision }));
    const before = f.service.evidenceStore.snapshot();
    release.resolve();
    no(await pending);
    assert.deepEqual(f.service.evidenceStore.snapshot(), before, 'old world read polluted the new specification evidence');
    assert.notEqual((await f.query('task.get', ref)).status, 'verified');
});

await check('enqueued command owns an immutable snapshot of its request', async () => {
    const f = fixture();
    const request = { commandId: 'command:mutable', type: 'plan.create', ref: { runId: f.runId, planId: 'plan:immutable' }, payload: { id: 'plan:immutable', objective: 'original objective', members: ['A'], tasks: [{ id: 'original', objective: 'original task', assignee: 'A', acceptance: ['world_state'] }] } };
    const original = structuredClone(request);
    const pending = f.ports.A.command(request);
    request.payload.objective = 'mutated after submission';
    request.payload.tasks[0].id = 'mutated';
    request.ref.planId = 'plan:mutated';
    const value = yes(await pending);
    assert.equal(value.id, original.ref.planId);
    assert.equal(value.objective, original.payload.objective);
    assert.equal(value.tasks[0].id, 'original');
    assert.deepEqual(await f.ports.A.command(original), await f.ports.A.command(original));
});

await check('caller mutation of a completed receipt cannot corrupt later idempotent replies', async () => {
    const f = fixture();
    const request = { commandId: 'command:receipt', type: 'plan.create', ref: { runId: f.runId, planId: 'plan:receipt' }, payload: { id: 'plan:receipt', objective: 'original receipt', members: ['A'], tasks: [] } };
    const first = await f.ports.A.command(request);
    const expected = structuredClone(first);
    try { first.value.objective = 'caller mutation'; } catch { /* immutable receipt is an acceptable boundary */ }
    assert.deepEqual(await f.ports.A.command(structuredClone(request)), expected, 'idempotent reply was mutated by an earlier caller');
    assert.equal((await f.query('plan.get', request.ref)).objective, 'original receipt');
});

const failures = results.filter(result => !result.ok);
console.log(JSON.stringify({ ok: failures.length === 0, offline: true, realMinecraft: false, realLlmInvoked: false, checks: results.length, passed: results.length - failures.length, failed: failures.length, results }, null, 2));
if (failures.length) process.exitCode = 1;
