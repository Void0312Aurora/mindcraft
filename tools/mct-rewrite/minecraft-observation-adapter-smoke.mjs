import { MinecraftObservationAdapter } from '../../src/mct/adapters/minecraft/index.js';
import { ObservationStore } from '../../src/mct/observation/index.js';
import { WorldEvidenceAdapter } from '../../src/mct/adapters/minecraft/world-evidence-adapter.js';
import { EvidenceStore, VerificationPolicy } from '../../src/mct/verification/index.js';

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

let now = 1000;
const fake = {
    bot: {
        entity: { position: { x: 2, y: 65, z: -3 }, health: 20 },
        game: { dimension: 'overworld' },
        health: 20,
        food: 18,
        inventory: { items: () => [{ name: 'oak_log', count: 3, slot: 9 }] },
        navigation: { status: 'idle', target: null },
    },
    world: {
        worldTick: 42,
        entities: [{ id: 'zombie-1', type: 'zombie', position: { x: 5, y: 65, z: -3 }, health: 20 }],
        getEntities: () => fake.world.entities,
        getBlock: position => ({ position, name: 'oak_log', type: 'oak_log', properties: {} }),
    },
};

const store = new ObservationStore();
const adapter = new MinecraftObservationAdapter({
    store,
    bot: fake.bot,
    world: fake.world,
    runId: 'run:fake',
    agentId: 'agent:1',
    clock: () => now,
    maxItems: 8,
});

const first = adapter.observe({ scope: 'full', blocks: [{ x: 3, y: 65, z: -3 }] });
assert(first.length >= 3, `full snapshot should contain self, nearby, and blocks observations: ${JSON.stringify(first.map(item => item.kind))}`);
const self = first.find(item => item.kind === 'self_state');
const nearby = first.find(item => item.kind === 'nearby');
const blocks = first.find(item => item.kind === 'blocks');
assert(self && nearby && blocks, 'full snapshot should include self_state, nearby, and blocks');
assert(self.kind === 'self_state', 'self observation should be present');
assert(self.value.position.x === 2, 'self position should come from the facade');
assert(self.value.inventory[0].name === 'oak_log', 'inventory should be bounded and summarized');
assert(self.worldTick === 42, 'world tick should be attached');
assert(nearby.value.entities[0].type === 'zombie', 'entities should be summarized');
assert(blocks.value.blocks[0].name === 'oak_log', 'blocks should be summarized');
assert(store.size === first.length, 'snapshot observations should append to ObservationStore');

now = 1100;
fake.bot.health = 0;
fake.bot.entity.health = 0;
const death = adapter.observe({ scope: 'self' });
assert(death.some(item => item.kind === 'world_event' && item.value.event === 'death'), 'health transition should emit death');
assert(death.some(item => item.parentIds.includes(self.id)), 'death should reference prior snapshot');

now = 1200;
fake.bot.health = 20;
fake.bot.entity.health = 20;
fake.bot.navigation = { status: 'arrived', target: { x: 8, y: 65, z: -3 } };
const respawn = adapter.observe({ scope: 'self' });
assert(respawn.some(item => item.kind === 'world_event' && item.value.event === 'respawn'), 'health transition should emit respawn');
assert(respawn.some(item => item.kind === 'navigation'), 'navigation changes should emit navigation observation');
assert(respawn.every(item => item.parentIds.length > 0), 'follow-up observations should retain parent ids');
const manualNavigation = adapter.recordNavigation({ status: 'paused', target: null });
assert(store.get(manualNavigation.id).kind === 'navigation', 'manual navigation event should be stored');
assert(store.assertInvariants() === true, 'stored observations should preserve append invariants');

const closed = adapter.close();
assert(closed.closed === true, 'close should be explicit');
let closedError = false;
try {
    adapter.observe({ scope: 'self' });
} catch {
    closedError = true;
}
assert(closedError, 'closed adapters must reject new observations');

