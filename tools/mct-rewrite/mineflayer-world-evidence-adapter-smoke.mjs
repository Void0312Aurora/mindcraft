import { ObservationStore } from '../../src/mct/observation/index.js';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { WorldEvidenceAdapter } from '../../src/mct/adapters/minecraft/world-evidence-adapter.js';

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
        this.inventory = { items: () => [
            { name: 'cobblestone', count: 12, slot: 4 },
            { name: 'torch', count: 8, slot: 5 },
        ] };
        this.entities = {
            zombie: { id: 'zombie:1', type: 'zombie', position: { x: 4, y: 64, z: 2 }, health: 20 },
            sheep: { id: 'sheep:1', type: 'sheep', position: { x: 6, y: 64, z: 2 }, health: 8 },
        };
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

const bot = new FakeBot();
const store = new ObservationStore();
const world = new MineflayerWorldAdapter({ bot, store, runId: 'run:evidence-fake', agentId: 'agent:1', clock: () => 1000 });
const evidenceAdapter = new WorldEvidenceAdapter({
    worldAdapter: world,
    runId: 'run:evidence-fake',
    agentId: 'agent:1',
    clock: () => 1000,
    maxItems: 8,
    maxBlocks: 8,
    maxEntities: 8,
});

const result = await evidenceAdapter.read({
    taskId: 'task:1',
    actionId: 'action:1',
    subjectId: 'agent:1',
    maxItems: 1,
    maxBlocks: 1,
    maxEntities: 1,
    blocks: [{ x: 2, y: 64, z: 2 }, { x: 3, y: 64, z: 2 }],
});
const evidence = result.evidence[0];
assert(result.complete === false, 'bounded prefixes must report incomplete rather than prove absence');
assert(['inventory', 'blocks', 'entities'].every(scope => result.missingScopes.includes(scope)), 'truncated scopes should be explicit');
const completeRead = await evidenceAdapter.read({ taskId: 'task:1', planId: 'plan:1', requirements: ['position', 'inventory', 'blocks', 'entities'], blocks: [{ x: 2, y: 64, z: 2 }, { x: 3, y: 64, z: 2 }] });
assert(completeRead.complete === true, 'full observed bounded data should remain verifiable');
assert(completeRead.evidence[0].taskRef.planId === 'plan:1', 'evidence should retain plan-qualified task identity');
assert(evidence.type === 'world_state' && evidence.kind === 'world_state', 'evidence should be world_state');
assert(evidence.runId === 'run:evidence-fake' && evidence.agentId === 'agent:1', 'evidence should retain run identity');
assert(evidence.taskId === 'task:1' && evidence.actionId === 'action:1', 'evidence should retain task/action identity');
assert(evidence.source === 'minecraft_observer' && evidence.trust === 'observed', 'evidence source and trust should be explicit');
assert(evidence.data.position.x === 1 && evidence.data.worldTick === 120, 'evidence should include position/worldTick');
assert(evidence.data.inventory.length === 1, 'maxItems should bound inventory');
assert(evidence.data.entities.length === 1, 'maxEntities should bound entities');
assert(evidence.data.blocks.length === 1, 'maxBlocks should bound blocks');
assert(evidence.observationIds.length > 0, 'evidence should retain observation ids');

let aborted = false;
try {
    await evidenceAdapter.read({ taskId: 'task:1', signal: { aborted: true } });
} catch (error) {
    aborted = error.name === 'AbortError';
}
assert(aborted, 'aborted reads should produce AbortError');

const received = [];
const subscription = await evidenceAdapter.observe({ taskId: 'task:1', actionId: 'action:2' }, item => received.push(item), { events: ['death'] });
assert(subscription.subscriptionId && typeof subscription.cancel === 'function', 'observe should return cleanup handle');
bot.health = 0;
bot.entity.health = 0;
bot.emit('death');
await new Promise(resolve => setTimeout(resolve, 0));
assert(received.length === 1 && received[0]?.trust === 'observed', `subscription should produce observed evidence: ${JSON.stringify(received)}`);
assert(received[0].observationIds.length > 0, 'subscribed evidence should retain parent observations');
assert(subscription.cancel() === true, 'subscription cleanup should succeed');
bot.emit('death');
await Promise.resolve();
assert(received.length === 1, 'cleaned subscription should stop evidence callbacks');
assert(store.assertInvariants() === true, 'world observations should preserve store invariants');

evidenceAdapter.close();
world.close();
console.log(JSON.stringify({
    ok: true,
    offline: true,
    realMinecraft: false,
    realLlmInvoked: false,
    evidence: result.evidence.length,
    bounded: { inventory: evidence.data.inventory.length, entities: evidence.data.entities.length, blocks: evidence.data.blocks.length },
    callbacks: received.length,
    trust: evidence.trust,
}));
