// Production launcher for the unified MCT runtime.
// This is the first host-facing composition boundary: Mineflayer is created
// here, then projected through WorldAdapter + CapabilityDriverBridge into the
// runtime. No legacy Agent, AgentProcess, MindServer, settings singleton, or
// command execution path is imported.

import { ProductionBootstrap } from './production-bootstrap.js';
import { createMineflayerWorldAdapter } from '../adapters/minecraft/mineflayer-world-adapter.js';
import { CapabilityDriverBridge } from '../adapters/minecraft/capability-drivers.js';
import { createMineflayerCapabilityDrivers } from '../adapters/minecraft/real-capability-drivers.js';
import { createMineflayerCapabilityFacade } from '../adapters/minecraft/mineflayer-capability-facade.js';
import { createConfiguredModelProvider } from '../adapters/model/configured-provider.js';
import { createOpenAICompatibleProvider } from '../adapters/model/openai-compatible-provider.js';
import { configToLauncherOptions } from './production-config.js';
import { createMctMovementPolicy } from '../adapters/minecraft/movement-policy.js';
import { CoordinationAuthorityService } from '../coordination/authority-service.js';
import { createId } from '../core/ids.js';

const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
    return value;
};

function subscriptionCancel(value) {
    if (typeof value === 'function') return value;
    if (value && typeof value.unsubscribe === 'function') return () => value.unsubscribe();
    if (value && typeof value.dispose === 'function') return () => value.dispose();
    return null;
}

function once(emitter, event, listener) {
    if (typeof emitter?.once === 'function') {
        emitter.once(event, listener);
        return () => emitter.removeListener?.(event, listener);
    }
    if (typeof emitter?.on === 'function') {
        emitter.on(event, listener);
        return () => emitter.off?.(event, listener) ?? emitter.removeListener?.(event, listener);
    }
    return () => {};
}

function on(emitter, event, listener) {
    if (typeof emitter?.on !== 'function') return () => {};
    emitter.on(event, listener);
    return () => emitter.off?.(event, listener) ?? emitter.removeListener?.(event, listener);
}

async function defaultBotFactory(options) {
    const { createBot } = await import('mineflayer');
    const bot = createBot(options);
    const plugins = options.plugins;
    if (plugins !== false && typeof bot.loadPlugin === 'function') {
        const [{ pathfinder, default: pathfinderDefault }, { Movements }, { plugin: pvp }, { plugin: collectblock }, { plugin: autoEat }, armor] = await Promise.all([
            import('mineflayer-pathfinder'),
            import('mineflayer-pathfinder'),
            import('mineflayer-pvp'),
            import('mineflayer-collectblock'),
            import('mineflayer-auto-eat'),
            import('mineflayer-armor-manager'),
        ]);
        bot.loadPlugin(pathfinder);
        // Both plugins execute in registration order, whether Mineflayer has
        // allowed injection already or is still queueing before registry setup.
        bot.loadPlugin(createMctMovementPolicy(Movements));
        if (pathfinderDefault?.goals?.GoalNear) bot.mctGoalNear = pathfinderDefault.goals.GoalNear;
        bot.loadPlugin(pvp);
        bot.loadPlugin(collectblock);
        bot.loadPlugin(autoEat);
        bot.loadPlugin(armor.default ?? armor.plugin ?? armor);
    }
    return bot;
}

/**
 * Host adapter that owns only construction and lifecycle. Runtime decisions,
 * actions, observations and evidence remain owned by ProductionBootstrap.
 */
