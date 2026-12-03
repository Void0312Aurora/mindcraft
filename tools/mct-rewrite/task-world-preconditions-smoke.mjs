// Independent integration gate: real Authority + registered reader/Bootstrap.
// No server, model, network, keys, inferred replenishment, or scripted retry.
import assert from 'node:assert/strict';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { LocalCoordinationPort } from '../../src/mct/coordination/port.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { isObservedEvidence } from '../../src/mct/verification/index.js';

const results = []; let fixtures = 0;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const bounded = (promise, label, timeoutMs = 5000) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms`)), timeoutMs); })]).finally(() => clearTimeout(timer)); };
const check = async (name, operation) => { try { await bounded(operation(), name, 7000); results.push({ name, ok: true }); } catch (error) { results.push({ name, ok: false, message: error.message, stack: error.stack }); } };
const yes = result => { assert.equal(result?.ok, true, JSON.stringify(result)); return result.value; };
const no = (result, code) => { assert.equal(result?.ok, false, JSON.stringify(result)); if (code) assert.equal(result.error?.code, code, JSON.stringify(result)); return result.error; };
const inv = (id, subject = 'A') => ({ id, type: 'inventory', subject, item: 'stone', min: 3, dimension: 'overworld' });
const hp = id => ({ id, type: 'health', subject: 'A', min: 1, dimension: 'overworld' });
const spec = (id, extra = {}) => ({ id, objective: `Explicit model task ${id}`, assignee: 'A', acceptance: [hp(`${id}:acceptance`)], ...extra });
function fixture({ bootstrap = false, participants = ['A'] } = {}) {
    const runId = `run:task-world-conditions:${++fixtures}`, now = 1000;
    const authority = new CoordinationAuthorityService({ runId, members: participants, now: () => now });
    const ports = Object.fromEntries(participants.map(actorId => [actorId, new LocalCoordinationPort({ authority, identity: { actorId, roles: ['agent'] } })]));
    const worlds = Object.fromEntries(participants.map(actor => [actor, { dimension: 'overworld', position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: [{ name: 'stone', count: 3 }] }]));
    let commands = 0, observations = 0, reads = 0, sdkEffects = 0, sdkDrained = true, readHook = null;
    const next = () => `command:${++commands}`;
    const produce = actor => ({ complete: true, evidence: [{ id: `${runId}:evidence:${++observations}`, runId, agentId: actor, worldSubjectId: actor, kind: 'world_state', observedAt: now, worldTick: 20, snapshotId: `snapshot:${actor}:${observations}`, complete: true, confidence: 1, data: structuredClone(worlds[actor]) }] });
    const reader = async request => { reads++; const captured = produce(request.agentId ?? 'A'); if (readHook) await readHook(request); return captured; };
    let runtime = null;
    if (bootstrap) {
        runtime = new ProductionBootstrap({ runId, agentId: 'A', members: participants, coordinationAuthority: authority, now: () => now, autoObserveWorld: false,
            worldEvidenceAdapter: { read: request => reader({ ...request, agentId: 'A' }), close() {} },
            drivers: { wait: async () => { sdkEffects++; return { waitedMs: 0 }; } },
            modelProvider: { async generate() { throw new Error('The offline precondition test must not call a model'); } } });
        runtime.start();
    }
    for (const actor of participants) {
        if (bootstrap && actor === 'A') continue;
        authority.registerWorldReader({ agentId: actor, reader: request => reader({ ...request, agentId: actor }) });
        authority.registerAgentEndpoint({ agentId: actor, isDrained: () => sdkDrained });
    }
    authority.openGoal({ id: 'goal:root', objective: 'Each participant currently holds three stones.', participants, acceptance: [inv('root:stones', 'each')], constraints: [], maxAgeMs: 5000 });
    const planRef = { runId, goalId: 'goal:root', planId: 'plan:work' };
    const ref = taskId => ({ ...planRef, taskId });
    const command = (type, address, payload = {}, actor = 'A', options = {}) => ports[actor].command({ commandId: next(), type, ref: address, payload, ...options });
    const query = async (type, address = planRef) => yes(await ports.A.query({ type, ref: address }));
    const open = async tasks => {
        yes(await command('plan.create', planRef, { id: planRef.planId, goalId: 'goal:root', objective: 'LLM-owned task graph', members: participants, tasks }));
        for (const actor of participants) yes(await command('plan.commit', planRef, {}, actor));
        for (const task of tasks) yes(await command('task.commit', ref(task.id), {}, task.assignee ?? 'A'));
    };
    const claim = async taskId => yes(await command('task.claim', ref(taskId), { ttlMs: 60000 }));
    const verify = (taskId, lease, extra = {}) => command('task.verify', ref(taskId), { leaseId: lease.id, fence: lease.fence, ...extra });
    const action = (taskId, lease, id) => ({ taskId, ref: ref(taskId), payload: { actionId: id, intentId: `intent:${id}`, runtimeGeneration: 1, leaseId: lease.id, fence: lease.fence } });
    const admit = async action => yes(await command('action.admit', action.ref, action.payload));
    const start = action => command('action.started', action.ref, action.payload);
    const finish = async action => yes(await command('action.result', action.ref, { ...action.payload, result: { ok: true, status: 'succeeded' } }));
    const physicalStart = async action => { const result = await start(action); if (result.ok) sdkEffects++; return result; };
    const trusted = () => authority.evidenceStore.all().filter(isObservedEvidence).length;
    const rootVerify = () => command('goal.verify', { runId, goalId: 'goal:root' });
    return { authority, ports, runId, now, worlds, next, planRef, ref, command, query, open, claim, verify, action, admit, start, finish, physicalStart, rootVerify, trusted,
        get bootstrap() { return runtime; }, get reads() { return reads; }, get sdkEffects() { return sdkEffects; }, setDrained(value) { sdkDrained = value; }, setReadHook(hook) { readHook = hook; }, close() { runtime?.dispose(); } };
}
function failedPrecondition(result) {
    const error = no(result, 'PRECONDITION_FAILED');
    assert.equal(error.result?.verified, false, 'PRECONDITION_FAILED must expose the authority fact result to the next model turn');
    assert.ok(Array.isArray(error.result.criteria) && error.result.criteria.length > 0, 'fact failure must retain typed criterion outcomes');
    return error;
}

await check('current Task preconditions stop the actual Bootstrap SDK driver and retain model feedback', async () => {
    const f = fixture({ bootstrap: true });
    try {
        await f.open([spec('task:consume', { preconditions: [inv('need-stone')] })]); const lease = await f.claim('task:consume');
        f.worlds.A.inventory = [];
        const result = await bounded(f.bootstrap.execute({ intentId: 'intent:blocked-sdk', choice: { capability: 'wait', input: { durationMs: 0 } }, status: 'accepted' }, { taskRef: f.ref('task:consume'), lease }), 'guarded Bootstrap action');
        assert.equal(f.sdkEffects, 0, 'failed world conditions reached the SDK driver');
        assert.equal(result.result?.ok, false, JSON.stringify(result)); assert.equal(result.result?.error?.code, 'PRECONDITION_FAILED', JSON.stringify(result));
        assert.equal(result.result?.error?.result?.verified, false, 'Bootstrap dropped typed fact feedback before the model could observe it');
        assert.equal(f.reads, 1, 'failed precondition was automatically retried or supplemented');
        assert.equal(f.authority.snapshot().actions.filter(action => action.status === 'running').length, 0);
    } finally { f.close(); }
});
await check('fresh conditions satisfied allow exactly one explicit SDK action', async () => {
    const f = fixture({ bootstrap: true });
    try {
        await f.open([spec('task:ready', { preconditions: [inv('need-stone')], holds: [hp('stay-alive')] })]); const lease = await f.claim('task:ready');
        const result = await bounded(f.bootstrap.execute({ intentId: 'intent:allowed-sdk', choice: { capability: 'wait', input: { durationMs: 0 } }, status: 'accepted' }, { taskRef: f.ref('task:ready'), lease }), 'allowed Bootstrap action');
        assert.equal(result.result?.ok, true, JSON.stringify(result)); assert.equal(f.sdkEffects, 1); assert.equal(f.reads, 1);
    } finally { f.close(); }
});
await check('historical material completion stays verified after consumption but successor preconditions block', async () => {
    const f = fixture(); await f.open([spec('material', { acceptance: [inv('material:acceptance')] }), spec('craft', { dependencies: ['material'], preconditions: [inv('craft:precondition')] })]);
    const material = await f.claim('material'); assert.equal(yes(await f.verify('material', material)).result.verified, true);
    const history = await f.query('task.get', f.ref('material')); const lease = await f.claim('craft'); f.worlds.A.inventory = [];
    const action = f.action('craft', lease, 'action:blocked-after-consumption'); await f.admit(action); failedPrecondition(await f.physicalStart(action));
    assert.equal(f.sdkEffects, 0); const kept = await f.query('task.get', f.ref('material'));
    assert.equal(kept.status, 'verified'); assert.deepEqual(kept.verification, history.verification); assert.equal(kept.revision, history.revision);
    assert.equal(yes(await f.rootVerify()).verified, false, 'historical child success replaced fresh root acceptance');
});
await check('dependency explicit holds gate successor despite historical completion', async () => {
    const f = fixture(); await f.open([spec('material', { acceptance: [hp('material:acceptance')], holds: [inv('material:hold')] }), spec('craft', { dependencies: ['material'] })]);
    const material = await f.claim('material'); assert.equal(yes(await f.verify('material', material)).result.verified, true);
    const lease = await f.claim('craft'); f.worlds.A.inventory = [];
    const action = f.action('craft', lease, 'action:dependency-hold'); await f.admit(action); failedPrecondition(await f.physicalStart(action));
    assert.equal(f.sdkEffects, 0); assert.equal((await f.query('task.get', f.ref('material'))).status, 'verified');
});
await check('dependency holdmode acceptance is freshly rechecked without rolling history back', async () => {
    const f = fixture(); await f.open([spec('delivery', { acceptance: [inv('delivery:acceptance')], verificationMode: 'hold' }), spec('use-delivery', { dependencies: ['delivery'] })]);
    const delivery = await f.claim('delivery'); assert.equal(yes(await f.verify('delivery', delivery)).result.verified, true);
    const lease = await f.claim('use-delivery'); f.worlds.A.inventory = [];
    const action = f.action('use-delivery', lease, 'action:dependency-holdmode'); await f.admit(action); failedPrecondition(await f.physicalStart(action));
    assert.equal(f.sdkEffects, 0); assert.equal((await f.query('task.get', f.ref('delivery'))).status, 'verified');
});
await check('unverified Task holds describe its deliverable and do not prevent producing it', async () => {
    const f = fixture(); await f.open([spec('produce-hold', { holds: [inv('own:future-hold')] })]); const lease = await f.claim('produce-hold'); f.worlds.A.inventory = [];
    const action = f.action('produce-hold', lease, 'action:produce-own-hold'); await f.admit(action); yes(await f.physicalStart(action)); await f.finish(action); assert.equal(f.sdkEffects, 1);
    assert.notEqual((await f.query('task.get', f.ref('produce-hold'))).status, 'verified');
});
await check('completed hold protects later actions in the same root even without a dependency edge', async () => {
    const f = fixture(); await f.open([spec('delivery', { holds: [inv('delivery:hold')] }), spec('unrelated-later')]);
    const delivery = await f.claim('delivery'); assert.equal(yes(await f.verify('delivery', delivery)).result.verified, true);
    const lease = await f.claim('unrelated-later'); f.worlds.A.inventory = [];
    const action = f.action('unrelated-later', lease, 'action:preserve-completed-delivery'); await f.admit(action); failedPrecondition(await f.physicalStart(action)); assert.equal(f.sdkEffects, 0);
    assert.equal((await f.query('task.get', f.ref('delivery'))).status, 'verified');
});
await check('all dependency holds participate rather than only the first dependency', async () => {
    const f = fixture(); await f.open([spec('first', { holds: [hp('first:hold')] }), spec('second', { holds: [inv('second:hold')] }), spec('after-both', { dependencies: ['first', 'second'] })]);
    for (const id of ['first', 'second']) { const lease = await f.claim(id); assert.equal(yes(await f.verify(id, lease)).result.verified, true); }
    const lease = await f.claim('after-both'); f.worlds.A.inventory = [];
    const action = f.action('after-both', lease, 'action:all-dependency-holds'); await f.admit(action); failedPrecondition(await f.physicalStart(action)); assert.equal(f.sdkEffects, 0);
});
await check('a purely historical dependency without holds does not silently become a current hold', async () => {
    const f = fixture(); await f.open([spec('material', { acceptance: [inv('material:historical')] }), spec('later', { dependencies: ['material'] })]);
    const material = await f.claim('material'); assert.equal(yes(await f.verify('material', material)).result.verified, true);
    const lease = await f.claim('later'); f.worlds.A.inventory = [];
    const action = f.action('later', lease, 'action:history-is-not-hold'); await f.admit(action); yes(await f.physicalStart(action)); await f.finish(action);
    assert.equal(f.sdkEffects, 1); assert.equal((await f.query('task.get', f.ref('material'))).status, 'verified'); assert.equal(yes(await f.rootVerify()).verified, false);
});
await check('Task world IO rejects a second body epoch even when its task revision stays identical', async () => {
    const f = fixture(); await f.open([spec('running')]); const lease = await f.claim('running');
    const one = f.action('running', lease, 'action:first-epoch'), two = f.action('running', lease, 'action:second-epoch');
    await f.admit(one); yes(await f.start(one)); await f.finish(one); await f.admit(two);
    const revision = (await f.query('task.get', f.ref('running'))).revision, beforeTrusted = f.trusted();
    const entered = deferred(), release = deferred(); f.setReadHook(async () => { entered.resolve(); await release.promise; });
    const pending = f.verify('running', lease);
    try {
        await bounded(entered.promise, 'task verification entered reader');
        yes(await f.start(two)); await f.finish(two);
        assert.equal((await f.query('task.get', f.ref('running'))).revision, revision, 'fixture must isolate bodyEpoch instead of task revision');
    } finally { release.resolve(); }
    no(await pending, 'STALE_VERIFICATION'); assert.equal(f.trusted(), beforeTrusted); assert.notEqual((await f.query('task.get', f.ref('running'))).status, 'verified');
});
await check('root verify blocks a running required body even if its SDK drain probe says true', async () => {
    const f = fixture(); await f.open([spec('running')]); const lease = await f.claim('running');
    const action = f.action('running', lease, 'action:running-but-probe-true'); await f.admit(action); yes(await f.start(action));
    const reads = f.reads, beforeTrusted = f.trusted(); no(await f.rootVerify(), 'SDK_DRAINING');
    assert.equal(f.reads, reads, 'root read started despite a running required body'); assert.equal(f.trusted(), beforeTrusted);
});
await check('a non-requester required body also blocks root freshness', async () => {
    const f = fixture({ participants: ['A', 'B'] }); await f.open([spec('body-B', { assignee: 'B', acceptance: [{ type: 'health', subject: 'B', min: 1, dimension: 'overworld' }] })]);
    const lease = yes(await f.command('task.claim', f.ref('body-B'), { ttlMs: 60000 }, 'B'));
    const action = f.action('body-B', lease, 'action:B-running'); yes(await f.command('action.admit', action.ref, action.payload, 'B')); yes(await f.command('action.started', action.ref, action.payload, 'B'));
    const reads = f.reads; no(await f.rootVerify(), 'SDK_DRAINING'); assert.equal(f.reads, reads);
});
await check('root get is historical but a body action during new root IO invalidates commit with zero trusted insertion', async () => {
    const f = fixture(); await f.open([spec('body')]); const lease = await f.claim('body');
    const one = f.action('body', lease, 'action:root-before'), two = f.action('body', lease, 'action:root-during');
    await f.admit(one); yes(await f.start(one)); await f.finish(one); const historic = yes(await f.rootVerify()); assert.equal(historic.verified, true); await f.admit(two);
    const beforeTrusted = f.trusted(), revision = (await f.query('task.get', f.ref('body'))).revision;
    const entered = deferred(), release = deferred(); f.setReadHook(async () => { entered.resolve(); await release.promise; });
    const pending = f.rootVerify();
    try {
        await bounded(entered.promise, 'root verification entered reader');
        yes(await f.start(two)); await f.finish(two);
        assert.equal((await f.query('task.get', f.ref('body'))).revision, revision);
        assert.deepEqual((await f.query('goal.get', { runId: f.runId, goalId: 'goal:root' })).lastVerification, historic);
    } finally { release.resolve(); }
    no(await pending, 'STALE_GOAL_VERIFICATION'); assert.equal(f.trusted(), beforeTrusted);
    assert.deepEqual((await f.query('goal.get', { runId: f.runId, goalId: 'goal:root' })).lastVerification, historic);
});
await check('plan revise cannot escape an old SDK drain after its lease has already been released', async () => {
    const f = fixture(); await f.open([spec('old')]); const lease = await f.claim('old');
    const action = f.action('old', lease, 'action:old-sdk'); await f.admit(action); yes(await f.start(action)); f.setDrained(false);
    yes(await f.command('task.release', f.ref('old'), { leaseId: lease.id, fence: lease.fence }));
    const before = await f.query('plan.get'); assert.equal(before.tasks[0].lease, null);
    no(await f.command('plan.revise', f.planRef, { tasks: [spec('replacement')] }, 'A', { expectedRevision: before.revision }), 'SDK_DRAINING');
    assert.deepEqual(await f.query('plan.get'), before, 'failed drain-gated revision changed the graph or its revisions');
});
await check('typed Task verification rejects client evidenceIds, verified and claim before any world read', async () => {
    const f = fixture(); await f.open([spec('typed')]); const lease = await f.claim('typed'); const beforeTrusted = f.trusted(), reads = f.reads;
    for (const extra of [{ evidenceIds: [] }, { evidenceIds: ['client-evidence'] }, { verified: true }, { claim: { type: 'world_state', verified: true } }, { verification: { verified: true } }]) no(await f.verify('typed', lease, extra), 'PROOF_NOT_ACCEPTED');
    assert.equal(f.reads, reads); assert.equal(f.trusted(), beforeTrusted); assert.notEqual((await f.query('task.get', f.ref('typed'))).status, 'verified');
});
await check('invalid typed create and revise validate the whole spec atomically', async () => {
    const f = fixture(); const plansBefore = await f.query('plan.list', { runId: f.runId });
    no(await f.command('plan.create', f.planRef, { id: f.planRef.planId, goalId: 'goal:root', objective: 'invalid batch', members: ['A'], tasks: [spec('valid-first'), spec('invalid-later', { holds: [{ type: 'code', code: 'return true' }] })] }));
    assert.deepEqual(await f.query('plan.list', { runId: f.runId }), plansBefore);
    await f.open([spec('original')]); const before = await f.query('plan.get');
    no(await f.command('plan.revise', f.planRef, { tasks: [spec('valid-new'), spec('invalid-new', { preconditions: [true] })] }, 'A', { expectedRevision: before.revision }));
    assert.deepEqual(await f.query('plan.get'), before, 'invalid later criterion partially rewrote the task graph');
});

await check('unknown inventory is failed fresh feedback, not inferred empty or an automatic retry', async () => {
    const f = fixture(); await f.open([spec('unknown', { preconditions: [inv('need-known')] })]); const lease = await f.claim('unknown');
    f.worlds.A.inventory = null;
    const action = f.action('unknown', lease, 'action:unknown-world'); await f.admit(action); const reads = f.reads;
    const failure = failedPrecondition(await f.physicalStart(action));
    assert.equal(failure.result.truth, 'unknown'); assert.equal(f.sdkEffects, 0); assert.equal(f.reads - reads, 1);
});
await check('another participant is freshly read for an explicit action precondition', async () => {
    const f = fixture({ participants: ['A', 'B'] }); await f.open([spec('A-uses-B', { preconditions: [inv('B:must-deliver', 'B')] })]); const lease = await f.claim('A-uses-B');
    f.worlds.B.inventory = [];
    const action = f.action('A-uses-B', lease, 'action:B-condition'); await f.admit(action);
    const failure = failedPrecondition(await f.physicalStart(action));
    assert.equal(failure.result.criteria[0].subjects[0].agentId, 'B'); assert.equal(f.sdkEffects, 0); assert.equal(f.reads, 1);
});
async function addPlan(f, { planId, goalId = 'goal:root', tasks }) {
    const address = { runId: f.runId, goalId, planId };
    yes(await f.command('plan.create', address, { id: planId, goalId, objective: 'Another explicit plan', members: ['A'], tasks }));
    yes(await f.command('plan.commit', address));
    for (const task of tasks) yes(await f.command('task.commit', { ...address, taskId: task.id }));
    return { address, ref: taskId => ({ ...address, taskId }) };
}
await check('completed holds protect another plan of the same root without a dependency edge', async () => {
    const f = fixture(); await f.open([spec('delivery', { holds: [inv('delivery:shared-hold')] })]); const delivery = await f.claim('delivery'); assert.equal(yes(await f.verify('delivery', delivery)).result.verified, true);
    const other = await addPlan(f, { planId: 'plan:other', tasks: [spec('other-body')] });
    const ref = other.ref('other-body'), lease = yes(await f.command('task.claim', ref, { ttlMs: 60000 }));
    const payload = { actionId: 'action:cross-plan', intentId: 'intent:cross-plan', leaseId: lease.id, fence: lease.fence, runtimeGeneration: 1 };
    yes(await f.command('action.admit', ref, payload)); f.worlds.A.inventory = [];
    failedPrecondition(await f.command('action.started', ref, payload)); assert.equal((await f.query('task.get', f.ref('delivery'))).status, 'verified');
});
await check('completed hold in another root never becomes an implicit cross-root constraint', async () => {
    const f = fixture(); await f.open([spec('normal')]);
    f.authority.openGoal({ id: 'goal:other', objective: 'Other independent immutable root', participants: ['A'], acceptance: [hp('other-root-health')], constraints: [], maxAgeMs: 5000 });
    const other = await addPlan(f, { planId: 'plan:other-root', goalId: 'goal:other', tasks: [spec('delivery', { holds: [inv('other-root-hold')] })] });
    const ref = other.ref('delivery'), lease = yes(await f.command('task.claim', ref, { ttlMs: 60000 }));
    assert.equal(yes(await f.command('task.verify', ref, { leaseId: lease.id, fence: lease.fence })).result.verified, true);
    const currentLease = await f.claim('normal'); f.worlds.A.inventory = [];
    const action = f.action('normal', currentLease, 'action:independent-root'); await f.admit(action); yes(await f.physicalStart(action)); await f.finish(action); assert.equal(f.sdkEffects, 1);
});
await check('criterion IDs local to different completed Tasks do not collide during hold composition', async () => {
    const f = fixture(); await f.open([spec('first', { holds: [inv('same-local-id')] }), spec('second', { holds: [hp('same-local-id')] }), spec('after', { preconditions: [hp('same-local-id')] })]);
    for (const id of ['first', 'second']) { const lease = await f.claim(id); assert.equal(yes(await f.verify(id, lease)).result.verified, true); }
    const lease = await f.claim('after'), action = f.action('after', lease, 'action:scoped-criterion-id'); await f.admit(action);
    yes(await f.physicalStart(action)); await f.finish(action); assert.equal(f.sdkEffects, 1);
});

await check('acceptance and holds of one Task can share a local ID without inventing a proof route', async () => {
    const f = fixture(); await f.open([spec('delivery', { acceptance: [hp('local')], holds: [inv('local')] })]); const lease = await f.claim('delivery');
    const verdict = yes(await f.verify('delivery', lease)); assert.equal(verdict.result.verified, true, JSON.stringify(verdict));
    assert.equal(verdict.result.criteria.length, 2); assert.equal(new Set(verdict.result.criteria.map(row => row.id)).size, 2);
    assert.ok(verdict.result.criteria.every(row => row.id.endsWith('local')), 'composed criterion IDs must preserve their local suffix for model feedback');
    assert.equal((await f.query('task.get', f.ref('delivery'))).status, 'verified');
});

const failed = results.filter(result => !result.ok);
console.log(JSON.stringify({ ok: failed.length === 0, offline: true, realMinecraft: false, realLlmInvoked: false, cases: results.length, passed: results.length - failed.length, failed: failed.length, results }));
if (failed.length) process.exitCode = 1;
