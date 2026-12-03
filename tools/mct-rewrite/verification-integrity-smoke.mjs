import assert from 'node:assert/strict';
import { EvidenceStore, VerificationPolicy, isObservedEvidence } from '../../src/mct/verification/index.js';
import { WorldEvidenceAdapter } from '../../src/mct/adapters/minecraft/world-evidence-adapter.js';

const tests = [];
async function check(name, fn) { await fn(); tests.push(name); }
const ref = { runId: 'run:integrity', planId: 'plan:one', taskId: 'task:delivery' };
const task = (acceptance = [{ type: 'world_state', key: 'health', min: 20 }]) => ({ id: ref.taskId, taskRef: ref, acceptance });
let sequence = 0;
const fact = (payload = { health: 20 }, changes = {}) => ({ id: `evidence:${++sequence}`, taskRef: ref, ...ref, worldSubjectId: 'A', agentId: 'A', kind: 'world_state', observedAt: 9900, confidence: 1, complete: true, payload: { dimension: 'overworld', ...payload }, ...changes });
const observed = (payload, changes) => new EvidenceStore().appendObserved(fact(payload, changes));
const policy = () => new VerificationPolicy({ now: () => 10000, maxAgeMs: 1000 });
const evaluate = (items, acceptance, options = {}) => policy().evaluate({ task: task(acceptance), claim: { type: 'world_state' }, evidence: items, ...options });
const no = result => assert.equal(result.verified, false, JSON.stringify(result));

