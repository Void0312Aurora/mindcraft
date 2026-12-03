// Mineflayer boundary adapter. The Mineflayer bot is accepted only here and is
// projected into the runtime-neutral MinecraftObservationAdapter facade.

import { MinecraftObservationAdapter } from './observation-adapter.js';
import { TerrainScanAdapter } from './terrain-scan-adapter.js';
import { previewMineflayerPath } from './path-preview.js';
import { inspectPlacement } from './placement-inspection.js';
import { inspectCrafting } from './crafting-inspection.js';
import { inspectCollection } from './collection-inspection.js';
import { inspectResources } from './resource-inspection.js';
import { inspectBlockSight } from './block-sight-inspection.js';
import Vec3 from 'vec3';

const EVENT_NAMES = Object.freeze({
    death: 'death',
    respawn: 'respawn',
    spawn: 'spawn',
    health: 'health',
    breath: 'breath',
    move: 'navigation',
    entitySpawn: 'entity_spawn',
    entityGone: 'entity_gone',
    blockUpdate: 'block_update',
    time: 'time',
});
const DEFAULT_EVENTS = Object.freeze(Object.keys(EVENT_NAMES));

const asNumber = value => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const text = value => value === undefined || value === null ? null : String(value);
const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
};

function positionOf(value) {
    const position = value?.position ?? value?.pos ?? value;
    if (!position || typeof position !== 'object') return null;
    const x = asNumber(position.x);
    const y = asNumber(position.y);
    const z = asNumber(position.z);
    return x === null || y === null || z === null ? null : { x, y, z };
}

function entityValue(entity) {
    if (!entity) return null;
    return {
        id: text(entity.id ?? entity.uuid ?? entity.name),
        type: text(entity.type ?? entity.kind ?? entity.name),
        name: text(entity.displayName ?? entity.username ?? entity.name),
        position: positionOf(entity),
        health: asNumber(entity.health),
    };
}

function blockValue(block) {
    if (!block) return null;
    return {
        position: positionOf(block.position ?? block),
        name: text(block.name ?? block.type ?? block.block),
        type: text(block.type),
    };
}

function eventOptions(value) {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') return [value];
    if (value && typeof value === 'object') return value.events ?? value.topics ?? DEFAULT_EVENTS;
    return DEFAULT_EVENTS;
}

export class MineflayerWorldAdapter {
    constructor({ bot, store = null, runId = 'run:default', agentId = null, clock = () => Date.now(), maxItems = 64, source = 'minecraft', terrainOptions = {} } = {}) {
        if (!bot || typeof bot !== 'object') throw new TypeError('MineflayerWorldAdapter requires a bot facade');
        if (typeof clock !== 'function') throw new TypeError('clock must be a function');
        this.bot = bot;
        this.closed = false;
        this.subscriptionSequence = 0;
        this.subscriptions = new Map();
        this.world = this._worldFacade();
        this.terrain = new TerrainScanAdapter({ bot, world: this.world, ...terrainOptions });
        this.observer = new MinecraftObservationAdapter({ bot, world: this.world, store, runId, agentId, clock, maxItems, source });
    }

    _assertOpen() {
        if (this.closed) throw new Error('MineflayerWorldAdapter is closed');
    }

