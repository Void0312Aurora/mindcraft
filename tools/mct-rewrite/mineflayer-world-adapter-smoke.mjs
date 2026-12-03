import { ObservationStore } from '../../src/mct/observation/index.js';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { WorldEvidenceAdapter } from '../../src/mct/adapters/minecraft/world-evidence-adapter.js';
import { EvidenceStore, VerificationPolicy } from '../../src/mct/verification/index.js';

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

class FakeBot {
    constructor() {
        this.entity = { id: 'player:1', position: { x: 1, y: 64, z: 2 }, health: 20 };
        this.game = { dimension: 'overworld' };
        this.health = 20;
        this.food = 19;
        this.time = { age: 120, timeOfDay: 6000 };
        this.inventory = { items: () => [{ name: 'cobblestone', count: 12, slot: 4 }] };
        this.entities = { zombie: { id: 'zombie:1', type: 'zombie', position: { x: 4, y: 64, z: 2 }, health: 20 } };
        this.navigation = { status: 'idle', target: null };
        this.listeners = new Map();
    }

    on(name, listener) {
        const values = this.listeners.get(name) ?? [];
        values.push(listener);
        this.listeners.set(name, values);
    }

    removeListener(name, listener) {
        this.listeners.set(name, (this.listeners.get(name) ?? []).filter(item => item !== listener));
    }

    emit(name, ...args) {
        for (const listener of [...(this.listeners.get(name) ?? [])]) listener(...args);
    }

    blockAt(position) {
        return { position, name: 'stone', type: 'stone' };
    }
}

let now = 1000;
const bot = new FakeBot();
const store = new ObservationStore();
const adapter = new MineflayerWorldAdapter({
    bot,
    store,
    runId: 'run:mineflayer-fake',
    agentId: 'agent:1',
    clock: () => now,
    maxItems: 8,
});

const snapshot = adapter.observe({ scope: 'full', blocks: [{ x: 2, y: 64, z: 2 }] });
const self = snapshot.find(item => item.kind === 'self_state');
const nearby = snapshot.find(item => item.kind === 'nearby');
const blocks = snapshot.find(item => item.kind === 'blocks');
assert(self && nearby && blocks, 'snapshot should map self, nearby, and blocks');
assert(self.runId === 'run:mineflayer-fake' && self.agentId === 'agent:1', 'snapshot should retain runtime identity');
assert(self.value.position.x === 1 && self.value.dimension === 'overworld', 'snapshot should map position and dimension');
assert(self.value.health === 20 && self.value.food === 19, 'snapshot should map health and food');
assert(self.value.inventory[0].name === 'cobblestone', 'snapshot should map inventory');
assert(self.worldTick === 120, 'snapshot should map Mineflayer world age');
assert(nearby.value.entities[0].type === 'zombie', 'snapshot should map entities');
assert(blocks.value.blocks[0].name === 'stone', 'snapshot should map blocks');
assert(store.size === snapshot.length, 'snapshot should append to the injected ObservationStore');

const received = [];
const cancel = adapter.subscribe(observation => received.push(observation), { events: ['death', 'respawn', 'move'] });
assert(typeof cancel === 'function' && cancel.subscriptionId, 'subscribe should return a cancellable handle');

now = 1100;
bot.health = 0;
bot.entity.health = 0;
bot.emit('death');
assert(received.length === 1 && received[0].value.event === 'death', 'death event should map to world_event');
assert(received[0].parentIds.includes(self.id), 'event should retain parent chain');
assert(store.get(received[0].id).kind === 'world_event', 'event should append to ObservationStore');

bot.health = 20;
bot.entity.health = 20;
bot.emit('respawn');
bot.navigation = { status: 'arrived', target: { x: 8, y: 64, z: 2 } };
bot.emit('move');
assert(received.some(item => item.value.event === 'respawn'), 'respawn event should map to world_event');
assert(received.some(item => item.kind === 'navigation' && item.value.event === 'move'), 'move event should map to navigation');

const countBeforeCancel = received.length;
assert(cancel() === true, 'cancel should unsubscribe');
bot.emit('death');
assert(received.length === countBeforeCancel, 'cancelled subscription should stop callbacks');
assert(store.assertInvariants() === true, 'stored observations should preserve invariants');

adapter.close();
let closedError = false;
try {
    adapter.observe({ scope: 'self' });
} catch {
    closedError = true;
}
assert(closedError, 'closed adapter should reject observations');