await check('ordinary-ingestion-never-promotes-client-trust-labels', () => {
    const store = new EvidenceStore();
    const item = store.append(fact({ health: 20 }, { trust: 'observed', independent: true, provenance: 'external_verifier' }));
    assert.equal(item.trust, 'reported'); assert.equal(item.independent, false); assert.equal(isObservedEvidence(item), false);
    no(evaluate(store)); assert.equal(store.canVerify(), false); assert.equal(store.assertInvariants(), true);
});
await check('explicit-observed-store-views-are-trusted-and-immutable', () => {
    const store = new EvidenceStore(); const item = store.appendObserved(fact());
    assert.equal(isObservedEvidence(item), true); assert.equal(Object.isFrozen(item.payload), true);
    assert.throws(() => { item.payload.health = 0; }, TypeError);
    for (const view of [store.get(item.id), store.all()[0], store.list()[0], store.forTask(ref)[0], store.snapshot().items[0], store.independent()[0]]) assert.equal(isObservedEvidence(view), true);
    assert.equal(evaluate(store).verified, true); assert.equal(store.canVerify(), true); assert.equal(store.assertInvariants(), true);
});
await check('json-spread-and-structured-clone-do-not-carry-trust', () => {
    const trusted = observed();
    for (const value of [JSON.parse(JSON.stringify(trusted)), { ...trusted }, structuredClone(trusted)]) {
        assert.equal(isObservedEvidence(value), false); no(evaluate([value]));
    }
    const store = new EvidenceStore(); store.appendMany([trusted]); no(evaluate(store));
});
await check('task-ref-isolates-homonymous-tasks-and-rejects-ambiguous-short-id', () => {
    const store = new EvidenceStore();
    store.appendObserved(fact());
    const other = { ...ref, planId: 'plan:other' }; store.appendObserved(fact({ health: 20 }, { planId: other.planId, taskRef: other }));
    assert.equal(store.forTask(ref).length, 1); assert.equal(store.forTask(other).length, 1);
    assert.throws(() => store.forTask(ref.taskId), error => error.code === 'AMBIGUOUS_TASK_REF');
    assert.equal(store.forTask(ref.taskId, { runId: ref.runId, planId: ref.planId }).length, 1);
});
await check('wrong-and-missing-run-plan-task-association-do-not-match', () => {
    for (const field of ['runId', 'planId', 'taskId']) {
        const other = { ...ref, [field]: 'wrong' };
        no(evaluate([observed({ health: 20 }, { ...other, taskRef: other })]));
    }
    const store = new EvidenceStore(); store.appendObserved({ id: 'unscoped', kind: 'world_state', subjectId: ref.taskId, observedAt: 9900, confidence: 1, complete: true, payload: { health: 20 } }); no(evaluate(store));
});
await check('contradictory-address-aliases-are-not-normalized-away', () => {
    no(evaluate([observed({ health: 20 }, { runId: 'wrong-run' })]));
    no(evaluate([observed({ health: 20, task_id: 'wrong-task' })]));
    no(evaluate([observed({ health: 20 }, { metadata: { planId: 'wrong-plan' } })]));
});
await check('subject-and-dimension-are-required-when-declared', () => {
    const options = { context: { subjectId: 'A', dimension: 'minecraft:overworld' } };
    assert.equal(evaluate([observed()], undefined, options).verified, true);
    no(evaluate([observed({ health: 20 }, { agentId: 'B', worldSubjectId: 'B' })], undefined, options));
    no(evaluate([observed({ health: 20, dimension: 'the_nether' })], undefined, options));
    no(evaluate([observed({ health: 20, dimension: null })], undefined, options));
});
await check('spec-and-plan-revisions-are-bound-to-verification', () => {
    const options = { context: { taskRef: ref, specRevision: 3, planRevision: 4 } };
    const result = evaluate([observed({ health: 20 }, { specRevision: 3, planRevision: 4 })], undefined, options);
    assert.equal(result.verified, true); assert.equal(result.specRevision, 3); assert.equal(result.planRevision, 4); assert.deepEqual(result.taskRef, ref);
    no(evaluate([observed({ health: 20 }, { specRevision: 2, planRevision: 4 })], undefined, options));
    no(evaluate([observed()], undefined, options));
});
await check('action-result-and-report-do-not-satisfy-world-state', () => {
    no(evaluate([observed({ health: 20 }, { kind: 'action_result' })]));
    const store = new EvidenceStore(); store.appendReported(fact()); no(evaluate(store));
});
await check('empty-and-unsupported-acceptance-are-inconclusive', () => {
    no(evaluate([observed()], []));
    for (const acceptance of [[{ type: 'moon_state' }], [{ type: 'world_state', predicate: 'unknown/v1' }], [{ type: 'world_state', requiredScopes: ['moon'] }]]) no(evaluate([observed()], acceptance));
});
await check('unrelated-new-evidence-and-observations-cannot-refresh-old-inventory', () => {
    const acceptance = [{ type: 'world_state', key: 'inventory', equals: [] }];
    const old = observed({ inventory: [] }, { observedAt: 1000 });
    const fresh = observed({ health: 20 });
    const result = evaluate([old, fresh], acceptance, { observations: [{ id: 'new-self', observedAt: 10000, confidence: 1, value: { inventory: [] } }] });
    no(result); assert.ok(result.reasons.includes('evidence_stale')); assert.deepEqual(result.usedEvidenceIds, [old.id]);
});
await check('per-field-old-time-is-not-refreshed-by-wrapper-time', () => {
    const result = evaluate([observed({ inventory: [] }, { observedAt: 9999, coverage: { inventory: { complete: true, observedAt: 1000, confidence: 1, snapshotId: 'inv-old' } } })], [{ type: 'world_state', key: 'inventory', equals: [] }]);
    no(result); assert.ok(result.reasons.includes('evidence_stale'));
});
await check('missing-future-stale-and-low-confidence-facts-do-not-pass', () => {
    for (const changes of [{ observedAt: null }, { observedAt: 11000 }, { observedAt: 1 }, { confidence: 0.1 }, { confidence: null }]) no(evaluate([observed({ health: 20 }, changes)]));
});
await check('legal-time-evolution-selects-latest-snapshot-not-global-conflict', () => {
    const old = observed({ health: 10 }, { observedAt: 9200 }); const current = observed({ health: 20 });
    const result = evaluate([old, current]); assert.equal(result.verified, true); assert.deepEqual(result.conflicts, []); assert.deepEqual(result.usedEvidenceIds, [current.id]);
});
await check('latest-negative-state-does-not-fall-back-to-old-success', () => {
    const result = evaluate([observed({ health: 20 }, { observedAt: 9200 }), observed({ health: 0 })]);
    no(result); assert.equal(result.status, 'unverified');
});
await check('same-snapshot-conflicting-required-values-are-inconclusive', () => {
    const result = evaluate([observed({ health: 20 }, { snapshotId: 'atomic:1' }), observed({ health: 0 }, { snapshotId: 'atomic:1' })]);
    no(result); assert.equal(result.status, 'inconclusive'); assert.equal(result.conflicts.length, 2);
});
await check('unrelated-field-differences-do-not-create-global-conflict', () => {
    const result = evaluate([observed({ health: 20, inventory: [] }, { snapshotId: 'atomic:1' }), observed({ health: 20, inventory: [{ name: 'wood', count: 1 }] }, { snapshotId: 'atomic:1' })]);
    assert.equal(result.verified, true); assert.deepEqual(result.conflicts, []);
});
await check('requirements-cannot-be-assembled-from-incompatible-snapshots', () => {
    const result = evaluate([observed({ health: 20 }, { snapshotId: 'h:1' }), observed({ inventory: [] }, { snapshotId: 'i:1' })], [{ type: 'world_state', key: 'health', min: 20 }, { type: 'world_state', key: 'inventory', equals: [] }]);
    no(result); assert.equal(result.status, 'inconclusive');
});
await check('multiple-required-facts-may-share-one-authoritative-snapshot', () => {
    const result = evaluate([observed({ health: 20 }, { snapshotId: 'same', observedAt: 9800 }), observed({ inventory: [] }, { snapshotId: 'same', observedAt: 9900 })], [{ type: 'world_state', key: 'health', min: 20 }, { type: 'world_state', key: 'inventory', equals: [] }]);
    assert.equal(result.verified, true); assert.equal(result.snapshotId, 'same');
});
await check('complete-false-unknown-null-and-truncated-critical-scope-do-not-pass', () => {
    no(evaluate([observed({ health: 20 }, { complete: false })]));
    no(evaluate([observed({ health: null })]));
    no(evaluate([observed({ health: 20 }, { coverage: { health: { complete: false, observedAt: 9900, confidence: 1, snapshotId: 'h' } } })]));
});
await check('completeness-is-per-required-scope-not-unrelated-scope', () => {
    const result = evaluate([observed({ health: 20, inventory: [] }, { complete: false, missingScopes: ['inventory'], coverage: { health: { complete: true, observedAt: 9900, confidence: 1, snapshotId: 'h' }, inventory: { complete: false, observedAt: 9900, confidence: 1, snapshotId: 'h' } } })]);
    assert.equal(result.verified, true);
});
await check('null-numeric-and-string-coercion-never-prove-threshold', () => {
    const acceptance = [{ type: 'world_state', key: 'logs', min: 0 }];
    no(evaluate([observed({ logs: null })], acceptance)); no(evaluate([observed({ logs: '4' })], acceptance));
    assert.equal(evaluate([observed({ logs: 0 })], acceptance).verified, true);
});
await check('explicit-missing-evidence-id-is-not-silently-ignored', () => {
    const item = observed(); no(evaluate([item], undefined, { claim: { type: 'world_state', evidenceIds: [item.id, 'absent'] } }));
});
await check('evidenceStore-alias-retains-explicit-observed-provenance', () => {
    const store = new EvidenceStore(); store.appendObserved(fact());
    assert.equal(policy().evaluate({ task: task(), evidenceStore: store }).verified, true);
});

