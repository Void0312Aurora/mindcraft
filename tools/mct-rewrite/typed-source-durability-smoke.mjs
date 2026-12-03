import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { WorldEvidenceAdapter } from '../../src/mct/adapters/minecraft/world-evidence-adapter.js';
import { EvidenceStore } from '../../src/mct/verification/index.js';
import { evaluateCriteria } from '../../src/mct/goals/index.js';

// Offline SDK-boundary facts, not a live Minecraft or autonomous model result.
const results = []; let sequence = 0;
const runId = 'run:typed-source-durability', agentId = 'A';
class FakeBot extends EventEmitter {
    constructor(item) {
        super(); this.entity = { id: 1, position: { x: 0, y: 64, z: 0 } }; this.game = { dimension: 'overworld' };
        this.health = 20; this.food = 20; this.time = { age: 40 }; this.entities = {};
        this.inventory = { items: () => Array.isArray(item) ? item : [item] };
    }
}
const predicate = { id: 'tool', type: 'inventory', subject: agentId, item: 'stone_pickaxe', min: 1, maxDamage: 5, dimension: 'overworld' };
const evaluate = (evidence, checkedAt = 1001) => evaluateCriteria({ criteria: [predicate], participants: [agentId], runId, checkedAt, evidence });
async function project(input, options = {}) {
    const now = options.now ?? 1000;
    const bot = new FakeBot(input);
    const source = new MineflayerWorldAdapter({ bot, runId, agentId, clock: () => now, maxItems: options.maxItems ?? 64 });
    const raw = source.read({ scope: 'self' }).find(row => row.kind === 'self_state');
    const reader = new WorldEvidenceAdapter({ worldAdapter: source, runId, agentId, clock: () => now });
    try {
        const world = await reader.read({ scope: 'self', requirements: ['inventory', 'dimension'] });
        // Separate source instances normally own unique IDs. This test appends
        // projections from isolated fixtures to one store only in one scenario.
        const evidence = { ...world.evidence[0], id: `durability:${++sequence}` };
        const store = new EvidenceStore(); const observed = store.appendObserved(evidence);
        return { raw, world, evidence, observed, result: evaluate([observed], now + 1) };
    } finally { reader.close(); source.close(); }
}
async function check(name, operation) { await operation(); results.push({ name, ok: true }); }
const item = extra => ({ name: 'stone_pickaxe', count: 1, slot: 10, ...extra });
await check('explicit-zero-survives-raw-observation-and-world-evidence-as-known-zero', async () => {
    const value = await project(item({ durabilityUsed: 0 }));
    assert.equal(value.raw.value.inventory[0].durabilityUsed, 0);
    assert.equal(value.world.evidence[0].payload.inventory[0].durabilityUsed, 0);
    assert.equal(value.world.evidence[0].payload.inventory[0].damage, 0);
    assert.equal(value.world.complete, true); assert.equal(value.result.verified, true);
});
await check('missing-damage-stays-null-in-both-projections-and-typed-criterion-is-unknown', async () => {
    const value = await project(item({}));
    assert.equal(value.raw.value.inventory[0].durabilityUsed, null);
    assert.equal(value.world.evidence[0].payload.inventory[0].durabilityUsed, null);
    assert.equal(value.world.evidence[0].payload.inventory[0].damage, null);
    assert.equal(value.result.truth, 'unknown'); assert.equal(value.result.verified, false);
    assert.ok(value.result.reasons.includes('inventory_damage_unknown'));
});
await check('known-positive-used-damage-is-preserved-and-compared-with-threshold', async () => {
    const value = await project(item({ durabilityUsed: 3 }));
    assert.equal(value.raw.value.inventory[0].durabilityUsed, 3); assert.equal(value.world.evidence[0].data.inventory[0].damage, 3);
    assert.equal(value.result.verified, true);
    const worn = await project(item({ durabilityUsed: 8 }));
    assert.equal(worn.raw.value.inventory[0].durabilityUsed, 8); assert.equal(worn.result.truth, 'false');
});
await check('source-damage-aliases-survive-the-projection-without-a-default-zero', async () => {
    for (const field of ['damage', 'Damage']) {
        const value = await project(item({ [field]: 2 }));
        assert.equal(value.raw.value.inventory[0].durabilityUsed, 2); assert.equal(value.world.evidence[0].payload.inventory[0].damage, 2); assert.equal(value.result.verified, true);
    }
    const missing = await project(item({ durabilityUsed: null })); assert.equal(missing.result.truth, 'unknown');
});
await check('negative-or-malformed-damage-never-counts-as-an-undamaged-tool', async () => {
    for (const damage of [-1, 'unreadable', NaN]) {
        const value = await project(item({ durabilityUsed: damage })); assert.equal(value.result.verified, false); assert.equal(value.result.truth, 'unknown');
    }
});
await check('known-tool-prefix-is-incomplete-even-if-the-first-tool-has-valid-damage', async () => {
    const value = await project([item({ durabilityUsed: 0 }), { name: 'stone', count: 3, slot: 11 }], { maxItems: 1 });
    assert.equal(value.raw.value.coverage.inventory.complete, false); assert.equal(value.world.complete, false); assert.equal(value.result.truth, 'unknown');
});
await check('raw-client-trust-labels-do-not-promote-the-same-durability-fact', async () => {
    const value = await project(item({ durabilityUsed: 0 }));
    const untrusted = evaluate([{ ...value.evidence, trust: 'observed', independent: true }]);
    assert.equal(untrusted.truth, 'unknown'); assert.equal(untrusted.verified, false);
});
await check('fresh-wear-invalidates-current-threshold-without-global-history-conflict', async () => {
    let now = 1000; const items = [item({ durabilityUsed: 0 })];
    const bot = new FakeBot(items), source = new MineflayerWorldAdapter({ bot, runId, agentId, clock: () => now });
    const reader = new WorldEvidenceAdapter({ worldAdapter: source, runId, agentId, clock: () => now });
    try {
        const fresh = await reader.read({ scope: 'self', requirements: ['inventory', 'dimension'] });
        now = 2000; items[0].durabilityUsed = 8;
        const worn = await reader.read({ scope: 'self', requirements: ['inventory', 'dimension'] });
        const store = new EvidenceStore(); store.appendObservedMany([...fresh.evidence, ...worn.evidence]);
        const result = evaluate(store, 2001); assert.equal(result.truth, 'false'); assert.deepEqual(result.evidenceIds, [worn.evidence[0].id]);
    } finally { reader.close(); source.close(); }
});
console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, cases: results.length, results }));