const sourceCases = [];
const source = (bot, maxItems = 8) => new MineflayerWorldAdapter({ bot, runId: 'run:sdk-integrity', agentId: 'A', clock: () => 2000, maxItems });
{
    const missingBot = new FakeBot();
    missingBot.inventory = undefined; missingBot.entities = undefined; missingBot.blockAt = undefined;
    const unknown = source(missingBot);
    const values = unknown.read({ scope: 'full', blocks: [{ x: 1, y: 63, z: 2, name: 'air' }] });
    const self = values.find(item => item.kind === 'self_state').value;
    const nearby = values.find(item => item.kind === 'nearby').value;
    const blocks = values.find(item => item.kind === 'blocks').value;
    assert(self.inventory === null && self.coverage.inventory.status === 'unknown', 'missing SDK inventory must remain unknown');
    assert(nearby.entities === null && nearby.coverage.entities.status === 'unknown', 'missing SDK loaded entities must remain unknown');
    assert(blocks.blocks === null && !blocks.coverage.blocks.complete, 'missing SDK block reader must not echo caller-supplied air/name as a fact');
    unknown.close(); sourceCases.push('missing-sdk-interfaces-stay-unknown');
}
{
    const manyBot = new FakeBot();
    manyBot.entities = Object.fromEntries(['a', 'b', 'c'].map(id => [id, { id, position: { x: 1, y: 64, z: 2 } }]));
    const bounded = source(manyBot, 1);
    const nearby = bounded.read({ scope: 'nearby' }).find(item => item.kind === 'nearby').value;
    assert(nearby.entities.length === 1 && nearby.coverage.entities.totalCount === 3 && nearby.coverage.entities.truncated, 'SDK map prefix must retain the pre-slice count');
    assert(!nearby.coverage.entities.complete, 'SDK prefix is not a full entity set');
    bounded.close(); sourceCases.push('loaded-sdk-map-prefix-retains-count');
}
{
    const getterBot = new FakeBot(); let requested = null;
    const all = ['a', 'b', 'c'].map(id => ({ id, position: { x: 1, y: 64, z: 2 } }));
    getterBot.getEntities = ({ maxItems }) => { requested = maxItems; return all.slice(0, maxItems); };
    const bounded = source(getterBot, 1);
    const value = bounded.read({ scope: 'nearby' }).find(item => item.kind === 'nearby').value;
    assert(requested === 2 && value.entities.length === 1, 'SDK getter should use only one bounded lookahead item');
    assert(value.coverage.entities.complete === false && value.coverage.entities.truncated, 'saturated SDK getter must not claim a complete collection');
    bounded.close(); sourceCases.push('bounded-sdk-getter-saturation-remains-partial');
}
{
    const exactBot = new FakeBot(); const exact = source(exactBot, 1);
    const value = exact.read({ scope: 'nearby' }).find(item => item.kind === 'nearby').value;
    assert(value.entities.length === 1 && value.coverage.entities.totalCount === 1 && value.coverage.entities.complete, 'one fully known loaded entity at the limit is still complete');
    exact.close(); sourceCases.push('known-exact-limit-is-not-misclassified');
}
{
    const blockBot = new FakeBot(); let reads = 0;
    blockBot.blockAt = position => { reads++; return position.x === 1 ? null : { position, name: 'air', type: 'air' }; };
    const blocks = source(blockBot);
    const value = blocks.read({ scope: 'blocks', blocks: [{ x: 1, y: 63, z: 2 }, { x: 2, y: 63, z: 2 }] }).find(item => item.kind === 'blocks').value;
    assert(reads === 2 && value.blocks.length === 1 && value.blocks[0].name === 'air', 'real observed air should survive, unloaded null should not');
    assert(value.coverage.blocks.unknownPositions.length === 1 && value.coverage.blocks.complete === false, 'unloaded position must remain an explicit coverage gap');
    blocks.close(); sourceCases.push('observed-air-is-distinct-from-unloaded');
}
{
    const blockBot = new FakeBot(); let reads = 0;
    blockBot.blockAt = position => { reads++; return { position, name: 'stone' }; };
    const blocks = source(blockBot, 1);
    const value = blocks.read({ scope: 'blocks', blocks: [{ x: 1, y: 63, z: 2 }, { x: 2, y: 63, z: 2 }] }).find(item => item.kind === 'blocks').value;
    assert(reads === 1 && value.blocks.length === 1 && value.coverage.blocks.truncated && value.coverage.blocks.requestedCount === 2, 'explicit SDK block reads must stay bounded and retain unread coverage');
    blocks.close(); sourceCases.push('bounded-physical-block-read-count');
}
{
    const taskRef = { runId: 'run:sdk-integrity', planId: 'plan:sdk', taskId: 'task:entities' };
    const task = { id: taskRef.taskId, taskRef, assignee: 'A', acceptance: [{ type: 'world_state', key: 'entities', equals: [] }] };
    async function verifySdk(bot, maxItems = 8) {
        const sdk = source(bot, maxItems);
        const reader = new WorldEvidenceAdapter({ worldAdapter: sdk, runId: taskRef.runId, agentId: 'A', clock: () => 2000 });
        const read = await reader.read({ taskRef, requirements: ['entities'] });
        const store = new EvidenceStore(); store.appendObservedMany(read.evidence);
        const result = new VerificationPolicy({ now: () => 2001 }).evaluate({ task, evidence: store });
        sdk.close(); return { read, result };
    }
    const emptyBot = new FakeBot(); emptyBot.entities = {};
    const known = await verifySdk(emptyBot);
    assert(known.read.complete && known.result.verified, 'known empty loaded SDK entities should retain the verifying path');
    const missingBot = new FakeBot(); missingBot.entities = undefined;
    const unknown = await verifySdk(missingBot);
    assert(!unknown.read.complete && !unknown.result.verified, 'missing SDK entities must not verify as an empty set');
    const clippedBot = new FakeBot(); clippedBot.entities.more = { id: 'more', position: { x: 2, y: 64, z: 2 } };
    const partial = await verifySdk(clippedBot, 1);
    assert(!partial.read.complete && !partial.result.verified, 'SDK source clipping must not be erased before WorldEvidence/Policy');
    sourceCases.push('sdk-to-world-evidence-to-policy-integrity');
}

{
    const unknownBot = new FakeBot(); unknownBot.getEntities = () => ({ items: [], status: 'unknown' });
    const sdk = source(unknownBot);
    const value = sdk.read({ scope: 'nearby' }).find(item => item.kind === 'nearby').value;
    assert(value.entities === null && !value.coverage.entities.complete, 'SDK unknown status must survive both projections');
    sdk.close(); sourceCases.push('sdk-status-unknown-is-not-observed-empty');
}

console.log(JSON.stringify({
    ok: true,
    offline: true,
    realMinecraft: false,
    realLlmInvoked: false,
    sourceCases,
    snapshotKinds: snapshot.map(item => item.kind),
    subscribedEvents: received.map(item => item.value.event),
    stored: store.size,
}));
