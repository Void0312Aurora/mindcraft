import assert from 'node:assert/strict';
import { EvidenceStore } from '../../src/mct/verification/index.js';
import { evaluateCriteria, PredicateRegistry } from '../../src/mct/goals/index.js';

const cases = []; let sequence = 0;
const check = (name, fn) => { fn(); cases.push(name); };
const inv = changes => ({ id: 'inv', type: 'inventory', subject: 'each', item: 'stone', min: 3, dimension: 'overworld', ...changes });
function raw(agentId = 'A', data = {}, changes = {}) { return { id: `world:${++sequence}`, runId: 'run:goals', agentId, worldSubjectId: agentId, kind: 'world_state', observedAt: 9900, worldTick: 30, snapshotId: `${agentId}:snapshot:${sequence}`, confidence: 1, complete: true, data: { dimension: 'overworld', inventory: [{ name: 'stone', count: 3 }], health: 20, food: 18, position: { x: 1, y: 64, z: 2 }, ...data }, ...changes }; }
function observed(agentId, data, changes) { return new EvidenceStore().appendObserved(raw(agentId, data, changes)); }
function evaluate(evidence, criteria = [inv()], changes = {}) { return evaluateCriteria({ criteria, participants: ['A', 'B'], evidence, runId: 'run:goals', checkedAt: 10000, maxAgeMs: 5000, ...changes }); }
const assertTruth = (result, truth) => { assert.equal(result.truth, truth, JSON.stringify(result)); assert.equal(result.verified, truth === 'true'); };

