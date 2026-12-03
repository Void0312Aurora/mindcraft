// Production composition boundary for the new MCT runtime.
// This module starts only the injected/new runtime graph. It does not import
// main.js, src/agent, src/mindcraft, a model SDK, Mineflayer, or a transport.
import { copy, isRecord } from '../core/base.js';
import { createEvent, createId } from '../core/index.js';
import { createDecision } from '../core/contracts.js';
import { MctAgentRuntime } from './mct-agent-runtime.js';
import { ObservationStore, BeliefReducer } from '../observation/index.js';
import { ModelGateway } from '../adapters/model/index.js';
import { LocalCoordinationPort } from '../coordination/port.js';
import { CapabilityDriverBridge } from '../adapters/minecraft/capability-drivers.js';
import { WorldEvidenceAdapter } from '../adapters/minecraft/world-evidence-adapter.js';
import { ActionExecutorPort } from './action-executor-port.js';
import { projectObservation, projectObservabilityEvent, projectObservabilityState } from '../transport/observability-projection.js';

function clone(value) {
    return value === undefined ? undefined : copy(value);
}

function runtimeStateSummary(state) {
    const root = state && typeof state === 'object' ? state : {};
    const action = root.activeAction ?? null;
    return {
        status: root.status ?? null,
        generation: root.generation ?? null,
        revision: root.revision ?? null,
        pauseRequested: Boolean(root.pauseRequested),
        pendingIntentIds: Array.isArray(root.pendingIntentIds) ? root.pendingIntentIds.slice(-16) : [],
        activeAction: action && typeof action === 'object' ? {
            id: action.id ?? action.actionId ?? null,
            actionId: action.actionId ?? action.id ?? null,
            intentId: action.intentId ?? null,
            taskId: action.taskId ?? null,
            capability: action.capability ?? null,
            kind: action.kind ?? null,
        } : null,
    };
}

function text(value, field, fallback = null) {
    const result = typeof value === 'string' ? value.trim() : '';
    if (!result && fallback === null) throw new TypeError(`${field} must be a non-empty string.`);
    return result || fallback;
}

function isPromise(value) {
    return value && typeof value.then === 'function';
}

function callAdapter(adapter, methods, input) {
    if (!adapter) return null;
    for (const method of methods) {
        if (typeof adapter[method] === 'function') return adapter[method](input);
    }
    return null;
}

function actionFromDecision(decision, { agentId, runId, generation = 0, revision = 0 } = {}) {
    const choice = decision.choice;
    const choiceObject = isRecord(choice) ? clone(choice) : { value: choice };
    const capability = String(choiceObject.capability ?? choiceObject.action ?? choiceObject.kind ?? 'wait').trim() || 'wait';
    const input = clone(choiceObject.input ?? choiceObject.params ?? choiceObject.arguments ?? {});
    return {
        ...choiceObject,
        id: choiceObject.id ?? createId('action'),
        actionId: choiceObject.actionId ?? choiceObject.id ?? createId('action'),
        intentId: decision.intentId,
        capability,
        kind: choiceObject.kind ?? capability,
        input,
        agentId,
        runId,
        generation,
        revision,
    };
}

/**
 * One production-facing shell for the new MCT composition. All external
 * capabilities remain injected, making this class usable in offline smoke
 * tests and in a host process without coupling the new runtime to that host.
 */
