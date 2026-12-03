// Mineflayer capability boundary. The bot is an injected facade: this module
// imports no Mineflayer package, legacy skill, settings, or old Agent entrypoint.

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (isRecord(value)) {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
};
const firstFunction = (object, names) => names.map(name => ({ name, fn: object?.[name] })).find(item => typeof item.fn === 'function') ?? null;

function signalFor(input, context) {
    return context?.signal ?? input?.signal ?? null;
}

function abortError(reason = 'aborted') {
    const error = new Error(typeof reason === 'string' ? reason : 'capability operation aborted');
    error.name = 'AbortError';
    error.code = 'ABORTED';
    return error;
}

function operationWithAbort(start, { signal = null, cancel = null } = {}) {
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    let settled = false;
    let remove = () => {};
    const finish = (resolve, reject, fn, value) => {
        if (settled) return;
        settled = true;
        remove();
        fn(value);
    };
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            try { cancel?.(signal.reason); } catch { /* cancellation is best-effort */ }
            finish(resolve, reject, reject, abortError(signal.reason));
        };
        if (signal?.addEventListener) {
            signal.addEventListener('abort', onAbort, { once: true });
            remove = () => signal.removeEventListener?.('abort', onAbort);
        }
        Promise.resolve().then(start).then(
            value => finish(resolve, reject, resolve, value),
            error => finish(resolve, reject, reject, error),
        );
    });
}

function invoke(bot, names, input, context, { argument = input, cancelNames = [] } = {}) {
    const method = firstFunction(bot, names);
    if (!method) {
        const error = new Error(`bot facade does not implement ${names.join(' or ')}`);
        error.code = 'CAPABILITY_UNAVAILABLE';
        return Promise.reject(error);
    }
    const cancelMethod = firstFunction(bot, cancelNames);
    const signal = signalFor(input, context);
    return operationWithAbort(
        () => method.fn.call(bot, argument, context),
        { signal, cancel: reason => cancelMethod?.fn.call(bot, reason, context) },
    ).then(value => {
        if (value && (value.ok === false || ['failed', 'timed_out', 'cancelled', 'rejected'].includes(value.status))) {
            const error = new Error(value.error?.message ?? `capability ${value.status}`);
            Object.assign(error, clone(value.error ?? {}));
            error.code = value.error?.code ?? `CAPABILITY_${String(value.status).toUpperCase()}`;
            error.message = value.error?.message ?? `capability ${value.status}`;
            error.capabilityStatus = value.status;
            throw error;
        }
        return value;
    });
}

function targetOf(input = {}) {
    return input.target ?? input.destination ?? input.position ?? input.coordinates ?? input;
}

function positionOf(value) {
    const position = value?.position ?? value?.pos ?? value;
    if (!position || typeof position !== 'object') return null;
    const x = Number(position.x);
    const y = Number(position.y);
    const z = Number(position.z);
    return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : null;
}

function inventoryOf(bot) {
    const inventory = typeof bot.getInventory === 'function' ? bot.getInventory() : bot.inventory;
    if (!inventory) return [];
    const items = typeof inventory.items === 'function' ? inventory.items() : inventory.items ?? inventory.slots ?? [];
    return (Array.isArray(items) ? items : Object.values(items ?? [])).map(clone);
}

function observeValue(bot, input = {}) {
    const entity = bot.entity ?? bot.player ?? {};
    const position = positionOf(typeof bot.getPosition === 'function' ? bot.getPosition() : entity.position ?? entity);
    const entities = typeof bot.getEntities === 'function' ? bot.getEntities(input) : bot.entities ?? [];
    return {
        position,
        dimension: bot.game?.dimension ?? bot.dimension ?? null,
        health: Number.isFinite(Number(bot.health ?? entity.health)) ? Number(bot.health ?? entity.health) : null,
        food: Number.isFinite(Number(bot.food ?? entity.food)) ? Number(bot.food ?? entity.food) : null,
        inventory: inventoryOf(bot),
        entities: Array.isArray(entities) ? entities.slice(0, input.maxItems ?? 64).map(clone) : Object.values(entities ?? {}).slice(0, input.maxItems ?? 64).map(clone),
        worldTick: bot.worldTick ?? bot.time?.age ?? bot.time?.worldAge ?? null,
        navigation: clone(bot.navigation ?? bot.pathfinder?.navigation ?? null),
    };
}

export const REAL_CAPABILITIES = Object.freeze(['navigate', 'swim', 'collect', 'craft', 'smelt', 'place', 'fight', 'wait', 'observe', 'stop', 'dig']);

export class RealCapabilityDrivers {
    constructor({ bot, now = () => Date.now(), waitDefaultMs = 0 } = {}) {
        if (!bot || typeof bot !== 'object') throw new TypeError('bot facade is required.');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.bot = bot;
        this.now = now;
        this.waitDefaultMs = Number.isFinite(Number(waitDefaultMs)) && Number(waitDefaultMs) >= 0 ? Number(waitDefaultMs) : 0;
    }