    _worldFacade() {
        const bot = this.bot;
        return {
            getWorldTick: () => bot.worldTick ?? bot.time?.age ?? bot.time?.worldAge ?? bot.world?.worldTick ?? null,
            getDimension: () => bot.game?.dimension ?? bot.dimension ?? bot.world?.dimension ?? null,
            getEntities: ({ center = null, radius = null, maxItems = 64 } = {}) => {
                const limit = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : 64;
                const getter = typeof bot.getEntities === 'function';
                const source = getter ? bot.getEntities({ center, radius, maxItems: limit }) : (bot.entities ?? bot.world?.entities ?? null);
                const envelope = source && typeof source === 'object' && !Array.isArray(source) && Object.prototype.hasOwnProperty.call(source, 'items') ? source : null;
                const raw = envelope ? envelope.items : source;
                const metadata = envelope?.coverage ?? envelope ?? source?.coverage ?? {};
                if (raw == null || typeof raw !== 'object' || typeof raw.then === 'function') return { items: null, coverage: { scope: 'loaded_entities', complete: false, status: 'unknown', totalCount: null, truncated: false } };
                const entities = (Array.isArray(raw) ? raw : Object.values(raw)).filter(value => value !== null && value !== undefined);
                const items = entities.slice(0, limit);
                const saturatedUnknown = getter && entities.length >= limit && metadata.complete !== true;
                const sourceIncomplete = metadata.complete === false || ['partial', 'unknown', 'unavailable'].includes(metadata.status);
                const totalCount = Number.isSafeInteger(metadata.totalCount) && metadata.totalCount >= 0 ? metadata.totalCount
                    : saturatedUnknown || sourceIncomplete || metadata.truncated === true ? null : entities.length;
                const truncated = metadata.truncated === true || entities.length > limit || saturatedUnknown || (totalCount !== null && totalCount > items.length);
                const invalidMetadata = (Object.prototype.hasOwnProperty.call(metadata, 'totalCount') && (!Number.isSafeInteger(metadata.totalCount) || metadata.totalCount < 0))
                    || (Object.prototype.hasOwnProperty.call(metadata, 'complete') && typeof metadata.complete !== 'boolean')
                    || (Object.prototype.hasOwnProperty.call(metadata, 'truncated') && typeof metadata.truncated !== 'boolean');
                const complete = !invalidMetadata && !sourceIncomplete && !truncated && (totalCount === null || totalCount === entities.length);
                return { items, coverage: { scope: metadata.scope ?? 'loaded_entities', status: complete ? 'observed' : 'partial', complete, totalCount, returnedCount: items.length, truncated } };
            },
            getBlock: position => {
                if (typeof bot.blockAt === 'function') return bot.blockAt(new Vec3(position.x, position.y, position.z));
                if (typeof bot.getBlock === 'function') return bot.getBlock(position);
                if (typeof bot.world?.getBlock === 'function') return bot.world.getBlock(new Vec3(position.x, position.y, position.z));
                return null;
            },
            getBlocks: ({ center = null, radius = null, maxItems = 64 } = {}) => {
                if (typeof bot.getBlocks === 'function') return bot.getBlocks({ center, radius, maxItems });
                if (typeof bot.world?.getBlocks === 'function') return bot.world.getBlocks({ center, radius, maxItems });
                return null;
            },
            getNavigationState: () => clone(bot.navigation ?? bot.pathfinder?.navigation ?? null),
            entities: bot.entities,
            dimension: bot.game?.dimension ?? bot.dimension ?? null,
        };
    }

    snapshot(request = {}) {
        this._assertOpen();
        if (request.scope === 'terrain') {
            const terrain = this.terrain.query(request);
            return this.observer.observeEvent('terrain_local', terrain, { parentIds: request.parentIds ?? [] });
        }
        if (request.scope === 'placement') {
            if (request.signal?.aborted) throw Object.assign(new Error('placement observation cancelled'), { code: 'ABORTED' });
            const preview = this.previewPlacement(request);
            return this.observer.observeEvent('placement_preview', preview, { parentIds: request.parentIds ?? [] });
        }
        if (request.scope === 'crafting') {
            if (request.signal?.aborted) throw Object.assign(new Error('crafting observation cancelled'), { code: 'ABORTED' });
            return this.observer.observeEvent('crafting_preview', this.previewCrafting(request), { parentIds: request.parentIds ?? [] });
        }
        if (request.scope === 'sight') return this.observer.observeEvent('sight_preview', { ...inspectBlockSight({ bot: this.bot, target: request.target, maxDistance: request.maxDistance, signal: request.signal }), observedAt: this.observer.clock() }, { parentIds: request.parentIds ?? [] });
        if (request.scope === 'resources') return this.observer.observeEvent('resource_discovery', inspectResources({ bot: this.bot, input: request, now: this.observer.clock, signal: request.signal }), { parentIds: request.parentIds ?? [] });
        if (request.scope === 'collection') {
            if (request.signal?.aborted) throw Object.assign(new Error('collection observation cancelled'), { code: 'ABORTED' });
            return this.observer.observeEvent('collection_preview', this.previewCollection(request), { parentIds: request.parentIds ?? [] });
        }
        return this.observer.snapshot(request);
    }

    observe(request = {}) {
        return this.snapshot(request);
    }

    read(request = {}) {
        return this.snapshot(request);
    }

    collectSnapshot(request = {}) {
        return this.snapshot(request);
    }

    terrainQuery(request = {}) {
        this._assertOpen();
        return this.terrain.querySurface(request);
    }

    surfaceQuery(request = {}) {
        return this.terrainQuery(request);
    }

    previewCollection(request = {}) {
        this._assertOpen();
        return inspectCollection({ bot: this.bot, input: request, now: this.observer.clock });
    }

    previewCrafting(request = {}) {
        this._assertOpen();
        return inspectCrafting({ bot: this.bot, input: request, now: this.observer.clock });
    }