export class ProductionBootstrap {
    constructor({
        agentId = 'agent:1',
        runId = null,
        members = null,
        now = () => Date.now(),
        modelGateway = null,
        modelProvider = null,
        repairProvider = null,
        worldAdapter = null,
        worldEvidenceAdapter = null,
        drivers = {},
        capabilityBridge = null,
        actionExecutor = null,
        actionExecutorOptions = {},
        requiredCapabilities = [],
        coordinationAuthority = null,
        coordinationPort = null,
        worldEvidencePort = null,
        isBodyDrained = null,
        observationStore = null,
        beliefReducer = null,
        autoObserveWorld = true,
        observationEvents = ['death', 'respawn', 'spawn', 'health', 'breath', 'move'],
        observationIntervalMs = 250,
        providerName = null,
    } = {}) {
        this.agentId = text(agentId, 'agentId');
        this.runId = runId === null ? coordinationAuthority?.runId ?? coordinationPort?.authority?.runId ?? createId('run') : text(runId, 'runId');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.now = now;
        this.worldAdapter = worldAdapter;
        this.worldEvidenceAdapter = worldEvidenceAdapter ?? (worldAdapter ? new WorldEvidenceAdapter({
            worldAdapter,
            runId: this.runId,
            agentId: this.agentId,
            clock: now,
        }) : null);
        this.requiredCapabilities = [...new Set((Array.isArray(requiredCapabilities) ? requiredCapabilities : []).map(String))];
        this.capabilityBridge = capabilityBridge ?? (!actionExecutor
            ? new CapabilityDriverBridge({
                ...actionExecutorOptions,
                drivers: drivers ?? actionExecutorOptions.drivers ?? {},
                executorOptions: { ...actionExecutorOptions, ...(actionExecutorOptions.executorOptions ?? {}), now },
            })
            : null);
        this.actionExecutor = actionExecutor ?? this.capabilityBridge;
        if (!this.actionExecutor || typeof this.actionExecutor.execute !== 'function') throw new TypeError('actionExecutor or capabilityBridge is required.');
        this.executionPort = new ActionExecutorPort({ executor: this.actionExecutor });
        this.modelGateway = modelGateway ?? (modelProvider ? new ModelGateway({ provider: modelProvider, repairProvider, now, providerName }) : null);
        if (!this.modelGateway || typeof this.modelGateway.requestDecision !== 'function') throw new TypeError('modelGateway or modelProvider is required.');
        this.authority = coordinationAuthority ?? coordinationPort?.authority ?? null;
        if (coordinationAuthority && coordinationPort && coordinationPort.authority !== coordinationAuthority) throw new TypeError('Authority and local coordination port must reference the same service.');
        this.coordination = coordinationPort ?? (this.authority ? new LocalCoordinationPort({ authority: this.authority, identity: { actorId: this.agentId, roles: ['agent'] } }) : null);
        if (!this.coordination || this.authority && this.authority.runId !== this.runId) throw new TypeError('ProductionBootstrap requires a coordination port for the same run.');
        this.observationStore = observationStore ?? new ObservationStore();
        this.beliefReducer = beliefReducer ?? new BeliefReducer({ now });
        this.evidenceStore = this.authority?.evidenceStore ?? null;
        this.verificationPolicy = this.authority?.verificationPolicy ?? null;
        this.worldEvidencePort = worldEvidencePort ?? (this.authority && this.worldEvidenceAdapter ? this.authority.registerWorldReader({ agentId: this.agentId, reader: request => this.worldEvidenceAdapter.read(request), source: 'world_adapter' }) : null);
        this._unregisterEndpoint = this.authority?.registerAgentEndpoint({ agentId: this.agentId, isDrained: isBodyDrained ?? (() => !this.actionExecutor.activeAction), revoke: input => this.runtime?.cancelIntent(input.intentId, input.reason) });
        this.events = [];
        this.listeners = new Set();
        this.worldUnsubscribe = null;
        this.started = false;
        this.disposed = false;
        this.lifecycle = 'created';
        this.autoObserveWorld = autoObserveWorld !== false;
        this.observationEvents = Array.isArray(observationEvents) && observationEvents.length ? [...new Set(observationEvents.map(String))] : ['death', 'respawn', 'spawn', 'health', 'breath', 'move'];
        this.observationIntervalMs = Number.isFinite(Number(observationIntervalMs)) ? Math.max(0, Number(observationIntervalMs)) : 250;
        this.lastObservationAt = 0;
        this.latestObservation = null;
        this.latestHealth = null;
        this.latestDeath = null;
        this.latestRespawn = null;
        this._lifeObservationIds = new Set();
        this.life = { lifeEpoch: 0, phase: 'unknown', deathCount: 0, respawnCount: 0, eventSequence: 0,
            lastDeath: null, lastRespawn: null, recentEvents: [], eventsTruncatedBefore: 0 };
        this._actionUnsubscribe = typeof this.actionExecutor.subscribe === 'function'
            ? this.actionExecutor.subscribe(event => this._publish(event.type, event, []))
            : null;
        this.runtime = new MctAgentRuntime({
            agentId: this.agentId,
            runId: this.runId,
            now,
            authority: this.authority,
            coordinationPort: this.coordination,
            worldEvidencePort: this.worldEvidencePort,
            observationStore: this.observationStore,
            beliefReducer: this.beliefReducer,
            actionPort: {
                execute: (action, context) => this._executeRuntimeAction(action, context),
                cancel: input => this.executionPort.cancel(input),
            },
        });
        this._runtimeUnsubscribe = typeof this.runtime.subscribe === 'function'
            ? this.runtime.subscribe((event, state) => this._publish(event.type, { event, state: runtimeStateSummary(state) }, event.parentIds ?? []))
            : null;
    }

