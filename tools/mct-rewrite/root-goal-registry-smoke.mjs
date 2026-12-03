import assert from 'node:assert/strict';
import { EvidenceStore, isObservedEvidence } from '../../src/mct/verification/index.js';
import { RootGoalRegistry } from '../../src/mct/goals/index.js';

const cases = []; let sequence = 0;
const check = async (name, fn) => { await fn(); cases.push(name); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const contract = changes => ({ id: 'goal:delivery', objective: 'Both participants currently hold three stones.', participants: ['A', 'B'], acceptance: [{ id: 'stone', type: 'inventory', subject: 'each', item: 'stone', min: 3, dimension: 'overworld' }], constraints: [], maxAgeMs: 5000, ...changes });
const source = (agentId, now, data = {}, changes = {}) => ({ complete: true, evidence: [{ id: `world:${++sequence}`, runId: 'run:root', agentId, worldSubjectId: agentId, kind: 'world_state', observedAt: now, confidence: 1, snapshotId: `${agentId}:snap:${sequence}`, worldTick: now, complete: true, data: { dimension: 'overworld', inventory: [{ name: 'stone', count: 3 }], ...data }, ...changes }] });
function harness({ reader = null, clock = 10000 } = {}) {
    let now = clock, queue = Promise.resolve(), locked = false, version = 1;
    const store = new EvidenceStore(), events = [], reads = [];
    const epochs = { A: 0, B: 0 };
    const serialize = operation => {
        const next = queue.then(async () => { assert.equal(locked, false); locked = true; try { return await operation(); } finally { locked = false; } });
        queue = next.catch(() => {}); return next;
    };
    const registry = new RootGoalRegistry({ runId: 'run:root', now: () => now, evidenceStore: store, serialize,
        captureGuard({ participants }) { assert.equal(locked, true); return { version, epochs: Object.fromEntries(participants.map(id => [id, epochs[id]])) }; },
        assertGuard(snapshot) { assert.equal(locked, true); return snapshot.version === version && Object.entries(snapshot.epochs).every(([id, value]) => epochs[id] === value); },
        async readWorld(request) { assert.equal(locked, false, 'SDK I/O must occur outside the authority queue'); reads.push({ ...request }); return reader ? reader(request) : source(request.agentId, now); },
        publish(type, payload) { events.push({ type, payload: structuredClone(payload) }); },
    });
    return { registry, store, events, reads, epochs, serialize, setNow(value) { now = value; }, bumpTask() { version++; } };
}
const verify = h => h.registry.verify({ goalId: 'goal:delivery', actorId: 'A' });

await check('host-open-freezes-contract-and-exposes-only-readonly-records', async () => {
    const h = harness(), input = contract(); const opened = h.registry.open(input);
    input.acceptance[0].min = 0;
    assert.equal(h.registry.get(input.id).contract.acceptance[0].min, 3); assert.equal(opened.lastVerification, null);
    assert.throws(() => { opened.contract.participants.push('C'); }, TypeError);
    assert.throws(() => h.registry.open(contract()), error => error.code === 'GOAL_ALREADY_OPEN');
    assert.equal(h.registry.list().length, 1); assert.equal(h.registry.snapshot().runId, 'run:root'); assert.equal(h.registry.get('missing'), null);
    assert.equal(h.events[0].type, 'goal.opened'); assert.equal(h.store.size, 0);
});
await check('full-current-root-conjunction-commits-shared-independent-evidence', async () => {
    const h = harness(); h.registry.open(contract()); const result = await verify(h);
    assert.equal(result.verified, true); assert.equal(result.checkedAt, 10000); assert.equal(result.criteria.length, 1); assert.equal(result.evidenceIds.length, 2);
    assert.equal(h.store.size, 2); assert.ok(h.store.all().every(isObservedEvidence));
    assert.ok(h.store.all().every(item => item.metadata.goalRef.goalId === 'goal:delivery' && item.metadata.goalRef.runId === 'run:root'));
    assert.deepEqual(h.reads.map(row => ({ agentId: row.agentId, requirements: row.requirements })), [{ agentId: 'A', requirements: ['inventory'] }, { agentId: 'B', requirements: ['inventory'] }]);
    assert.equal(h.registry.get('goal:delivery').lastVerification.id, result.id); assert.equal(h.events.at(-1).type, 'goal.verification.completed');
});
await check('later-resource-consumption-invalidates-a-prior-success-without-rewriting-history', async () => {
    let consumed = false;
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, consumed && agentId === 'B' ? { inventory: [] } : {}) });
    h.registry.open(contract()); const before = await verify(h); assert.equal(before.verified, true);
    consumed = true; const after = await verify(h); assert.equal(after.verified, false); assert.equal(after.truth, 'false');
    assert.equal(before.verified, true); assert.equal(h.registry.get('goal:delivery').verificationCount, 2); assert.equal(h.registry.get('goal:delivery').lastVerification.id, after.id);
});
await check('constraints-are-current-and-not-a-client-true-or-child-task-shortcut', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, { health: agentId === 'B' ? 4 : 20, childTaskVerified: true, verified: true }) });
    h.registry.open(contract({ constraints: [{ type: 'health', subject: 'each', dimension: 'overworld', min: 10 }] }));
    const result = await verify(h); assert.equal(result.verified, false); assert.equal(result.constraints[0].truth, 'false');
    await assert.rejects(() => h.registry.verify({ goalId: 'goal:delivery', actorId: 'A', verified: true }), error => error.code === 'INVALID_GOAL_CONTRACT');
});
await check('body-action-race-between-read-and-commit-leaves-no-evidence-or-verdict', async () => {
    const release = deferred(), started = deferred();
    const h = harness({ reader: async ({ agentId }) => { started.resolve(); await release.promise; return source(agentId, 10000); } });
    h.registry.open(contract()); const pending = verify(h); await started.promise;
    await h.serialize(() => { h.epochs.A++; }); release.resolve();
    await assert.rejects(pending, error => error.code === 'STALE_GOAL_VERIFICATION');
    assert.equal(h.store.size, 0); assert.equal(h.registry.get('goal:delivery').lastVerification, null); assert.equal(h.events.length, 1);
});
await check('task-revision-race-also-invalidates-before-shared-append', async () => {
    const release = deferred(), started = deferred();
    const h = harness({ reader: async ({ agentId }) => { started.resolve(); await release.promise; return source(agentId, 10000); } });
    h.registry.open(contract()); const pending = verify(h); await started.promise;
    await h.serialize(() => h.bumpTask()); release.resolve();
    await assert.rejects(pending, error => error.code === 'STALE_GOAL_VERIFICATION'); assert.equal(h.store.size, 0);
});
await check('aborted-world-read-is-never-committed', async () => {
    const release = deferred(), started = deferred(), controller = new AbortController();
    const h = harness({ reader: async ({ agentId }) => { started.resolve(); await release.promise; return source(agentId, 10000); } });
    h.registry.open(contract()); const pending = h.registry.verify({ goalId: 'goal:delivery', actorId: 'A', signal: controller.signal });
    await started.promise; controller.abort(); release.resolve(); await assert.rejects(pending, error => error.name === 'AbortError');
    assert.equal(h.store.size, 0); assert.equal(h.registry.get('goal:delivery').lastVerification, null);
});
await check('later-invalid-participant-batch-is-atomic-before-shared-store', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, agentId === 'B' ? { confidence: 2 } : {}) });
    h.registry.open(contract()); await assert.rejects(verify(h), TypeError); assert.equal(h.store.size, 0); assert.equal(h.registry.get('goal:delivery').verificationCount, 0);
});
await check('cross-participant-duplicate-evidence-id-does-not-partially-append', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, { id: 'same-id' }) });
    h.registry.open(contract()); await assert.rejects(verify(h), error => error.code === 'DUPLICATE_EVIDENCE_ID'); assert.equal(h.store.size, 0);
});
await check('host-reader-may-bind-absent-subject-but-never-relabel-another-agent', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, { agentId: agentId === 'A' ? 'B' : 'A' }) });
    h.registry.open(contract()); await assert.rejects(verify(h), error => error.code === 'WORLD_EVIDENCE_SUBJECT_MISMATCH'); assert.equal(h.store.size, 0);
    const absent = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, { agentId: null, worldSubjectId: null }) });
    absent.registry.open(contract()); assert.equal((await verify(absent)).verified, true);
});
await check('another-run-is-not-rebranded-as-this-goal', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, { runId: 'another-run' }) });
    h.registry.open(contract()); await assert.rejects(verify(h), error => error.code === 'WORLD_EVIDENCE_RUN_MISMATCH'); assert.equal(h.store.size, 0);
});
await check('unknown-and-source-partial-remain-inconclusive-after-authenticated-ingest', async () => {
    for (const partial of [false, true]) {
        const h = harness({ reader: ({ agentId }) => ({ ...source(agentId, 10000, partial ? {} : { inventory: null }), complete: !partial }) });
        h.registry.open(contract()); const result = await verify(h); assert.equal(result.truth, 'unknown'); assert.equal(result.verified, false);
        assert.equal(h.store.size, 2); assert.equal(h.registry.get('goal:delivery').verificationCount, 1);
    }
});
await check('commit-time-staleness-is-measured-after-slow-io', async () => {
    const h = harness({ reader: ({ agentId }) => { h.setNow(16000); return source(agentId, 10000); } });
    h.registry.open(contract()); const result = await verify(h); assert.equal(result.truth, 'unknown'); assert.ok(result.reasons.includes('time_stale'));
});
await check('no-request-dimension-substitution-and-no-default-guard-constructor', async () => {
    assert.throws(() => new RootGoalRegistry({ runId: 'run', evidenceStore: new EvidenceStore(), readWorld() {} }), error => error.code === 'INVALID_GOAL_REGISTRY');
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, { dimension: null }) });
    h.registry.open(contract()); assert.equal((await verify(h)).truth, 'unknown');
});
await check('older-overlapping-request-cannot-overwrite-a-newer-committed-result', async () => {
    const release = deferred(), started = deferred(); let read = 0;
    const h = harness({ reader: async ({ agentId }) => { const index = read++; if (index < 2) { started.resolve(); await release.promise; } return source(agentId, 10000); } });
    h.registry.open(contract()); const old = verify(h); await started.promise;
    const newer = await verify(h); assert.equal(newer.verified, true); release.resolve();
    await assert.rejects(old, error => error.code === 'STALE_GOAL_VERIFICATION'); assert.equal(h.store.size, 2);
    assert.equal(h.registry.get('goal:delivery').lastVerification.id, newer.id);
});
await check('block-requests-are-bounded-and-only-declared-positions-are-read', async () => {
    const h = harness({ reader: request => source(request.agentId, 10000, { blocks: request.blocks.map(position => ({ position, name: 'stone' })) }) });
    h.registry.open(contract({ acceptance: [{ type: 'block', subject: 'A', dimension: 'overworld', position: { x: 1, y: 63, z: 2 }, block: 'stone' }] }));
    const result = await verify(h); assert.equal(result.verified, true); assert.equal(h.reads.length, 1); assert.deepEqual(h.reads[0].blocks, [{ x: 1, y: 63, z: 2 }]);
});
await check('preexisting-store-report-and-child-claim-never-satisfy-a-current-root', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, { inventory: null, verified: true, childVerified: true }) });
    h.store.appendReported({ ...source('A', 10000).evidence[0], trust: 'observed', independent: true });
    h.registry.open(contract()); const result = await verify(h); assert.equal(result.truth, 'unknown');
    assert.equal(result.evidenceIds.length, 2); assert.equal(h.store.size, 3);
});
await check('existing-shared-id-conflict-is-atomic-and-keeps-last-result-unset', async () => {
    const h = harness({ reader: ({ agentId }) => source(agentId, 10000, {}, { id: agentId === 'B' ? 'already-recorded' : 'staged-unique' }) });
    h.store.appendReported({ id: 'already-recorded', kind: 'reported', data: {} });
    h.registry.open(contract()); await assert.rejects(verify(h), error => error.code === 'DUPLICATE_EVIDENCE_ID');
    assert.equal(h.store.size, 1); assert.equal(h.store.get('staged-unique'), null); assert.equal(h.registry.get('goal:delivery').lastVerification, null);
});
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, cases: cases.length, tests: cases }));
