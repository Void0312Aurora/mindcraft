// Runtime-neutral Minecraft observation adapter.
// The adapter only consumes an injected facade; it imports no Minecraft/runtime code.

const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const asNumber = value => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
};
const text = value => value === undefined || value === null ? null : String(value);

function positionOf(value) {
    const position = value?.position ?? value?.pos ?? value;
    if (!position || typeof position !== 'object') return null;
    const x = asNumber(position.x);
    const y = asNumber(position.y);
    const z = asNumber(position.z);
    return x === null || y === null || z === null ? null : { x, y, z };
}

// A collection's presence, completeness and bounded projection are separate
// facts. Null never means an observed empty collection.
function collectionFacts(source, maxItems, mapper, { scope, getterLimit = null, error = null } = {}) {
    const envelope = source && typeof source === 'object' && !Array.isArray(source) && own(source, 'items') ? source : null;
    const raw = envelope ? envelope.items : source;
    const metadata = envelope?.coverage ?? envelope ?? source?.coverage ?? {};
    const values = raw == null || typeof raw !== 'object' || typeof raw.then === 'function' ? null
        : Array.isArray(raw) ? raw.filter(value => value !== null && value !== undefined) : Object.values(raw).filter(value => value !== null && value !== undefined);
    if (values === null) return { items: null, coverage: { scope, status: 'unknown', complete: false, totalCount: null, returnedCount: null, truncated: false, invalidCount: 0, error: error ?? metadata.error ?? null } };
    const mapped = values.slice(0, maxItems).map(mapper);
    const items = mapped.filter(Boolean);
    const invalidCount = mapped.length - items.length;
    const declaredTotal = Number.isSafeInteger(metadata.totalCount) && metadata.totalCount >= 0 ? metadata.totalCount : null;
    const boundedGetterUnknown = getterLimit !== null && values.length >= getterLimit && metadata.complete !== true;
    const sourceIncomplete = metadata.complete === false || ['partial', 'unknown', 'unavailable'].includes(metadata.status);
    const totalCount = declaredTotal ?? (boundedGetterUnknown || metadata.truncated === true || sourceIncomplete ? null : values.length);
    const truncated = metadata.truncated === true || values.length > maxItems || (declaredTotal !== null && declaredTotal > items.length) || boundedGetterUnknown;
    const invalidMetadata = (own(metadata, 'totalCount') && declaredTotal === null)
        || (own(metadata, 'complete') && typeof metadata.complete !== 'boolean')
        || (own(metadata, 'truncated') && typeof metadata.truncated !== 'boolean');
    const complete = !error && !invalidMetadata && !sourceIncomplete && invalidCount === 0 && !truncated && (declaredTotal === null || declaredTotal === values.length);
    const unknownEmpty = items.length === 0 && !complete;
    return { items: unknownEmpty ? null : items, coverage: {
        scope, status: unknownEmpty ? 'unknown' : complete ? 'observed' : 'partial',
        complete, totalCount, returnedCount: items.length, truncated, invalidCount, error: error ?? metadata.error ?? null,
    } };
}

function itemSummary(item) {
    if (!item) return null;
    const name = item.name ?? item.type ?? item.item ?? item.id;
    const count = asNumber(item.count ?? item.quantity);
    if (name === undefined || name === null || count === null || count <= 0) return null;
    return {
        name: String(name),
        count,
        slot: asNumber(item.slot),
        type: text(item.type),
        durabilityUsed: asNumber(item.durabilityUsed ?? item.damage ?? item.Damage),
    };
}

function entitySummary(entity) {
    if (!entity || (entity.id ?? entity.uuid ?? entity.name) == null) return null;
    const position = positionOf(entity);
    return {
        id: text(entity.id ?? entity.uuid ?? entity.name),
        type: text(entity.type ?? entity.kind ?? entity.name),
        name: text(entity.displayName ?? entity.username ?? entity.name),
        position,
        health: asNumber(entity.health),
        distance: asNumber(entity.distance),
    };
}

