import { copy } from '../../core/base.js';
import { ActionExecutor, MINECRAFT_CAPABILITIES } from './action-executor.js';

export const CAPABILITY_DRIVER_METADATA = Object.freeze({
    navigate: Object.freeze({ group: 'navigation', method: 'navigate', description: 'Move to a target.' }),
    swim: Object.freeze({ group: 'navigation', method: 'swim', description: 'Execute bounded water movement toward the model-selected target or surface; reports oxygen, health and exit facts.' }),
    collect: Object.freeze({ group: 'resource', method: 'collect', description: 'Observe scope=collection for an explicit target and tool facts. Select block, tool/toolSlot and pickup.item/minCount; dig exactly one reachable block, no auto-search or movement. Local removal, self pickup and inventory gain are distinct; no Task verification.' }),
    craft: Object.freeze({ group: 'resource', method: 'craft', description: 'Query observe scope=crafting for item, then explicitly select recipeId. crafts (count alias) is repetitions, not output count. Optional craftingTablePosition is explicit. Rechecks materials/table per repetition, confirms local inventory delta, never auto-retries or verifies a Task.' }),
    dig: Object.freeze({ group: 'resource', method: 'dig', description: 'Break one explicit target with an explicitly selected tool. Observe collection scope with operation=dig. Reports local break only, never assumes pickup or Task verification.' }),
    smelt: Object.freeze({ group: 'resource', method: 'smelt', description: 'Smelt an item.' }),
    place: Object.freeze({ group: 'world', method: 'place', description: 'Place one selected block at explicit integer coordinates. Observe scope=placement first for inventory, occupancy, support and reach facts. Execution rechecks; no auto-move, replacement or task verification.' }),
    share: Object.freeze({ group: 'share', method: 'share', description: 'Share a resource or message.' }),
    fight: Object.freeze({ group: 'combat', method: 'fight', description: 'Fight a target.' }),
    sleep: Object.freeze({ group: 'world', method: 'sleep', description: 'Sleep or wait for a safe time.' }),
    observe: Object.freeze({ group: 'world', method: 'observe', description: 'Read world state.' }),
    wait: Object.freeze({ group: 'world', method: 'wait', description: 'Wait for a bounded duration.' }),
    stop: Object.freeze({ group: 'world', method: 'stop', description: 'Stop the current world operation.' }),
});

const GROUP_ALIASES = Object.freeze({
    navigation: ['navigation', 'movement', 'nav'],
    resource: ['resource', 'resources', 'inventory'],
    world: ['world', 'building', 'lifecycle'],
    share: ['share', 'sharing', 'coordination'],
    combat: ['combat', 'fight', 'pvp'],
});

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
    return value === undefined ? undefined : copy(value);
}

function aliasesFor(group) {
    return GROUP_ALIASES[group] ?? [group];
}

/**
 * Resolve injected world/navigation/resource/combat/share drivers into the
 * capability contract consumed by ActionExecutor. No legacy skill is imported.
 */
export class CapabilityDriverBridge {
    constructor({
        drivers = {},
        executor = null,
        executorOptions = {},
        capabilities = null,
    } = {}) {
        if (!isRecord(drivers)) throw new TypeError('drivers must be an object.');
        this.drivers = drivers;
        this.metadata = clone(CAPABILITY_DRIVER_METADATA);
        this.executor = executor ?? new ActionExecutor({ ...executorOptions, drivers: {} });
        if (!this.executor || typeof this.executor.register !== 'function' || typeof this.executor.execute !== 'function') {
            throw new TypeError('executor must expose register() and execute().');
        }
        const selected = capabilities ?? MINECRAFT_CAPABILITIES;
        for (const capability of selected) this.registerCapability(capability);
    }

    get capabilities() {
        return [...this.metadata ? Object.keys(this.metadata) : []].filter(name => this.executor.capabilities.includes(name));
    }

    get eventLog() {
        return this.executor.eventLog;
    }

    get activeAction() {
        return this.executor.activeAction;
    }

    getCapabilityMetadata(capability) {
        const value = this.metadata[capability];
        return value ? clone(value) : null;
    }

    available(capability) {
        const metadata = this.metadata[capability];
        if (!metadata) return false;
        return Boolean(this._findDriver(metadata.group, metadata.method));
    }

    _findDriver(group, method) {
        for (const alias of aliasesFor(group)) {
            const value = this.drivers[alias];
            if (typeof value === 'function') return { value, method };
            if (value && typeof value[method] === 'function') return { value, method };
            if (value && typeof value.execute === 'function') return { value, method: 'execute' };
        }
        if (typeof this.drivers[method] === 'function') return { value: this.drivers[method], method };
        if (this.drivers[method] && typeof this.drivers[method][method] === 'function') return { value: this.drivers[method], method };
        return null;
    }

    _findMethod(group, method) {
        const driver = this._findDriver(group, method);
        if (!driver) return null;
        if (typeof driver.value === 'function') return driver.value;
        return driver.value[driver.method];
    }

    _findCancel(group, method) {
        for (const alias of aliasesFor(group)) {
            const value = this.drivers[alias];
            if (value && typeof value.cancel === 'function') return value.cancel.bind(value);
            if (value && typeof value[`${method}Cancel`] === 'function') return value[`${method}Cancel`].bind(value);
        }
        const direct = this.drivers[`${method}.cancel`] ?? this.drivers[`${method}Cancel`];
        return typeof direct === 'function' ? direct : null;
    }

    _precondition(metadata, input, context) {
        const method = this._findMethod(metadata.group, metadata.method);
        if (!method) return { ok: false, error: { code: 'DRIVER_MISSING', message: `driver missing for ${metadata.group}.${metadata.method}` } };
        for (const alias of aliasesFor(metadata.group)) {
            const value = this.drivers[alias];
            if (value && typeof value.precondition === 'function') return value.precondition.call(value, clone(input), context);
        }
        return { ok: true };
    }

    _execute(metadata, input, context) {
        const method = this._findMethod(metadata.group, metadata.method);
        if (!method) throw Object.assign(new Error(`driver missing for ${metadata.group}.${metadata.method}`), { code: 'DRIVER_MISSING' });
        return method.call(this._findDriver(metadata.group, metadata.method)?.value, clone(input), context);
    }

    _cancel(metadata, input, context) {
        const cancel = this._findCancel(metadata.group, metadata.method);
        if (!cancel) return { cancelled: true, driverCancel: false };
        return cancel(clone(input), context);
    }

    registerCapability(capability, metadataOverride = {}) {
        const base = this.metadata[capability];
        if (!base && !metadataOverride.group) throw new TypeError(`unknown capability metadata: ${capability}`);
        const metadata = { ...(base ?? {}), ...metadataOverride, capability };
        this.metadata[capability] = metadata;
        this.executor.register(capability, {
            execute: (input, context) => this._execute(metadata, input, context),
            precondition: (input, context) => this._precondition(metadata, input, context),
            cancel: (input, context) => this._cancel(metadata, input, context),
        });
        return clone(metadata);
    }

    execute(action, context = {}) {
        return this.executor.execute(action, context);
    }

    cancel(options = {}) {
        return this.executor.cancel(options);
    }

    heartbeat(actionId = null) {
        return this.executor.heartbeat(actionId);
    }

    setEpoch(epoch) {
        return this.executor.setEpoch(epoch);
    }

    subscribe(listener) {
        return this.executor.subscribe(listener);
    }

    dispose() {
        return this.executor.dispose();
    }
}

export function createCapabilityDriverBridge(options) {
    return new CapabilityDriverBridge(options);
}

export default CapabilityDriverBridge;