const sourceCases = [];
const source = (bot, world = {}, options = {}) => new MinecraftObservationAdapter({ bot, world, runId: 'run:source-integrity', agentId: 'A', clock: () => 2000, ...options });
const selfOf = observations => observations.find(item => item.kind === 'self_state');
const collectionOf = (adapter, scope, request = {}) => adapter.read({ scope, ...request }).find(item => item.kind === (scope === 'nearby' ? 'nearby' : scope));
const positionBot = inventory => ({ entity: { position: { x: 1, y: 64, z: 1 } }, game: { dimension: 'overworld' }, inventory });
{
    const unknown = source(positionBot(undefined));
    const value = selfOf(unknown.read({ scope: 'self' })).value;
    assert(value.inventory === null && value.coverage.inventory.status === 'unknown', 'missing inventory interface must stay unknown');
    const nearby = collectionOf(unknown, 'nearby');
    assert(nearby.value.entities === null && nearby.value.coverage.entities.complete === false, 'missing entity source must stay unknown');
    const blocks = collectionOf(unknown, 'blocks');
    assert(blocks.value.blocks === null && blocks.value.coverage.blocks.status === 'unknown', 'missing block source must stay unknown');
    sourceCases.push('unknown-collections-stay-null');
}
{
    const empty = source(positionBot({ items: () => [] }), { entities: [] });
    const result = empty.read({ scope: 'full' });
    const value = selfOf(result).value;
    assert(Array.isArray(value.inventory) && value.inventory.length === 0 && value.coverage.inventory.complete === true, 'observed empty inventory is a complete fact');
    const nearby = result.find(item => item.kind === 'nearby');
    assert(Array.isArray(nearby.value.entities) && nearby.value.coverage.entities.complete === true, 'known loaded entity map may be empty');
    assert(selfOf(result).snapshotId === nearby.snapshotId && value.coverage.inventory.snapshotId === selfOf(result).snapshotId, 'one read should retain common snapshot identity');
    sourceCases.push('observed-empty-and-shared-snapshot');
}
{
    const bounded = source(positionBot({ items: () => [{ name: 'oak_log', count: 3 }, { name: 'stone', count: 2 }] }), { entities: [{ id: 'one' }, { id: 'two' }] }, { maxItems: 1 });
    const result = bounded.read({ scope: 'full' });
    const value = selfOf(result).value;
    assert(value.inventory.length === 1 && value.coverage.inventory.complete === false && value.coverage.inventory.totalCount === 2 && value.coverage.inventory.truncated, 'inventory prefix must retain count and truncation');
    const nearby = result.find(item => item.kind === 'nearby');
    assert(nearby.value.entities.length === 1 && nearby.value.coverage.entities.totalCount === 2 && nearby.value.coverage.entities.truncated, 'loaded entity prefix must retain coverage');
    sourceCases.push('bounded-prefix-retains-total-and-truncated');
}
{
    const bad = source({ ...positionBot({ items: () => [{ name: 'oak_log' }] }) });
    const invalid = selfOf(bad.read({ scope: 'self' })).value;
    assert(invalid.inventory === null && invalid.coverage.inventory.invalidCount === 1, 'missing item count must not fabricate count one');
    const throwing = source({ ...positionBot({ items: () => [] }), getInventory() { throw Object.assign(new Error('read failed'), { code: 'FIXTURE_ERROR' }); } });
    const value = selfOf(throwing.read({ scope: 'self' })).value;
    assert(value.inventory === null && value.coverage.inventory.error === 'FIXTURE_ERROR', 'read failure must not fall back to stale/empty inventory');
    sourceCases.push('malformed-and-failed-inventory-are-unknown');
}
{
    let reads = 0;
    const blocked = source(positionBot({ items: () => [] }), { getBlock(position) { reads++; return { name: 'stone', position }; } }, { maxItems: 1 });
    const requested = [{ x: 1, y: 64, z: 1 }, { x: 2, y: 64, z: 1 }, { x: 3, y: 64, z: 1 }];
    const value = collectionOf(blocked, 'blocks', { blocks: requested }).value;
    assert(reads === 1 && value.blocks.length === 1, 'block read count must remain bounded');
    assert(value.coverage.blocks.requestedCount === 3 && value.coverage.blocks.truncated === true && value.coverage.blocks.complete === false, 'unread requested positions must remain partial');
    const unloaded = source(positionBot({ items: () => [] }), { getBlock: () => null });
    const missing = collectionOf(unloaded, 'blocks', { blocks: requested.slice(0, 1) }).value;
    assert(missing.blocks === null && missing.coverage.blocks.unknownPositions.length === 1 && missing.coverage.blocks.complete === false, 'unloaded block must not become observed empty or air');
    sourceCases.push('bounded-and-unloaded-block-coverage');
}
{
    const partial = source(positionBot({ items: () => [] }), { getEntities: () => ({ items: [{ id: 'prefix' }], coverage: { complete: false, truncated: true, totalCount: 5 } }) });
    const value = collectionOf(partial, 'nearby').value;
    assert(value.entities.length === 1 && value.coverage.entities.totalCount === 5 && !value.coverage.entities.complete, 'upstream truncation must survive even below local limit');
    sourceCases.push('upstream-prefix-survives-projection');
}
{
    const taskRef = { runId: 'run:source-integrity', planId: 'plan:source', taskId: 'task:empty' };
    const task = { id: taskRef.taskId, taskRef, acceptance: [{ type: 'world_state', key: 'inventory', equals: [] }] };
    async function verifySource(adapter) {
        const reader = new WorldEvidenceAdapter({ worldAdapter: adapter, runId: taskRef.runId, agentId: 'A', clock: () => 2000 });
        const read = await reader.read({ taskRef, scope: 'self', requirements: ['inventory'] });
        const store = new EvidenceStore(); store.appendObservedMany(read.evidence);
        return { read, result: new VerificationPolicy({ now: () => 2001 }).evaluate({ task, evidence: store }) };
    }
    const known = await verifySource(source(positionBot({ items: () => [] }), { worldTick: 42 }));
    assert(known.read.complete && known.result.verified, 'real observed empty inventory should retain the full verifying path');
    const missing = await verifySource(source(positionBot(undefined), { worldTick: 42 }));
    assert(!missing.read.complete && !missing.result.verified, 'unknown source inventory must not verify as empty');
    const prefix = await verifySource(source(positionBot({ items: () => [{ name: 'a', count: 1 }, { name: 'b', count: 1 }] }), { worldTick: 42 }, { maxItems: 1 }));
    assert(!prefix.read.complete && !prefix.result.verified, 'source-clipped inventory must remain incomplete through the world/evidence/policy chain');
    sourceCases.push('end-to-end-empty-vs-unknown-vs-source-clipped');
}

{
    const unknown = source(positionBot({ items: () => [] }), { getEntities: () => ({ items: [], status: 'unknown' }) });
    const value = collectionOf(unknown, 'nearby').value;
    assert(value.entities === null && !value.coverage.entities.complete, 'source status unknown must not be reset to observed empty');
    sourceCases.push('source-status-unknown-is-preserved');
}

console.log(JSON.stringify({
    ok: true,
    offline: true,
    realMinecraft: false,
    realLlmInvoked: false,
    sourceCases,
    firstKinds: first.map(item => item.kind),
    deathEvents: death.filter(item => item.kind === 'world_event').length,
    respawnEvents: respawn.filter(item => item.kind === 'world_event').length,
    navigationEvents: respawn.filter(item => item.kind === 'navigation').length,
}));