function blockSummary(block, requested) {
    if (!block || block.loaded === false || block.known === false) return null;
    const position = positionOf(block.position ?? requested);
    const name = text(block.name ?? block.type ?? block.block);
    if (!position || name === null) return null;
    return {
        position,
        name,
        type: text(block.type),
        properties: clone(block.properties ?? {}),
    };
}

function unique(values) {
    return [...new Set(values.filter(value => value !== null && value !== undefined && value !== ''))];
}

export class MinecraftObservationAdapter {
    constructor({ bot = null, world = null, store = null, runId = 'run:default', agentId = null, clock = () => Date.now(), maxItems = 64, source = 'minecraft' } = {}) {
        if (!bot && !world) throw new TypeError('MinecraftObservationAdapter requires a bot or world facade');
        if (typeof clock !== 'function') throw new TypeError('clock must be a function');
        if (store !== null && typeof store?.append !== 'function' && typeof store?.appendMany !== 'function') throw new TypeError('store must expose append or appendMany');
        this.store = store;
        this.bot = bot;
        this.world = world;
        this.runId = String(runId);
        this.agentId = agentId === null || agentId === undefined ? null : String(agentId);
        this.clock = clock;
        this.maxItems = Number.isSafeInteger(maxItems) && maxItems > 0 ? maxItems : 64;
        this.source = String(source);
        this.sequence = 0;
        this.closed = false;
        this.previous = null;
        this.lastSnapshotId = null;
    }

    _assertOpen() {
        if (this.closed) throw new Error('MinecraftObservationAdapter is closed');
    }

    _now() {
        const value = this.clock();
        return Number.isFinite(Number(value)) ? Number(value) : Date.now();
    }

    _worldTick() {
        const candidates = [
            typeof this.world?.getWorldTick === 'function' ? this.world.getWorldTick() : null,
            typeof this.world?.getTime === 'function' ? this.world.getTime() : null,
            this.world?.worldTick,
            this.world?.time,
            this.bot?.worldTick,
        ];
        return candidates.map(asNumber).find(value => value !== null) ?? null;
    }

    _nextId(kind) {
        const id = `${this.runId}:observation:${this.sequence}:${kind}`;
        this.sequence += 1;
        return id;
    }

    _observation(kind, value, { observedAt, worldTick, parentIds = [], confidence = 1, snapshotId = null } = {}) {
        return {
            id: this._nextId(kind),
            runId: this.runId,
            agentId: this.agentId,
            kind,
            type: kind,
            value: clone(value),
            payload: clone(value),
            source: this.source,
            observedAt,
            worldTick,
            snapshotId,
            confidence: Math.max(0, Math.min(1, Number(confidence))),
            parentIds: unique(parentIds),
        };
    }

    _player() {
        return this.bot?.entity ?? this.bot?.player ?? this.bot ?? {};
    }

    _position() {
        const fromFacade = typeof this.bot?.getPosition === 'function' ? this.bot.getPosition() : (typeof this.world?.getPosition === 'function' ? this.world.getPosition() : null);
        return positionOf(fromFacade) ?? positionOf(this._player()) ?? positionOf(this.bot);
    }

    _dimension() {
        const fromFacade = typeof this.bot?.getDimension === 'function' ? this.bot.getDimension() : (typeof this.world?.getDimension === 'function' ? this.world.getDimension() : null);
        return text(fromFacade ?? this.bot?.game?.dimension ?? this.bot?.dimension ?? this.world?.dimension);
    }