export class MctProductionLauncher {
    constructor({
        agentId = 'agent:1',
        runId = null,
        coordinationAuthority = null,
        bot = null,
        botFactory = null,
        botOptions = {},
        modelProvider = null,
        modelProviderUrl = null,
        modelApiKeyEnv = 'OPENAI_API_KEY',
        modelName = null,
        model = null,
        modelProfile = null,
        modelLoader = null,
        systemInstruction = null,
        worldAdapterFactory = createMineflayerWorldAdapter,
        capabilityFacadeFactory = createMineflayerCapabilityFacade,
        driverFactory = createMineflayerCapabilityDrivers,
        bridgeFactory = options => new CapabilityDriverBridge(options),
        bootstrapFactory = options => new ProductionBootstrap(options),
        worldAdapterOptions = {},
        capabilityFacadeOptions = {},
        driverOptions = {},
        executorOptions = {},
        bootstrapOptions = {},
        spawnTimeoutMs = 60_000,
        now = () => Date.now(),
    } = {}) {
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        if (typeof botFactory !== 'function' && bot === null) botFactory = defaultBotFactory;
        if (typeof botFactory !== 'function' && bot === null) throw new TypeError('bot or botFactory is required.');
        this.agentId = String(agentId);
        const suppliedAuthority = coordinationAuthority ?? bootstrapOptions.coordinationAuthority ?? null;
        if (coordinationAuthority && bootstrapOptions.coordinationAuthority && coordinationAuthority !== bootstrapOptions.coordinationAuthority) throw new TypeError('Launcher and bootstrap require one authority.');
        this.runId = runId === null ? suppliedAuthority?.runId ?? createId('run') : String(runId);
        this.authority = suppliedAuthority ?? new CoordinationAuthorityService({ runId: this.runId, members: [this.agentId], now });
        if (this.authority.runId !== this.runId) throw new TypeError('Launcher authority belongs to another run.');
        this.bot = bot;
        this.botFactory = botFactory;
        this.botOptions = { ...botOptions };
        this.modelProvider = modelProvider;
        this.modelProviderUrl = modelProviderUrl;
        this.modelApiKeyEnv = modelApiKeyEnv;
        this.modelName = modelName;
        this.model = model;
        this.modelProfile = modelProfile;
        this.modelLoader = modelLoader;
        this.systemInstruction = systemInstruction;
        this.worldAdapterFactory = worldAdapterFactory;
        this.capabilityFacadeFactory = capabilityFacadeFactory;
        this.driverFactory = driverFactory;
        this.bridgeFactory = bridgeFactory;
        this.bootstrapFactory = bootstrapFactory;
        this.worldAdapterOptions = { ...worldAdapterOptions };
        this.capabilityFacadeOptions = { ...capabilityFacadeOptions };
        this.driverOptions = { ...driverOptions };
        this.executorOptions = { ...executorOptions };
        this.bootstrapOptions = { ...bootstrapOptions };
        this.spawnTimeoutMs = Number(spawnTimeoutMs);
        this.now = now;
        if (!Number.isFinite(this.spawnTimeoutMs) || this.spawnTimeoutMs < 0) throw new TypeError('spawnTimeoutMs must be non-negative.');
        this.state = 'created';
        this.worldAdapter = null;
        this.capabilityFacade = null;
        this.driverBridge = null;
        this.bootstrap = null;
        this._subscriptions = [];
        this._ready = null;
    }

    async _createBot() {
        if (this.bot) return this.bot;
        const options = { ...clone(this.botOptions), username: this.botOptions.username ?? this.agentId };
        this.bot = await this.botFactory(options);
        if (!this.bot || typeof this.bot !== 'object') throw new TypeError('botFactory must return a bot object.');
        return this.bot;
    }

    async _compose() {
        const bot = await this._createBot();
        const adapter = this.worldAdapterFactory({ bot, runId: this.runId ?? undefined, agentId: this.agentId, now: this.now, ...this.worldAdapterOptions });
        this.worldAdapter = adapter;
        this.capabilityFacade = typeof this.capabilityFacadeFactory === 'function'
            ? await this.capabilityFacadeFactory({ bot, GoalNear: bot.mctGoalNear, worldAdapter: adapter, agentId: this.agentId, runId: this.runId, now: this.now, ...this.capabilityFacadeOptions })
            : bot;
        const driverBot = this.capabilityFacade ?? bot;
        const driversOrBridge = await this.driverFactory({ bot: driverBot, rawBot: bot, facade: this.capabilityFacade, worldAdapter: adapter, agentId: this.agentId, runId: this.runId, now: this.now, ...this.driverOptions });
        this.driverBridge = driversOrBridge && typeof driversOrBridge.execute === 'function'
            ? driversOrBridge
            : this.bridgeFactory({
                drivers: driversOrBridge ?? {},
                executorOptions: { now: this.now, ...this.executorOptions },
            });
        let provider = this.modelProvider;
        if (!provider && this.modelProviderUrl) {
            const apiKey = this.modelApiKeyEnv ? process.env[this.modelApiKeyEnv] : null;
            provider = createOpenAICompatibleProvider({ baseUrl: this.modelProviderUrl, apiKey, model: this.modelName });
        }
        if (!provider) {
            provider = createConfiguredModelProvider({
                provider: this.model,
                profile: this.modelProfile,
                modelLoader: this.modelLoader,
                systemInstruction: this.systemInstruction ?? undefined,
            });
        }
        this.bootstrap = this.bootstrapFactory({
            ...this.bootstrapOptions,
            agentId: this.agentId,
            runId: this.runId,
            coordinationAuthority: this.authority,
            // Bounded idle buoyancy is explicit support, not a draining SDK
            // promise. The next body action takes it over in the facade.
            isBodyDrained: () => typeof this.capabilityFacade?.isDrained === 'function' ? this.capabilityFacade.isDrained({ includeSupport: false }) : !this.driverBridge?.activeAction,
            now: this.now,
            worldAdapter: adapter,
            actionExecutor: this.driverBridge,
            modelProvider: provider,
            autoObserveWorld: this.bootstrapOptions.autoObserveWorld ?? true,
        });
        return { bot, worldAdapter: adapter, capabilityFacade: this.capabilityFacade, driverBridge: this.driverBridge, bootstrap: this.bootstrap };
    }