    _publish(type, payload = {}, parentIds = []) {
        const event = createEvent(type, payload, {
            id: `${this.runId}:bootstrap:${this.events.length + 1}`,
            at: this.now(),
            source: 'mct.production-bootstrap',
            parentIds: Array.isArray(parentIds) ? parentIds.filter(Boolean) : [],
        });
        this.events.push(event);
        // Direct runtime observations also flow here (the autonomous loop need
        // not call Bootstrap.observe). Retain factual fields across move-only
        // samples without changing the raw event or observation stores.
        let nested = event;
        for (let depth = 0; depth < 8 && nested; depth++) {
            if (nested.payload?.observation) this._trackSubscriberObservation(nested.payload.observation);
            nested = nested.payload?.event;
        }
        const stateFactory = () => projectObservabilityState({
            ...runtimeStateSummary(this.runtime?.state),
            observationCount: this.observationStore?.size ?? 0,
            latestObservation: this.latestObservation ? projectObservation(this.latestObservation) : null,
            latestPosition: this.latestPosition ?? null,
            latestHealth: this.latestHealth,
            latestFood: this.latestFood ?? null,
            latestDimension: this.latestDimension ?? null,
            latestDeath: this.latestDeath ? projectObservation(this.latestDeath) : null,
            latestRespawn: this.latestRespawn ? projectObservation(this.latestRespawn) : null,
            life: this.lifeSnapshot(),
        });
        for (const listener of this.listeners) listener(projectObservabilityEvent(event, stateFactory), stateFactory());
        return clone(event);
    }