check('each-current-inventory-is-real-conjunction-not-child-task-status', () => {
    assertTruth(evaluate([observed('A'), observed('B')]), 'true');
    assertTruth(evaluate([observed('A'), observed('B', { inventory: [] })]), 'false');
    assertTruth(evaluate([observed('A')]), 'unknown');
});
check('any-and-aggregate-have-explicit-participant-semantics', () => {
    assertTruth(evaluate([observed('A')], [inv({ subject: 'any' })]), 'true');
    assertTruth(evaluate([observed('A', { inventory: [] })], [inv({ subject: 'any' })]), 'unknown');
    const result = evaluate([observed('A', { inventory: [{ name: 'stone', count: 2 }] }), observed('B', { inventory: [{ name: 'minecraft:stone', count: 2 }] })], [inv({ subject: 'aggregate', min: 4 })]);
    assertTruth(result, 'true'); assert.equal(result.criteria[0].actual, 4);
    assertTruth(evaluate([observed('A')], [inv({ subject: 'aggregate' })]), 'unknown');
});
check('position-health-food-and-block-predicates-check-actual-facts', () => {
    const criteria = [{ type: 'position', subject: 'A', dimension: 'overworld', target: { x: 0, y: 64, z: 2 }, radius: 1 }, { type: 'health', subject: 'A', dimension: 'overworld', min: 10 }, { type: 'food', subject: 'A', dimension: 'overworld', min: 18, max: 20 }, { type: 'block', subject: 'A', dimension: 'overworld', position: { x: 1, y: 63, z: 2 }, block: 'minecraft:stone' }];
    const good = observed('A', { blocks: [{ name: 'stone', position: { x: 1, y: 63, z: 2 } }] });
    assertTruth(evaluate([good], criteria), 'true');
    assertTruth(evaluate([observed('A', { health: 5, blocks: [] })], criteria), 'false');
    assertTruth(evaluate([observed('A', { blocks: [] })], criteria.slice(-1)), 'unknown');
});
check('client-true-trust-labels-and-json-clones-do-not-verify', () => {
    const trusted = observed('A');
    for (const item of [raw('A', { verified: true }, { trust: 'observed', independent: true }), JSON.parse(JSON.stringify(trusted)), { ...trusted }]) assertTruth(evaluate([item], [inv({ subject: 'A' })]), 'unknown');
    const store = new EvidenceStore(); store.appendReported(raw('A')); assertTruth(evaluate(store, [inv({ subject: 'A' })]), 'unknown');
});
check('unknown-null-and-truncated-inventory-are-not-observed-empty', () => {
    for (const item of [observed('A', { inventory: null }), observed('A', { inventory: [] }, { complete: false }), observed('A', { inventory: [] }, { coverage: { inventory: { complete: false, status: 'partial', truncated: true, observedAt: 9900, confidence: 1, snapshotId: 'partial' } } })]) assertTruth(evaluate([item], [inv({ subject: 'A', max: 0, min: 0 })]), 'unknown');
    assertTruth(evaluate([observed('A', { inventory: [] })], [inv({ subject: 'A', max: 0, min: 0 })]), 'true');
});
check('freshness-is-per-required-scope-not-wrapper-or-unrelated-observation', () => {
    const item = observed('A', {}, { observedAt: 9999, coverage: { inventory: { complete: true, observedAt: 1000, confidence: 1, snapshotId: 'old' }, health: { complete: true, observedAt: 9999, confidence: 1, snapshotId: 'new' } } });
    assertTruth(evaluate([item], [inv({ subject: 'A' })]), 'unknown');
    const freshHealth = observed('A', { inventory: undefined }, { observedAt: 9999 });
    assertTruth(evaluate([observed('A', {}, { observedAt: 1000 }), freshHealth], [inv({ subject: 'A' })]), 'unknown');
});
check('unknown-future-time-and-low-confidence-are-inconclusive', () => {
    for (const changes of [{ observedAt: null }, { observedAt: 11000 }, { confidence: null }, { confidence: 0.1 }]) assertTruth(evaluate([observed('A', {}, changes)], [inv({ subject: 'A' })]), 'unknown');
});
check('task-precondition-hold-never-waive-freshness-for-historical-success', () => {
    const evidence = [observed('A')];
    const criteria = [inv({ subject: 'A' })];
    const historical = evaluate(evidence, criteria, { mode: 'historical' }); assertTruth(historical, 'true');
    for (const mode of ['current', 'precondition', 'hold', 'historical']) assertTruth(evaluate(evidence, criteria, { checkedAt: 16000, mode }), 'unknown');
    assert.equal(historical.verified, true); assert.equal(historical.checkedAt, 10000);
});
check('latest-world-state-can-consume-a-previously-satisfied-goal', () => {
    const old = observed('A', {}, { observedAt: 9800 }), current = observed('A', { inventory: [] }, { observedAt: 9900 });
    const result = evaluate([old, current], [inv({ subject: 'A' })]); assertTruth(result, 'false'); assert.deepEqual(result.evidenceIds, [current.id]);
});
check('different-participant-snapshot-identities-are-valid-in-one-current-window', () => {
    assertTruth(evaluate([observed('A', {}, { snapshotId: 'A:snap', observedAt: 9000 }), observed('B', {}, { snapshotId: 'B:snap', observedAt: 9900 })]), 'true');
});
check('one-participant-cannot-compose-required-facts-across-snapshots', () => {
    const inventory = observed('A', { health: undefined }, { snapshotId: 'inventory' });
    const health = observed('A', { inventory: undefined }, { snapshotId: 'health', observedAt: 9990 });
    assertTruth(evaluate([inventory, health], [inv({ subject: 'A' }), { type: 'health', subject: 'A', min: 10, dimension: 'overworld' }]), 'unknown');
});
check('same-snapshot-tick-or-required-fact-conflict-is-inconclusive', () => {
    const good = observed('A', {}, { snapshotId: 'same' }), bad = observed('A', { inventory: [] }, { snapshotId: 'same' });
    assertTruth(evaluate([good, bad], [inv({ subject: 'A' })]), 'unknown');
    const otherTick = observed('A', {}, { snapshotId: 'same', worldTick: 31 });
    assertTruth(evaluate([good, otherTick], [inv({ subject: 'A' })]), 'unknown');
});
check('equal-time-conflicting-snapshot-is-not-arbitrarily-picked', () => {
    assertTruth(evaluate([observed('A', {}, { snapshotId: 'a' }), observed('A', { inventory: [] }, { snapshotId: 'b' })], [inv({ subject: 'A' })]), 'unknown');
});
check('wrong-run-or-subject-does-not-support-a-participant', () => {
    assertTruth(evaluate([observed('A', {}, { runId: 'other' })], [inv({ subject: 'A' })]), 'unknown');
    assertTruth(evaluate([observed('A', {}, { worldSubjectId: 'B' })], [inv({ subject: 'A' })]), 'unknown');
});
check('dimension-mismatch-is-false-and-missing-dimension-is-unknown', () => {
    assertTruth(evaluate([observed('A', { dimension: 'the_nether' })], [inv({ subject: 'A' })]), 'false');
    assertTruth(evaluate([observed('A', { dimension: null })], [inv({ subject: 'A' })]), 'unknown');
});
check('damage-is-explicit-zero-or-known-used-value-never-an-inferred-zero', () => {
    const criterion = inv({ subject: 'A', item: 'stone_pickaxe', min: 1, maxDamage: 5 });
    const items = damage => [{ name: 'stone_pickaxe', count: 1, ...damage }];
    assertTruth(evaluate([observed('A', { inventory: items({}) })], [criterion]), 'unknown');
    assertTruth(evaluate([observed('A', { inventory: items({ durabilityUsed: 0 }) })], [criterion]), 'true');
    assertTruth(evaluate([observed('A', { inventory: items({ Damage: 6 }) })], [criterion]), 'false');
    assertTruth(evaluate([observed('A', { inventory: items({ nbt: { value: { Damage: { value: 2 } } } }) })], [criterion]), 'true');
});
check('missing-block-is-unknown-observed-wrong-block-is-false', () => {
    const criterion = { type: 'block', subject: 'A', dimension: 'overworld', position: { x: 1, y: 63, z: 2 }, block: 'stone' };
    assertTruth(evaluate([observed('A', { blocks: [] })], [criterion]), 'unknown');
    assertTruth(evaluate([observed('A', { blocks: [{ name: 'air', position: criterion.position }] })], [criterion]), 'false');
});
check('registry-wrapper-and-empty-task-preconditions-use-pure-evaluation', () => {
    const registry = new PredicateRegistry(); const evidence = [observed('A')];
    const criteria = registry.normalize(inv({ subject: 'A' }), { participants: ['A', 'B'] });
    assertTruth(registry.evaluate({ criteria, participants: ['A', 'B'], runId: 'run:goals', checkedAt: 10000, evidence }), 'true');
    assertTruth(evaluate([], [], { mode: 'precondition' }), 'true');
});
check('coverage-count-and-damage-alias-conflicts-remain-unknown', () => {
    const coverage = { inventory: { complete: true, totalCount: 2, returnedCount: 1, observedAt: 9900, confidence: 1, snapshotId: 'partial', worldTick: 30 } };
    assertTruth(evaluate([observed('A', {}, { coverage })], [inv({ subject: 'A' })]), 'unknown');
    const tool = inv({ subject: 'A', item: 'stone_pickaxe', min: 1, maxDamage: 5 });
    assertTruth(evaluate([observed('A', { inventory: [{ name: 'stone_pickaxe', count: 1, durabilityUsed: 0, Damage: 20 }] })], [tool]), 'unknown');
});
check('aggregate-max-applies-to-current-sum-not-per-member-thresholds', () => {
    const members = [observed('A', { inventory: [{ name: 'stone', count: 2 }] }), observed('B', { inventory: [{ name: 'stone', count: 2 }] })];
    const result = evaluate(members, [inv({ subject: 'aggregate', min: 4, max: 4 })]);
    assertTruth(result, 'true'); assert.ok(result.criteria[0].subjects.every(row => row.truth === 'true'));
    assertTruth(evaluate(members, [inv({ subject: 'aggregate', min: 0, max: 3 })]), 'false');
});
check('each-hold-and-precondition-detect-known-loss-despite-historical-receipt', () => {
    const initial = evaluate([observed('A'), observed('B')], [inv()], { mode: 'historical' }); assertTruth(initial, 'true');
    for (const mode of ['hold', 'precondition']) assertTruth(evaluate([observed('A'), observed('B', { inventory: [] })], [inv()], { mode }), 'false');
});
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, cases: cases.length, tests: cases }));