    previewPlacement(request = {}) {
        this._assertOpen();
        return inspectPlacement({ bot: this.bot, input: request, now: this.observer.clock });
    }

    previewNavigation(request = {}) {
        this._assertOpen();
        return previewMineflayerPath({ bot: this.bot, ...request });
    }

    planTerrainRoute(request = {}) {
        this._assertOpen();
        return this.terrain.planRoute(request);
    }

    _payload(eventName, args) {
        const first = args[0];
        switch (eventName) {
        case 'death':
            return { event: 'death', position: positionOf(this.bot.entity), dimension: this.bot.game?.dimension ?? null, health: asNumber(this.bot.health), ...this.observer.breathingState() };
        case 'respawn':
        case 'spawn':
            return { event: eventName, position: positionOf(this.bot.entity), dimension: this.bot.game?.dimension ?? this.bot.dimension ?? null, health: asNumber(this.bot.health) };
        case 'health':
            return { event: 'health_changed', health: asNumber(this.bot.health), food: asNumber(this.bot.food), source: text(first?.source) };
        case 'breath':
            return { event: 'breath', ...this.observer.breathingState() };
        case 'move':
            return { event: 'move', position: positionOf(this.bot.entity), navigation: clone(this.bot.navigation ?? null) };
        case 'entitySpawn':
            return { event: 'entity_spawn', entity: entityValue(first) };
        case 'entityGone':
            return { event: 'entity_gone', entity: entityValue(first) };
        case 'blockUpdate':
            return { event: 'block_update', block: blockValue(first), previous: blockValue(args[1]) };
        case 'time':
            return { event: 'time', worldTick: asNumber(this.bot.worldTick ?? this.bot.time?.age), timeOfDay: asNumber(this.bot.time?.timeOfDay) };
        default:
            return { event: eventName, value: clone(first) };
        }
    }

    _emit(eventName, args) {
        const mapped = EVENT_NAMES[eventName] ?? eventName;
        const payload = this._payload(eventName, args);
        if (mapped === 'navigation') return this.observer.recordNavigation(payload);
        if (mapped === 'respawn') return this.observer.recordRespawn(payload);
        if (mapped === 'death') return this.observer.recordDeath(payload);
        return this.observer.observeEvent('world_event', payload);
    }

    subscribe(listener, options = {}) {
        this._assertOpen();
        if (Array.isArray(listener) || typeof listener === 'string') {
            const events = listener;
            listener = options;
            options = { events };
        }
        if (typeof listener !== 'function') throw new TypeError('listener must be a function');
        const requested = eventOptions(options).map(String).filter(name => EVENT_NAMES[name] || typeof this.bot.on === 'function');
        if (typeof this.bot.on !== 'function') throw new TypeError('bot must expose on(event, listener)');
        const id = `subscription:${this.subscriptionSequence++}`;
        const handlers = [];
        for (const eventName of requested) {
            const handler = (...args) => {
                if (this.closed || !this.subscriptions.has(id)) return;
                const observation = this._emit(eventName, args);
                listener(clone(observation));
            };
            this.bot.on(eventName, handler);
            handlers.push({ eventName, handler });
        }
        this.subscriptions.set(id, { id, listener, handlers });
        const cancel = () => this.unsubscribe(id);
        cancel.subscriptionId = id;
        cancel.unsubscribe = cancel;
        return cancel;
    }

    on(listener, options = {}) {
        return this.subscribe(listener, options);
    }

    listen(listener, options = {}) {
        return this.subscribe(listener, options);
    }

    unsubscribe(subscription) {
        const id = typeof subscription === 'function' ? subscription.subscriptionId : String(subscription ?? '');
        const record = this.subscriptions.get(id);
        if (!record) return false;
        for (const { eventName, handler } of record.handlers) {
            if (typeof this.bot.removeListener === 'function') this.bot.removeListener(eventName, handler);
            else if (typeof this.bot.off === 'function') this.bot.off(eventName, handler);
        }
        this.subscriptions.delete(id);
        return true;
    }

    off(subscription) {
        return this.unsubscribe(subscription);
    }

    cancel(subscription) {
        return this.unsubscribe(subscription);
    }

    close() {
        if (this.closed) return { closed: true };
        for (const id of [...this.subscriptions.keys()]) this.unsubscribe(id);
        this.closed = true;
        this.observer.close();
        return { closed: true };
    }
}

export function createMineflayerWorldAdapter(options) {
    return new MineflayerWorldAdapter(options);
}

export default MineflayerWorldAdapter;