    // These are read-only, bounded facts. Missing SDK values stay null; a
    // liquid block sample does not assert the player's exact eye immersion.
    breathingState() {
        const boolean = (...values) => values.find(value => typeof value === 'boolean') ?? null;
        const raw = (...values) => values.map(asNumber).find(value => value !== null) ?? null;
        const player = this._player();
        let facade = null;
        try { facade = this.bot?.getBreathingState?.() ?? this.world?.getBreathingState?.() ?? null; } catch { /* missing facts remain unknown */ }
        const oxygenLevel = raw(facade?.oxygenLevel, this.bot?.oxygenLevel, this.world?.oxygenLevel);
        // Mineflayer may expose -1 before the first entity-metadata breath
        // packet. Preserve that as unknown rather than handing an impossible
        // oxygen value to the model/HUD.
        const observedOxygenLevel = oxygenLevel !== null && oxygenLevel >= 0 && oxygenLevel <= 20 ? oxygenLevel : null;
        const metadataKeys = this.bot?.registry?.entitiesByName?.[player?.name]?.metadataKeys ?? this.bot?.registry?.entitiesByName?.player?.metadataKeys;
        const airKey = Array.isArray(metadataKeys) ? metadataKeys.indexOf('air_supply') : -1;
        const metadataAir = airKey >= 0 ? player?.metadata?.[airKey] : player?.metadata?.air_supply;
        const airSupply = raw(facade?.airSupply, this.bot?.airSupply, player?.airSupply, this.world?.airSupply, metadataAir?.value ?? metadataAir);
        const position = this._position(), eyeHeight = raw(player?.eyeHeight);
        const sample = (point, block = null) => {
            const blockPosition = point ? { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) } : null;
            if (!block && blockPosition) {
                try {
                    if (typeof this.world?.getBlock === 'function') block = this.world.getBlock(blockPosition);
                    else if (typeof this.bot?.getBlock === 'function') block = this.bot.getBlock(blockPosition);
                } catch { /* unloaded/failed stays unknown */ }
            }
            const name = block?.loaded === false || block?.known === false ? null : text(block?.name)?.replace(/^minecraft:/, '') ?? null;
            let properties = null;
            try { properties = block?.getProperties?.() ?? block?.properties ?? null; } catch { /* unknown surface */ }
            const liquid = name === null ? null : boolean(block?.liquid) ?? ['water', 'flowing_water', 'lava', 'flowing_lava', 'bubble_column'].includes(name);
            const level = raw(properties?.level);
            // This is a conservative lower fluid surface. The block above can
            // raise it; avoid asserting non-immersion at a shallow unknown edge.
            const lowerSurface = level !== null ? (level >= 8 ? 8 / 9 : (8 - level) / 9) : name === 'bubble_column' ? 8 / 9 : null;
            const immersed = liquid === false && properties?.waterlogged !== true ? false
                : liquid === true && point && lowerSurface !== null && point.y - Math.floor(point.y) < lowerSurface ? true : null;
            return { position: positionOf(block?.position) ?? blockPosition, name, liquid, immersed, fluidLevel: level };
        };
        // Two local samples only: no search, ray replacement or route choice.
        const feet = sample(position, facade?.liquidSamples?.feet);
        const head = sample(position && eyeHeight !== null && eyeHeight >= 0 ? { ...position, y: position.y + eyeHeight } : null, facade?.liquidSamples?.head);
        return { oxygenLevel: observedOxygenLevel, airSupply: airSupply !== null && airSupply >= 0 ? airSupply : null,
            inWater: boolean(facade?.inWater, this.bot?.inWater, player?.isInWater),
            submerged: boolean(facade?.submerged, this.bot?.submerged, player?.submerged, player?.isUnderWater) ?? head.immersed,
            feetLiquid: boolean(facade?.feetLiquid, this.bot?.feetLiquid, player?.feetLiquid) ?? feet.liquid,
            headLiquid: boolean(facade?.headLiquid, this.bot?.headLiquid, player?.headLiquid) ?? head.liquid,
            ...(this.bot?.mctSwimExecutor ? { locomotionSupport: this.bot.mctSwimExecutor.state() } : {}),
            liquidSamples: { feet, head, headYSource: position && eyeHeight !== null && eyeHeight >= 0 ? 'eyeHeight' : 'unknown' } };
    }

    _inventory({ maxItems = this.maxItems } = {}) {
        try {
            const inventory = typeof this.bot?.getInventory === 'function' ? this.bot.getInventory()
                : this.bot?.inventory ?? (typeof this.world?.getInventory === 'function' ? this.world.getInventory() : this.world?.inventory);
            let source = null;
            if (Array.isArray(inventory)) source = inventory;
            else if (typeof inventory?.items === 'function') source = inventory.items();
            else if (Array.isArray(inventory?.items) || own(inventory, 'items')) source = inventory;
            else if (Array.isArray(inventory?.slots)) source = inventory.slots;
            return collectionFacts(source, maxItems, itemSummary, { scope: 'inventory' });
        } catch (error) {
            return collectionFacts(null, maxItems, itemSummary, { scope: 'inventory', error: String(error?.code ?? 'INVENTORY_READ_FAILED') });
        }
    }

    _entities({ center = null, radius = null, maxItems = this.maxItems } = {}) {
        const readLimit = Math.min(this.maxItems + 1, maxItems + 1);
        try {
            let source, getterLimit = null;
            if (typeof this.world?.getEntities === 'function') { source = this.world.getEntities({ center, radius, maxItems: readLimit }); getterLimit = readLimit; }
            else if (typeof this.bot?.getEntities === 'function') { source = this.bot.getEntities({ center, radius, maxItems: readLimit }); getterLimit = readLimit; }
            else source = this.world?.entities ?? this.bot?.entities ?? null;
            return collectionFacts(source, maxItems, entitySummary, { scope: 'loaded_entities', getterLimit });
        } catch (error) {
            return collectionFacts(null, maxItems, entitySummary, { scope: 'loaded_entities', error: String(error?.code ?? 'ENTITY_READ_FAILED') });
        }
    }

    _blocks({ blocks = undefined, center = null, radius = null, maxItems = this.maxItems } = {}) {
        const explicit = Array.isArray(blocks) && blocks.length > 0;
        const readLimit = Math.min(this.maxItems + 1, maxItems + 1);
        const unknownPositions = [];
        let readErrors = 0;
        try {
            let source = explicit ? blocks : null, getterLimit = null;
            if (!explicit && typeof this.world?.getBlocks === 'function') { source = this.world.getBlocks({ center, radius, maxItems: readLimit }); getterLimit = readLimit; }
            const result = collectionFacts(source, maxItems, requested => {
                const position = positionOf(requested);
                let block = null;
                try {
                    // Caller-supplied coordinates/names are not world facts.
                    if (explicit || !(requested?.name ?? requested?.block)) {
                        if (position && typeof this.world?.getBlock === 'function') block = this.world.getBlock(position);
                        else if (position && typeof this.bot?.getBlock === 'function') block = this.bot.getBlock(position);
                    } else block = requested;
                } catch { readErrors++; }
                const value = blockSummary(block, position);
                if (!value) unknownPositions.push(clone(position));
                return value;
            }, { scope: explicit ? 'requested_positions' : 'source_blocks', getterLimit });
            result.coverage.requestedCount = explicit ? blocks.length : null;
            result.coverage.unknownPositions = unknownPositions;
            result.coverage.readErrors = readErrors;
            return result;
        } catch (error) {
            return collectionFacts(null, maxItems, value => value, { scope: explicit ? 'requested_positions' : 'source_blocks', error: String(error?.code ?? 'BLOCK_READ_FAILED') });
        }
    }

    _navigation() {
        if (typeof this.bot?.getNavigationState === 'function') return clone(this.bot.getNavigationState());
        if (typeof this.world?.getNavigationState === 'function') return clone(this.world.getNavigationState());
        return clone(this.bot?.navigation ?? this.world?.navigation ?? null);
    }

    _health() {
        return asNumber(this.bot?.health ?? this._player()?.health);
    }

    _food() {
        return asNumber(this.bot?.food ?? this.bot?.foodSaturation ?? this._player()?.food);
    }

    _eventObservations({ observedAt, worldTick, parentIds, position, health, navigation } = {}) {
        const events = [];
        const previous = this.previous;
        if (previous && previous.health !== null && health !== null) {
            if (previous.health > 0 && health <= 0) events.push(this._observation('world_event', { event: 'death', health, position }, { observedAt, worldTick, parentIds, confidence: 1 }));
            if (previous.health <= 0 && health > 0) events.push(this._observation('world_event', { event: 'respawn', health, position }, { observedAt, worldTick, parentIds, confidence: 1 }));
        }
        const previousNavigation = previous?.navigation;
        if (navigation !== null && JSON.stringify(previousNavigation) !== JSON.stringify(navigation)) {
            events.push(this._observation('navigation', navigation, { observedAt, worldTick, parentIds, confidence: 1 }));
        }
        return events;
    }

    snapshot(request = {}) {
        this._assertOpen();
        const scope = request.scope ?? 'full';
        const maxItems = Number.isSafeInteger(request.maxItems) && request.maxItems > 0 ? Math.min(request.maxItems, this.maxItems) : this.maxItems;
        const observedAt = this._now();
        const worldTick = this._worldTick();
        const position = this._position();
        const health = this._health();
        const food = this._food();
        const dimension = this._dimension();
        const navigation = this._navigation();
        const requestedParents = Array.isArray(request.parentIds) ? request.parentIds.map(String) : [];
        const rootParents = unique([...requestedParents, this.lastSnapshotId]);
        const observations = [];
        const snapshotId = `${this.runId}:snapshot:${this.sequence}`;
        const timed = coverage => ({ ...coverage, observedAt, worldTick, snapshotId, confidence: 1 });
        if (scope === 'self' || scope === 'full') {
            const inventory = this._inventory({ maxItems });
            const self = this._observation('self_state', { position, dimension, health, food, ...this.breathingState(), inventory: inventory.items,
                coverage: { inventory: timed(inventory.coverage) } }, { observedAt, worldTick, snapshotId, parentIds: rootParents, confidence: position ? 1 : 0.5 });
            observations.push(self);
            this.lastSnapshotId = self.id;
        }
        if (scope === 'nearby' || scope === 'entities' || scope === 'full') {
            const entities = this._entities({ center: request.center ?? position, radius: request.radius ?? null, maxItems });
            observations.push(this._observation('nearby', { entities: entities.items, coverage: { entities: timed(entities.coverage) } },
                { observedAt, worldTick, snapshotId, parentIds: unique([...rootParents, this.lastSnapshotId]), confidence: 1 }));
        }
        if (scope === 'blocks' || scope === 'full') {
            const blocks = this._blocks({ blocks: request.blocks, center: request.center ?? position, radius: request.radius ?? null, maxItems });
            observations.push(this._observation('blocks', { blocks: blocks.items, coverage: { blocks: timed(blocks.coverage) } },
                { observedAt, worldTick, snapshotId, parentIds: unique([...rootParents, this.lastSnapshotId]), confidence: 1 }));
        }
        observations.push(...this._eventObservations({ observedAt, worldTick, parentIds: unique([...rootParents, this.lastSnapshotId]), position, health, navigation }));
        this.previous = { position, health, food, dimension, navigation, snapshotId: this.lastSnapshotId };
        return this._commit(observations);
    }

    _commit(observations) {
        const values = observations.map(clone);
        if (!this.store || values.length === 0) return values;
        if (typeof this.store.appendMany === 'function') return this.store.appendMany(values);
        return values.map(value => this.store.append(value));
    }

    collectSnapshot(request = {}) {
        return this.snapshot(request);
    }

    observeEvent(kind, value, options = {}) {
        this._assertOpen();
        const observedAt = options.observedAt ?? this._now();
        const worldTick = options.worldTick ?? this._worldTick();
        const parentIds = unique([...(options.parentIds ?? []), this.lastSnapshotId]);
        return this._commit([this._observation(kind, value, { observedAt, worldTick, parentIds, confidence: options.confidence ?? 1 })])[0];
    }

    recordNavigation(navigation, options = {}) {
        return this.observeEvent('navigation', navigation, options);
    }

    recordDeath(details = {}, options = {}) {
        return this.observeEvent('world_event', { event: 'death', ...clone(details) }, options);
    }

    recordRespawn(details = {}, options = {}) {
        return this.observeEvent('world_event', { event: 'respawn', ...clone(details) }, options);
    }

    observe(request = {}) {
        return this.snapshot(request);
    }

    read(request = {}) {
        return this.snapshot(request);
    }

    close() {
        this.closed = true;
        return { closed: true };
    }
}

export function createMinecraftObservationAdapter(options) {
    return new MinecraftObservationAdapter(options);
}

export default MinecraftObservationAdapter;