    subscribe(listener) {
        if (typeof listener !== 'function') throw new TypeError('listener must be a function.');
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    _attachWorld() {
        if (!this.autoObserveWorld || this.worldUnsubscribe || !this.worldAdapter) return;
        const subscribe = this.worldAdapter.subscribe ?? this.worldAdapter.on ?? this.worldAdapter.listen;
        if (typeof subscribe !== 'function') return;
        let lastNavigationAt = 0;
        const subscription = subscribe.call(this.worldAdapter, observation => {
            const eventName = observation?.payload?.event ?? observation?.data?.event ?? observation?.value?.event ?? observation?.kind ?? null;
            if (eventName === 'move' || eventName === 'navigation') {
                const at = this.now();
                if (at - lastNavigationAt < this.observationIntervalMs) return null;
                lastNavigationAt = at;
            }
            const result = this._ingestObservations(observation);
            return result;
        }, { events: this.observationEvents });
        if (typeof subscription === 'function') this.worldUnsubscribe = subscription;
        else if (typeof subscription?.unsubscribe === 'function') this.worldUnsubscribe = () => subscription.unsubscribe();
        else if (typeof subscription?.dispose === 'function') this.worldUnsubscribe = () => subscription.dispose();
    }

    preflight({ capabilities = this.requiredCapabilities } = {}) {
        const names = [...new Set((Array.isArray(capabilities) ? capabilities : [capabilities]).filter(Boolean).map(String))];
        const rows = names.map(capability => {
            const available = typeof this.capabilityBridge?.available === 'function'
                ? this.capabilityBridge.available(capability)
                : Boolean(this.actionExecutor?.drivers?.[capability]);
            return { capability, available, metadata: this.capabilityBridge?.getCapabilityMetadata?.(capability) ?? null };
        });
        return { ok: rows.every(row => row.available), capabilities: rows };
    }

    start({ preflight = false, capabilities = this.requiredCapabilities } = {}) {
        if (this.disposed) throw new Error('ProductionBootstrap is disposed.');
        if (this.started) return this.runtime.state;
        if (preflight) {
            const check = this.preflight({ capabilities });
            if (!check.ok) throw new Error(`ProductionBootstrap preflight failed: ${check.capabilities.filter(row => !row.available).map(row => row.capability).join(', ')}`);
        }
        this._attachWorld();
        this._releaseLeaseClock = this.authority?.retainLeaseClock();
        this.started = true;
        this.lifecycle = 'running';
        const state = this.runtime.start();
        this._publish('bootstrap.started', { runId: this.runId, agentId: this.agentId });
        return state;
    }

    lifeSnapshot() { return clone(this.life); }

    _trackLife(observation, value) {
        const id = observation.id ?? null;
        if (id && (this._lifeObservationIds.has(id) || this.life.recentEvents.some(event => event.observationId === id))) return;
        if (id) {
            this._lifeObservationIds.add(id);
            if (this._lifeObservationIds.size > 4096) this._lifeObservationIds.delete(this._lifeObservationIds.values().next().value);
        }
        const eventName = value.event ?? observation.kind ?? observation.type;
        const observedAt = observation.observedAt ?? observation.at ?? null;
        const at = typeof observedAt === 'number' ? observedAt : Date.parse(observedAt ?? '');
        const last = this.life.recentEvents.at(-1);
        const lastAt = typeof last?.observedAt === 'number' ? last.observedAt : Date.parse(last?.observedAt ?? '');
        // An old asynchronous self read cannot undo an already observed death.
        if (Number.isFinite(at) && Number.isFinite(lastAt) && at < lastAt) return;
        let kind = null;
        if (eventName === 'death' || !['respawn', 'spawn'].includes(eventName) && value.health === 0 && this.life.phase !== 'respawning') {
            if (this.life.phase === 'dead') return;
            kind = 'death'; this.life.phase = 'dead'; this.life.deathCount++;
        } else if (eventName === 'respawn' || eventName === 'spawn' && this.life.phase === 'dead'
            || typeof value.health === 'number' && value.health > 0 && this.life.phase === 'dead') {
            if (this.life.phase === 'respawning') return;
            kind = 'respawn'; this.life.phase = eventName === 'respawn' ? 'respawning' : 'alive'; this.life.respawnCount++;
        } else {
            if (eventName === 'spawn' || typeof value.health === 'number' && value.health > 0) this.life.phase = 'alive';
            return;
        }
        this.life.lifeEpoch++;
        const entry = { sequence: ++this.life.eventSequence, kind, lifeEpoch: this.life.lifeEpoch,
            observationId: id, observedAt, position: clone(value.position ?? this.latestPosition ?? null),
            dimension: value.dimension ?? this.latestDimension ?? null, health: value.health ?? null };
        this.life.recentEvents.push(entry);
        if (this.life.recentEvents.length > 32) this.life.eventsTruncatedBefore = this.life.recentEvents.shift().sequence;
        if (kind === 'death') { this.life.lastDeath = clone(entry); this.latestDeath = clone(observation); }
        else { this.life.lastRespawn = clone(entry); this.latestRespawn = clone(observation); }
        // Lifecycle invalidation cancels the old body, it never retries or picks
        // a replacement action. Runtime/Authority still own SDK drain fencing.
        const intents = new Set([...(this.runtime?.bindings?.keys() ?? []), this.runtime?.state?.activeAction?.intentId].filter(Boolean));
        for (const intentId of intents) this.runtime.cancelIntent(intentId, `life_changed:${kind}`);
        this._publish('bootstrap.life_changed', { life: this.lifeSnapshot(), event: clone(entry) });
    }

    _trackSubscriberObservation(observation) {
        this.latestObservation = observation;
        this.observationCount = this.observationStore?.size ?? ((this.observationCount ?? 0) + 1);
        const value = observation.value ?? observation.payload ?? observation.data ?? {};
        if (observation.agentId != null && observation.agentId !== this.agentId || observation.runId != null && observation.runId !== this.runId) return;
        this._trackLife(observation, value);
        const eventName = value.event ?? observation?.type ?? observation?.kind;
        if (Number.isFinite(value.health)) this.latestHealth = value.health;
        if (Number.isFinite(value.food ?? value.hunger)) this.latestFood = value.food ?? value.hunger;
        if (value.position) this.latestPosition = value.position;
        if (value.dimension) this.latestDimension = value.dimension;
    }

    _ingestOne(observation) {
        if (!observation || typeof observation !== 'object') return null;
        const normalized = { ...observation, runId: observation.runId ?? this.runId, agentId: observation.agentId ?? this.agentId };
        const id = normalized.id;
        const existing = id && this.runtime.observationStore?.get?.(id);
        if (existing) {
            const runtime = this.runtime;
            return { observation: existing, get beliefs() { return runtime.beliefs(); }, event: null };
        }
        const result = this.runtime.observe(normalized);
        this.latestObservation = result.observation;
        return result;
    }

    _ingestObservations(source) {
        const values = Array.isArray(source)
            ? source
            : (Array.isArray(source?.observations) ? source.observations : [source]);
        const results = values.map(value => this._ingestOne(value)).filter(Boolean);
        const runtime = this.runtime;
        return {
            observations: results.map(result => result.observation),
            get beliefs() { return runtime.beliefs(); },
            events: results.map(result => result.event).filter(Boolean),
        };
    }

    observe(request = {}) {
        if (request && (request.kind || request.type || request.value !== undefined) && !this.worldAdapter) return this._ingestObservations(request).observations[0];
        const source = callAdapter(this.worldAdapter, ['snapshot', 'observe', 'read', 'collectSnapshot'], request);
        if (source === null) {
            if (request && (request.kind || request.type || request.value !== undefined)) return this._ingestObservations(request).observations[0];
            return this._ingestObservations([]);
        }
        if (isPromise(source)) return source.then(value => this._ingestObservations(value));
        return this._ingestObservations(source);
    }

    terrainQuery(request = {}) {
        const source = callAdapter(this.worldAdapter, ['surfaceQuery', 'terrainQuery'], request);
        if (source === null) throw new Error('TerrainQuery is not configured.');
        return source;
    }

    surfaceQuery(request = {}) {
        return this.terrainQuery(request);
    }

    planTerrainRoute(request = {}) {
        const source = callAdapter(this.worldAdapter, ['planTerrainRoute'], request);
        if (source === null) throw new Error('Terrain route planner is not configured.');
        return source;
    }

    _decisionContext(context = {}) {
        const input = isRecord(context) ? clone(context) : {};
        return {
            runId: this.runId,
            agentId: this.agentId,
            revision: input.revision ?? this.runtime.state.revision,
            generation: input.generation ?? this.runtime.state.generation,
            ...input,
            observations: input.observations ?? this.runtime.observations(),
            beliefs: input.beliefs ?? this.runtime.beliefs(),
        };
    }

    recordDecisionEvent(type, payload = {}, parentIds = []) {
        if (typeof type !== 'string' || !type.startsWith('autonomy.')) throw new TypeError('decision event must use autonomy.*');
        return this._publish(type, payload, parentIds);
    }

    decide(context = {}, options = {}) {
        return this.modelGateway.requestDecision(this._decisionContext(context), options);
    }

    admitIntent(input = {}, options = {}) {
        return this.runtime.admitIntent(input, options);
    }

    submitIntent(input = {}, options = {}) {
        return this.admitIntent(input, options);
    }

    async _executeRuntimeAction(action, context = {}) {
        if (action.lifeEpoch !== undefined && (action.lifeEpoch !== this.life.lifeEpoch || ['dead', 'respawning'].includes(this.life.phase))) {
            throw Object.assign(new Error('Body action belongs to an obsolete life stage.'), { code: 'STALE_LIFE_DECISION' });
        }
        const capability = action.capability ?? action.input?.capability ?? action.input?.action ?? 'wait';
        const value = { ...clone(action), capability, kind: action.kind === 'intent.execute' ? capability : action.kind };
        const timeoutMs = value.timeoutMs ?? value.input?.timeoutMs;
        if (timeoutMs !== undefined) {
            value.timeoutMs = timeoutMs;
            value.input = { ...(value.input ?? {}), timeoutMs };
        }
        return this.executionPort.execute(value, context);
    }

    async execute(decisionOrResult, context = {}) {
        const value = decisionOrResult?.decision ?? decisionOrResult;
        if (!isRecord(value) || ['stale', 'repair_required'].includes(decisionOrResult?.status)) return { status: 'rejected', ok: false, error: { code: 'DECISION_NOT_EXECUTABLE', message: 'Accepted structured decision required.' } };
        if (!context.taskRef || !context.lease) throw Object.assign(new Error('Direct execution is retired; taskRef and lease are required.'), { code: 'TASK_EXECUTION_CONTEXT_REQUIRED' });
        const decision = createDecision({ ...value, intentId: value.intentId ?? createId('intent') });
        const action = actionFromDecision(decision, { agentId: this.agentId, runId: this.runId });
        let unsubscribe;
        const completion = new Promise(resolve => {
            unsubscribe = this.runtime.subscribe(event => {
                let item = event;
                while (item.payload?.event?.type) item = item.payload.event;
                if (item.payload?.intentId !== decision.intentId || !['action.completed', 'action.failed'].includes(item.type)) return;
                unsubscribe();
                const result = item.payload.result ?? { ok: false, status: 'failed', error: { code: 'ACTION_FAILED', message: item.payload.error } };
                resolve({ decision, action, result, status: result.status ?? (result.ok ? 'succeeded' : 'failed') });
            });
        });
        try {
            const admitted = await this.runtime.admitIntent({ id: decision.intentId, goal: context.objective ?? 'Execute the selected task action', taskRef: context.taskRef, lease: context.lease, capability: action.capability, action });
            if (!admitted.accepted) { unsubscribe(); return { ok: false, status: 'rejected', error: { code: 'INTENT_REJECTED', message: admitted.reason } }; }
            return await completion;
        } catch (error) { unsubscribe(); throw error; }
    }

    async readWorldEvidence(request = {}, signal = request.signal) {
        if (!this.worldEvidenceAdapter || typeof this.worldEvidenceAdapter.read !== 'function') throw new Error('WorldEvidenceAdapter is not configured.');
        const ref = request.taskRef ?? (request.planId && request.taskId ? { runId: this.runId, planId: request.planId, taskId: request.taskId } : null);
        const task = ref ? await this.runtime.getTask({ taskRef: ref }) : null;
        return this.worldEvidenceAdapter.read({ ...request, ...(ref ? { taskRef: ref, planId: ref.planId, taskId: ref.taskId, taskSpecRevision: task.specRevision, planRevision: task.planRevision } : {}), runId: this.runId, agentId: this.agentId }, signal);
    }

    async recordWorldEvidence(input = {}) {
        const sourceResult = input.evidence ? null : await this.readWorldEvidence(input, input.signal);
        const result = input.evidence ? input : { ...input, evidence: sourceResult };
        const values = result.evidence?.evidence ?? result.evidence ?? [];
        const recorded = await this.runtime.recordWorldEvidence({ ...result, evidence: values });
        return {
            ...recorded,
            complete: sourceResult?.complete ?? result.complete ?? true,
            missingScopes: sourceResult?.missingScopes ?? result.missingScopes ?? [],
        };
    }

    reportEvidence(input = {}) {
        return this.runtime.reportEvidence({ ...input, runId: input.runId ?? this.runId, agentId: input.agentId ?? this.agentId });
    }

    verifyTask(input = {}) {
        return this.runtime.verifyTask(input);
    }

    createPlan(input = {}) { return this.runtime.createPlan(input); }
    commitPlan(input = {}) { return this.runtime.commitPlan(input); }
    commitTask(input = {}) { return this.runtime.commitTask(input); }
    acquireTaskLease(input = {}) { return this.runtime.acquireTaskLease(input); }
     releaseTaskLease(input = {}) { return this.runtime.releaseTaskLease(input); }

    snapshot() {
        return {
            runId: this.runId,
            agentId: this.agentId,
            started: this.started,
            lifecycle: this.lifecycle,
            life: this.lifeSnapshot(),
            runtime: this.runtime.snapshot(),
            model: { provider: this.modelGateway.constructor?.name ?? 'ModelGateway' },
            world: this.worldAdapter?.snapshot ? { available: true } : { available: false },
            worldEvidence: this.worldEvidenceAdapter?.read ? { available: true } : { available: false },
            actions: this.actionExecutor.eventLog ?? [],
            events: this.events.map(clone),
        };
    }

    stop() {
        if (this.disposed) return this.runtime.state;
        this._releaseLeaseClock?.();
        this._releaseLeaseClock = null;
        const state = this.runtime.stop?.() ?? this.runtime.state;
        this.lifecycle = 'stopped';
        return state;
    }

    dispose() {
        if (this.disposed) return { disposed: true };
        this._releaseLeaseClock?.();
        this._releaseLeaseClock = null;
        try {
            this.runtime.stop?.();
        } catch {
            // Teardown continues even if an injected runtime has already stopped.
        }
        this.worldUnsubscribe?.();
        this.worldUnsubscribe = null;
        this._runtimeUnsubscribe?.();
        this._runtimeUnsubscribe = null;
        this._actionUnsubscribe?.();
        this._actionUnsubscribe = null;
        this.runtime.dispose?.();
        this._unregisterEndpoint?.();
        this.worldEvidencePort?.close?.();
        this.actionExecutor.dispose?.();
        this.worldAdapter?.close?.();
        this.worldAdapter?.dispose?.();
        this.worldEvidenceAdapter?.close?.();
        this.worldEvidenceAdapter?.dispose?.();
        this.listeners.clear();
        this.started = false;
        this.disposed = true;
        this.lifecycle = 'disposed';
        return { disposed: true };
    }
}

export function createProductionBootstrap(options) {
    return new ProductionBootstrap(options);
}

export default ProductionBootstrap;
