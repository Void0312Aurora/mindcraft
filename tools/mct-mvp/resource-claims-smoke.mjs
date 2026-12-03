import assert from 'node:assert/strict';
import { ResourceClaimBook } from '../../src/mindcraft/resource_claims.js';

let now = 1_000;
const book = new ResourceClaimBook({ clock: () => now, defaultTtlMs: 10_000, maxTtlMs: 60_000 });
const claim = (owner, x, z, group, radius = 0, extra = {}) => book.claim({
    owner, dimension: 'overworld', resource_type: group, resource_group: group,
    position: { x, y: 100, z }, exclusion_radius: radius, ...extra
});

const checks = [];
const check = (name, fn) => { fn(); checks.push(name); console.log(`PASS ${name}`); };

check('first agent reserves a wood cluster', () => {
    const result = claim('MCT_A', 0, 0, 'wood', 5);
    assert.equal(result.granted, true);
    assert.ok(result.token);
});

check('another agent cannot reserve a different log in the same tree', () => {
    const result = claim('MCT_B', 3, 2, 'wood', 5);
    assert.equal(result.granted, false);
    assert.equal(result.reason, 'reserved');
    assert.equal(result.owner, 'MCT_A');
});

check('a separate tree can be reserved', () => {
    const result = claim('MCT_B', 9, 0, 'wood', 5);
    assert.equal(result.granted, true);
});

check('small work reservations do not block nearby independent work', () => {
    const first = claim('MCT_A', 20, 0, 'work:crafting_table', 1);
    const nearby = claim('MCT_B', 22, 0, 'work:crafting_table', 1);
    assert.equal(first.granted, true);
    assert.equal(nearby.granted, true);
});

check('different work types still exclude the same work cell', () => {
    const first = claim('MCT_A', 24, 0, 'work', 1);
    const second = claim('MCT_B', 24, 0, 'work', 1);
    assert.equal(first.granted, true);
    assert.equal(second.granted, false);
});

check('exact work target is exclusive', () => {
    const result = claim('MCT_C', 20, 0, 'work:crafting_table', 1);
    assert.equal(result.granted, false);
    assert.equal(result.reason, 'reserved');
});

check('same agent renews the cluster lease instead of duplicating it', () => {
    const before = book.snapshot().length;
    const result = claim('MCT_A', 1, 1, 'wood', 5);
    assert.equal(result.granted, true);
    assert.equal(result.renewed, true);
    assert.equal(book.snapshot().length, before);
});

check('long collection renews before the original lease expires', () => {
    const held = claim('MCT_A', 100, 0, 'wood', 5, { ttl_ms: 1_000 });
    assert.equal(held.granted, true);
    now += 500;
    const renewed = book.renew({ owner: 'MCT_A', token: held.token, ttl_ms: 2_000 });
    assert.equal(renewed.renewed, true);
    now += 600;
    assert.equal(claim('MCT_B', 100, 0, 'wood', 5).granted, false);
});

check('release lets the next agent claim the resource', () => {
    const denied = claim('MCT_C', 0, 0, 'wood', 5);
    assert.equal(denied.granted, false);
    book.release({ owner: 'MCT_A' });
    const granted = claim('MCT_C', 0, 0, 'wood', 5);
    assert.equal(granted.granted, true);
});

check('expired leases do not block a new agent', () => {
    const short = claim('MCT_A', 40, 0, 'ore', 2, { ttl_ms: 1_000 });
    assert.equal(short.granted, true);
    now += 1_001;
    const granted = claim('MCT_B', 40, 0, 'ore', 2);
    assert.equal(granted.granted, true);
});

check('releaseAgent clears all of an agent\'s outstanding leases', () => {
    claim('MCT_A', 60, 0, 'wood', 5);
    claim('MCT_A', 80, 0, 'ore', 2);
    assert.ok(book.snapshot().some(c => c.owner === 'MCT_A'));
    book.releaseAgent('MCT_A');
    assert.equal(book.snapshot().some(c => c.owner === 'MCT_A'), false);
});

console.log(JSON.stringify({ ok: true, checks: checks.length }));