function sourceObservation(kind, value, changes = {}) { return { id: `obs:${++sequence}`, kind, value, observedAt: 9900, worldTick: 30, confidence: 1, ...changes }; }
async function readWorld(observations, request = {}, extra = {}) {
    const adapter = new WorldEvidenceAdapter({ runId: ref.runId, agentId: 'A', clock: () => 10000, worldAdapter: { read: () => extra.envelope ? { observations, ...extra.envelope } : observations } });
    return adapter.read({ taskRef: ref, ...request });
}
await check('world-reader-unobserved-inventory-and-blocks-are-null-not-empty', async () => {
    const result = await readWorld([sourceObservation('self_state', { position: { x: 0, y: 64, z: 0 }, dimension: 'overworld', health: 20 })], { requirements: ['inventory', 'blocks'] });
    assert.equal(result.complete, false); const item = result.evidence[0]; assert.equal(item.payload.inventory, null); assert.equal(item.payload.blocks, null);
    assert.equal(item.coverage.inventory.status, 'unknown'); assert.ok(result.missingScopes.includes('inventory')); assert.ok(result.missingScopes.includes('blocks'));
});
await check('world-reader-observed-empty-inventory-is-known-and-can-verify', async () => {
    const result = await readWorld([sourceObservation('self_state', { inventory: [], dimension: 'overworld' })], { requirements: ['inventory'] });
    assert.equal(result.complete, true); assert.deepEqual(result.evidence[0].payload.inventory, []);
    const store = new EvidenceStore(); store.appendObserved(result.evidence[0]);
    assert.equal(evaluate(store, [{ type: 'world_state', key: 'inventory', equals: [] }]).verified, true);
    no(evaluate(result.evidence, [{ type: 'world_state', key: 'inventory', equals: [] }]));
});
await check('unknown-requirement-and-malformed-requirements-are-missing', async () => {
    for (const requirements of [['unknown_scope'], ['inventory', {}], 'inventory']) {
        const result = await readWorld([sourceObservation('self_state', { inventory: [] })], { requirements });
        assert.equal(result.complete, false); assert.ok(result.missingScopes.length > 0);
    }
});
await check('bounded-world-reader-marks-critical-inventory-prefix-partial', async () => {
    const result = await readWorld([sourceObservation('self_state', { inventory: [{ name: 'wood', count: 1 }, { name: 'stone', count: 1 }] })], { requirements: ['inventory'], maxItems: 1 });
    assert.equal(result.complete, false); assert.equal(result.evidence[0].payload.inventory.length, 1); assert.equal(result.evidence[0].coverage.inventory.truncated, true);
});
await check('world-reader-mixed-required-snapshots-are-explicitly-incomplete', async () => {
    const result = await readWorld([sourceObservation('self_state', { position: { x: 0, y: 64, z: 0 } }), sourceObservation('blocks', { blocks: [] }, { observedAt: 9800, worldTick: 29 })], { requirements: ['position', 'blocks'] });
    assert.equal(result.complete, false); assert.ok(result.missingScopes.includes('snapshot_consistency'));
});
await check('unrelated-old-world-scope-does-not-poison-required-self-snapshot', async () => {
    const result = await readWorld([sourceObservation('self_state', { inventory: [] }), sourceObservation('blocks', { blocks: [] }, { observedAt: 1, worldTick: 1 })], { requirements: ['inventory'] });
    assert.equal(result.complete, true); assert.equal(result.evidence[0].observedAt, 9900);
});
await check('source-partial-flag-is-preserved-even-with-known-fields', async () => {
    const result = await readWorld([sourceObservation('self_state', { inventory: [] })], { requirements: ['inventory'] }, { envelope: { complete: false } });
    assert.equal(result.complete, false); assert.ok(result.missingScopes.includes('source_incomplete'));
    const store = new EvidenceStore(); store.appendObserved(result.evidence[0]); no(evaluate(store, [{ type: 'world_state', key: 'inventory', equals: [] }]));
});
await check('world-reader-taskref-revisions-and-dimension-bind-to-result', async () => {
    const result = await readWorld([sourceObservation('self_state', { inventory: [], dimension: 'overworld' })], { requirements: ['inventory'], specRevision: 2, planRevision: 3, dimension: 'the_nether' });
    assert.deepEqual(result.evidence[0].taskRef, ref); assert.equal(result.evidence[0].specRevision, 2); assert.equal(result.evidence[0].planRevision, 3); assert.ok(result.missingScopes.includes('dimension'));
});

