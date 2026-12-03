import assert from 'node:assert/strict';
import { normalizeGoalContract, normalizeCriteria, PredicateRegistry, criterionRequirements } from '../../src/mct/goals/index.js';

const cases = [];
const check = (name, fn) => { fn(); cases.push(name); };
const criterion = changes => ({ type: 'inventory', subject: 'each', item: 'minecraft:stone', min: 2, dimension: 'minecraft:overworld', ...changes });
const contract = changes => ({ id: 'goal:travel', objective: 'Both travelers hold stone at the rendezvous.', participants: ['A', 'B'], acceptance: [criterion()], constraints: [], maxAgeMs: 5000, ...changes });
const invalid = value => assert.throws(() => normalizeGoalContract(value), error => error.code === 'INVALID_GOAL_CONTRACT');

check('contract-and-children-deep-frozen-defensive-copy', () => {
    const input = contract(); const normalized = normalizeGoalContract(input);
    input.participants[0] = 'X'; input.acceptance[0].min = 100;
    assert.equal(normalized.participants[0], 'A'); assert.equal(normalized.acceptance[0].min, 2);
    assert.ok(Object.isFrozen(normalized) && Object.isFrozen(normalized.acceptance[0]));
    assert.throws(() => { normalized.acceptance[0].min = 0; }, TypeError);
    assert.equal(normalized.acceptance[0].item, 'stone'); assert.equal(normalized.acceptance[0].dimension, 'overworld');
});
check('stable-generated-ids-and-task-default-subject', () => {
    const input = [{ type: 'health', min: 10, dimension: 'overworld' }];
    const options = { participants: ['A', 'B'], defaultSubject: 'B' };
    const a = normalizeCriteria(input, options), b = normalizeCriteria(input, options);
    assert.deepEqual(a, b); assert.equal(a[0].id, 'criterion:0'); assert.equal(a[0].subject, 'B');
    assert.throws(() => normalizeCriteria(input, { participants: ['A', 'B'], defaultSubject: 'outside' }));
});
check('root-subject-is-required-no-implicit-default', () => {
    const value = criterion(); delete value.subject; invalid(contract({ acceptance: [value] }));
});
check('dimension-is-explicit-and-never-bound-from-the-request', () => {
    for (const type of ['inventory', 'health', 'food', 'position', 'block']) {
        const sample = { inventory: criterion(), health: { type, subject: 'A', min: 10 }, food: { type, subject: 'A', min: 10 }, position: { type, subject: 'A', target: { x: 0, y: 64, z: 0 } }, block: { type, subject: 'A', position: { x: 0, y: 63, z: 0 }, block: 'stone' } }[type];
        delete sample.dimension; invalid(contract({ acceptance: [sample] }));
    }
});
check('executable-client-verdict-and-extra-declaration-fields-rejected', () => {
    for (const extra of [{ predicate: () => true }, { verified: true }, { javascript: 'return true' }, { min: '2' }]) invalid(contract({ acceptance: [criterion(extra)] }));
    invalid(contract({ verified: true })); invalid(contract({ acceptance: [criterion({ type: 'world_state', key: 'verified', equals: true })] }));
});
check('bounded-finite-json-no-getters-or-class-instance', () => {
    invalid(contract({ maxAgeMs: NaN })); invalid(contract({ maxAgeMs: Infinity })); invalid(contract({ maxAgeMs: 0 }));
    const input = contract(); Object.defineProperty(input, 'objective', { enumerable: true, get() { throw new Error('Getter must not execute'); } });
    assert.throws(() => normalizeGoalContract(input), error => error.code === 'INVALID_GOAL_CONTRACT');
    invalid(contract({ constraints: [new Date()] }));
});
check('participants-criteria-and-constraint-id-integrity', () => {
    invalid(contract({ participants: [] })); invalid(contract({ participants: ['A', 'A'] })); invalid(contract({ participants: ['each'] }));
    invalid(contract({ acceptance: [] })); invalid(contract({ acceptance: [criterion({ subject: 'C' })] }));
    invalid(contract({ acceptance: [criterion({ id: 'same' })], constraints: [criterion({ id: 'same' })] }));
});
check('numeric-ranges-and-aggregate-contract-are-finite-and-specific', () => {
    invalid(contract({ acceptance: [criterion({ min: 4, max: 2 })] })); invalid(contract({ acceptance: [criterion({ min: -1 })] }));
    invalid(contract({ acceptance: [criterion({ min: 1.5 })] })); invalid(contract({ acceptance: [criterion({ maxDamage: -1 })] }));
    invalid(contract({ acceptance: [{ type: 'health', subject: 'aggregate', min: 1, dimension: 'overworld' }] }));
    invalid(contract({ acceptance: [{ type: 'block', subject: 'A', position: { x: 1.5, y: 64, z: 0 }, block: 'stone', dimension: 'overworld' }] }));
});
check('requirements-project-and-deduplicate-only-needed-facts', () => {
    const criteria = [criterion(), { type: 'position', subject: 'A', target: { x: 0, y: 64, z: 0 }, dimension: 'overworld' }, { type: 'block', subject: 'B', position: { x: 1, y: 63, z: 2 }, block: 'stone', dimension: 'overworld' }, { type: 'block', subject: 'B', position: { x: 1, y: 63, z: 2 }, block: 'stone', dimension: 'overworld' }];
    const registry = new PredicateRegistry();
    const requirements = registry.requirements(criteria, { participants: ['A', 'B'] });
    assert.deepEqual(requirements, criterionRequirements(criteria, { participants: ['A', 'B'] }));
    assert.deepEqual(requirements[0], { agentId: 'A', requirements: ['inventory', 'position'] });
    assert.deepEqual(requirements[1], { agentId: 'B', requirements: ['inventory', 'blocks'], blocks: [{ x: 1, y: 63, z: 2 }] });
    assert.ok(Object.isFrozen(requirements[1].blocks[0]));
});
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, cases: cases.length, tests: cases }));