    _waitForSpawn(bot) {
        if (typeof bot?.on !== 'function') return Promise.resolve();
        if (bot.entity || bot.player) return Promise.resolve();
        return new Promise((resolve, reject) => {
            let timer = null;
            const cleanup = () => {
                if (timer) clearTimeout(timer);
                for (const cancel of cleanups) cancel();
            };
            const cleanups = [
                once(bot, 'spawn', () => { cleanup(); resolve(); }),
                once(bot, 'error', error => { cleanup(); reject(error); }),
                once(bot, 'kicked', reason => { cleanup(); reject(new Error(`bot kicked: ${String(reason)}`)); }),
                once(bot, 'end', reason => { cleanup(); reject(new Error(`bot ended before spawn: ${String(reason)}`)); }),
            ];
            if (this.spawnTimeoutMs > 0) timer = setTimeout(() => { cleanup(); reject(new Error(`bot spawn timed out after ${this.spawnTimeoutMs} ms`)); }, this.spawnTimeoutMs);
        });
    }

    async start() {
        if (this.state === 'running') return this.snapshot();
        if (this.state === 'stopped' || this.state === 'failed') throw new Error(`launcher is terminal: ${this.state}`);
        this.state = 'starting';
        try {
            const bot = await this._createBot();
            if (this._ready) return this._ready;
            this._ready = (async () => {
                await this._waitForSpawn(bot);
                await this._compose();
                this.bootstrap.start();
                this.state = 'running';
                return this.snapshot();
            })();
            return await this._ready;
        } catch (error) {
            this.state = 'failed';
            await this.stop({ reason: 'startup_failed' }).catch(() => {});
            throw error;
        }
    }

    snapshot() {
        return {
            state: this.state,
            agentId: this.agentId,
            runId: this.runId ?? this.bootstrap?.runId ?? null,
            runtime: this.bootstrap?.snapshot?.() ?? null,
            botReady: Boolean(this.bot?.entity || this.bot?.player),
            capabilityFacade: this.capabilityFacade ? { available: true } : { available: false },
        };
    }

    async stop({ reason = 'launcher_stopped' } = {}) {
        if (this.state === 'stopped') return this.snapshot();
        await this.bootstrap?.stop?.();
        if (this.bootstrap?.dispose) {
            this.bootstrap.dispose();
        } else {
            this.driverBridge?.cancel?.({ reason });
            for (const cancel of this._subscriptions.splice(0)) cancel();
            this.worldAdapter?.close?.();
            this.driverBridge?.dispose?.();
            this.capabilityFacade?.close?.();
            this.capabilityFacade?.dispose?.();
        }
        this.capabilityFacade?.close?.();
        this.capabilityFacade?.dispose?.();
        for (const cancel of this._subscriptions.splice(0)) cancel();
        if (this.bot) {
            try {
                if (typeof this.bot.quit === 'function') this.bot.quit(reason);
                else if (typeof this.bot.end === 'function') this.bot.end(reason);
            } catch { /* lifecycle close is best effort */ }
        }
        this.state = 'stopped';
        return this.snapshot();
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        if (!this.bootstrap) throw new Error('launcher must be started before subscribe.');
        const cancel = this.bootstrap.subscribe(listener);
        this._subscriptions.push(subscriptionCancel(cancel) ?? (() => {}));
        return cancel;
    }
}

export function createMctProductionLauncher(options) {
    return new MctProductionLauncher(options);
}

export function createMctProductionLauncherFromConfig(config, overrides = {}) {
    return new MctProductionLauncher({ ...configToLauncherOptions(config), ...overrides });
}

export { defaultBotFactory };
export default MctProductionLauncher;