await check('internal-trust-is-required-even-if-legacy-independence-flag-is-disabled', () => {
    const store = new EvidenceStore(); store.appendReported(fact({ health: 20 }, { kind: 'reported' }));
    no(new VerificationPolicy({ now: () => 10000, requireIndependentEvidence: false }).evaluate({ task: task([{ type: 'reported', key: 'health', min: 20 }]), evidence: store }));
});
await check('conflicting-camel-snake-and-payload-aliases-stay-invalid', () => {
    no(evaluate([observed({ health: 20 }, { run_id: 'different' })]));
    no(evaluate([observed({ health: 20 }, { data: { dimension: 'overworld', health: 0 } })]));
});
await check('partial-field-coverage-cannot-hide-another-required-fields-old-time', () => {
    const result = evaluate([observed({ health: 20, inventory: [] }, { observedAt: 1000, coverage: { inventory: { complete: true, observedAt: 9900, confidence: 1, snapshotId: 'new-inventory' } } })], [{ type: 'world_state', match: { health: 20, inventory: [] } }]);
    no(result);
});
await check('equal-time-different-snapshot-conflicts-are-not-tie-broken-into-success', () => {
    const result = evaluate([observed({ health: 20 }, { snapshotId: 'a' }), observed({ health: 0 }, { snapshotId: 'b' })]);
    no(result); assert.equal(result.status, 'inconclusive'); assert.equal(result.conflicts.length, 2);
});
await check('atomic-observed-batch-does-not-partially-append-on-invalid-later-confidence', () => {
    const store = new EvidenceStore(); store.appendObserved(fact(undefined, { id: 'seed' }));
    const before = store.all();
    assert.throws(() => store.appendObservedMany([fact(undefined, { id: 'staged' }), fact(undefined, { id: 'invalid', confidence: 2 })]), TypeError);
    assert.equal(store.size, 1); assert.equal(store.get('staged'), null); assert.deepEqual(store.all(), before);
    const next = store.appendObserved(fact(undefined, { id: 'next' })); assert.equal(next.sequence, 1); assert.equal(isObservedEvidence(next), true); assert.equal(store.assertInvariants(), true);
});
await check('atomic-batches-reject-existing-and-within-batch-duplicate-without-sequence-change', () => {
    for (const method of ['appendObservedMany', 'appendReportedMany', 'appendMany']) {
        const store = new EvidenceStore(); store.appendReported(fact(undefined, { id: 'seed' }));
        const before = store.all();
        for (const ids of [['new', 'seed'], ['twice', 'twice']]) {
            assert.throws(() => store[method](ids.map(id => fact(undefined, { id }))), error => error.code === 'DUPLICATE_EVIDENCE_ID');
            assert.equal(store.size, 1); assert.equal(store.get(ids[0]), null); assert.deepEqual(store.all(), before);
        }
        assert.equal(store.appendReported(fact(undefined, { id: 'after' })).sequence, 1);
    }
});
await check('atomic-success-assigns-consecutive-sequences-and-only-explicit-observed-trust', () => {
    const store = new EvidenceStore();
    const trusted = store.appendObservedMany([fact(), fact()]);
    assert.deepEqual(trusted.map(item => item.sequence), [0, 1]); assert.ok(trusted.every(item => isObservedEvidence(item) && Object.isFrozen(item.payload)));
    const reported = store.appendReportedMany([fact(undefined, { trust: 'observed', independent: true }), fact()]);
    assert.deepEqual(reported.map(item => item.sequence), [2, 3]); assert.ok(reported.every(item => !isObservedEvidence(item) && item.trust === 'reported'));
    assert.deepEqual(store.appendObservedMany([]), []); assert.equal(store.size, 4); assert.equal(store.assertInvariants(), true);
});

await check('same-declared-snapshot-cannot-merge-different-world-ticks', () => {
    const result = evaluate([observed({ health: 20 }, { snapshotId: 'same', worldTick: 30 }), observed({ inventory: [] }, { snapshotId: 'same', worldTick: 31 })], [{ type: 'world_state', key: 'health', min: 20 }, { type: 'world_state', key: 'inventory', equals: [] }]);
    no(result); assert.equal(result.status, 'inconclusive');
});
await check('task-object-id-and-context-task-ref-must-agree', () => {
    no(policy().evaluate({ task: { ...task(), id: 'different-task' }, evidence: [observed()] }));
});

console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, cases: tests.length, tests }));