    navigate(input = {}, context = {}) {
        return invoke(this.bot, ['navigate', 'goto', 'goTo', 'moveTo'], input, context, {
            argument: this.bot?.mctCapabilityFacade === true ? input : targetOf(input),
            cancelNames: ['stop', 'cancelNavigation', 'cancelMove'],
        });
    }

    swim(input = {}, context = {}) {
        return invoke(this.bot, ['swim'], input, context, {
            argument: input,
            cancelNames: ['stop', 'cancel'],
        });
    }

    collect(input = {}, context = {}) {
        return invoke(this.bot, ['collect', 'collectBlock', 'collectBlocks', 'pickup'], input, context, {
            cancelNames: ['stop', 'cancelCollect', 'cancelTask'],
        });
    }

    dig(input = {}, context = {}) {
        return invoke(this.bot, ['dig', 'digBlock'], input, context, { cancelNames: ['stop', 'stopDigging'] });
    }

    craft(input = {}, context = {}) {
        return invoke(this.bot, ['craft', 'craftRecipe', 'craftItem'], input, context, {
            cancelNames: ['stop', 'cancelCraft', 'cancelTask'],
        });
    }

    smelt(input = {}, context = {}) {
        return invoke(this.bot, ['smelt', 'smeltItem', 'smeltRecipe'], input, context, {
            cancelNames: ['stop', 'cancelSmelt', 'cancelTask'],
        });
    }

    place(input = {}, context = {}) {
        return invoke(this.bot, ['place', 'placeBlock', 'placeBlockAt'], input, context, {
            cancelNames: ['stop', 'cancelPlace', 'cancelTask'],
        });
    }

    fight(input = {}, context = {}) {
        return invoke(this.bot, ['fight', 'attack', 'pvpAttack'], input, context, {
            argument: input.target ?? input.entity ?? input,
            cancelNames: ['stop', 'cancelFight', 'pvpStop'],
        });
    }

    sleep(input = {}, context = {}) {
        return invoke(this.bot, ['sleep', 'sleepInBed'], input, context, {
            cancelNames: ['stop', 'wake', 'cancelSleep'],
        });
    }

    wait(input = {}, context = {}) {
        const method = firstFunction(this.bot, ['wait', 'sleep']);
        if (method) return invoke(this.bot, ['wait', 'sleep'], input, context, { argument: input.durationMs ?? input.ms ?? this.waitDefaultMs, cancelNames: ['stop', 'cancelWait'] });
        const duration = Number(input.durationMs ?? input.ms ?? this.waitDefaultMs);
        if (!Number.isFinite(duration) || duration < 0) return Promise.reject(new TypeError('wait duration must be a non-negative number'));
        const signal = signalFor(input, context);
        return operationWithAbort(() => new Promise(resolve => setTimeout(() => resolve({ waitedMs: duration }), duration)), { signal });
    }

    observe(input = {}, context = {}) {
        const method = firstFunction(this.bot, ['observe', 'snapshot', 'readState']);
        if (method) return invoke(this.bot, ['observe', 'snapshot', 'readState'], input, context, { cancelNames: ['stop'] });
        if (signalFor(input, context)?.aborted) return Promise.reject(abortError(signalFor(input, context).reason));
        return Promise.resolve({ observedAt: this.now(), ...observeValue(this.bot, input) });
    }

    stop(input = {}, context = {}) {
        const method = firstFunction(this.bot, ['stop', 'cancel', 'stopAll']);
        if (!method) return Promise.resolve({ stopped: false, reason: input.reason ?? 'stop_requested' });
        return operationWithAbort(() => method.fn.call(this.bot, input.reason ?? 'stop_requested', context), { signal: null });
    }

    asDriverMap() {
        return {
            navigate: this.navigate.bind(this),
            swim: this.swim.bind(this),
            collect: this.collect.bind(this),
            dig: this.dig.bind(this),
            craft: this.craft.bind(this),
            smelt: this.smelt.bind(this),
            place: this.place.bind(this),
            fight: this.fight.bind(this),
            sleep: this.sleep.bind(this),
            wait: this.wait.bind(this),
            observe: this.observe.bind(this),
            stop: this.stop.bind(this),
        };
    }

    get drivers() {
        return this.asDriverMap();
    }
}

export function createRealCapabilityDrivers(options) {
    return new RealCapabilityDrivers(options).asDriverMap();
}

// Host-facing name; the implementation remains runtime-neutral and accepts an
// injected Mineflayer-compatible facade rather than importing the SDK.
export const createMineflayerCapabilityDrivers = createRealCapabilityDrivers;

export function createRealCapabilityDriverBridge(options) {
    const instance = new RealCapabilityDrivers(options);
    return { instance, drivers: instance.asDriverMap() };
}

export default RealCapabilityDrivers;
