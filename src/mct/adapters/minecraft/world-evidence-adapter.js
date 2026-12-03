// Read-only bounded world evidence projection.
// It accepts only an abstract WorldAdapter/MineflayerWorldAdapter facade.

import { randomUUID } from 'node:crypto';
import { createId } from '../../core/ids.js';

const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
        const result = {};
        for (const [key, item] of Object.entries(value)) result[key] = clone(item);
        return result;
    }
    return value;
};
const finite = value => value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null);
const text = value => value === undefined || value === null ? null : String(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);

function abortError() {
    const error = new Error('world evidence read aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    return error;
}

function ensureNotAborted(signal) {
    if (signal?.aborted) throw abortError();
}

function cap(value, fallback, maximum = 256) {
    const result = finite(value);
    if (result === null || !Number.isSafeInteger(result) || result <= 0) return fallback;
    return Math.min(result, maximum);
}

function asObservations(value) {
    if (Array.isArray(value)) return value;
    if (Array.isArray(value?.observations)) return value.observations;
    if (Array.isArray(value?.items)) return value.items;
    if (value && typeof value === 'object' && (value.kind || value.type)) return [value];
    return [];
}

function asResult(value) {
    return value && !Array.isArray(value) && typeof value === 'object' ? value : null;
}

function pickObservation(observations, kind) {
    return observations.find(item => item?.kind === kind || item?.type === kind) ?? null;
}

function valueOf(observation) {
    return observation?.value ?? observation?.payload ?? observation?.data ?? {};
}

function entityFact(value) {
    if (!value || typeof value !== 'object') return null;
    return {
        id: text(value.id ?? value.uuid ?? value.name),
        type: text(value.type ?? value.kind ?? value.name),
        name: text(value.name ?? value.displayName ?? value.username),
        position: value.position ? clone(value.position) : null,
        health: finite(value.health),
    };
}

function inventoryFact(value) {
    if (!value || typeof value !== 'object') return null;
    const damage = finite(value.durabilityUsed ?? value.damage ?? value.Damage);
    return {
        name: text(value.name ?? value.type ?? value.item ?? value.id),
        count: finite(value.count ?? value.quantity),
        slot: finite(value.slot),
        durabilityUsed: damage,
        damage,
    };
}

function blockFact(value) {
    if (!value || typeof value !== 'object') return null;
    return {
        position: clone(value.position ?? null),
        name: text(value.name ?? value.type ?? value.block),
        type: text(value.type),
    };
}

function requirementScope(requirement) {
    if (typeof requirement === 'string') return requirement.trim().toLowerCase() || null;
    if (!requirement || typeof requirement !== 'object') return null;
    return String(requirement.scope ?? requirement.type ?? requirement.key ?? '').trim().toLowerCase() || null;
}

const FACT_SCOPES = ['position', 'dimension', 'inventory', 'blocks', 'entities', 'health', 'food', 'navigation', 'world_tick'];
const scopeField = scope => ({ time: 'worldTick', world_tick: 'worldTick' }[scope] ?? scope);
function requiredScopes(request, coverage) {
    if (request.requirements === undefined) return ['world_state', ...FACT_SCOPES.filter(scope => coverage[scope]?.status !== 'unknown')];
    if (!Array.isArray(request.requirements)) return ['invalid_requirements'];
    return [...new Set(request.requirements.map(value => requirementScope(value) ?? 'invalid_requirement'))];
}
function missingFor(data, scopes, coverage) {
    return scopes.filter(scope => {
        if (scope === 'world_state') return !FACT_SCOPES.some(key => coverage[key]?.status === 'observed');
        const normalized = scope === 'time' ? 'world_tick' : scope;
        return !FACT_SCOPES.includes(normalized) || data[scopeField(normalized)] == null || coverage[normalized]?.complete !== true;
    });
}
function stamp(observation) {
    const at = observation?.observedAt ?? observation?.observed_at;
    const observedAt = typeof at === 'number' && Number.isFinite(at) ? at : typeof at === 'string' && Number.isFinite(Date.parse(at)) ? Date.parse(at) : null;
    return { observedAt, worldTick: finite(observation?.worldTick ?? observation?.world_tick), confidence: finite(observation?.confidence) };
}

export class WorldEvidenceAdapter {
    constructor({ worldAdapter = null, adapter = null, runId = 'run:default', agentId = null, clock = () => Date.now(), source = 'minecraft_observer', maxItems = 64, maxBlocks = 64, maxEntities = 64 } = {}) {
        this.worldAdapter = worldAdapter ?? adapter;
        if (!this.worldAdapter || (typeof this.worldAdapter.read !== 'function' && typeof this.worldAdapter.observe !== 'function' && typeof this.worldAdapter.snapshot !== 'function')) {
            throw new TypeError('WorldEvidenceAdapter requires a WorldAdapter facade');
        }
        if (typeof clock !== 'function') throw new TypeError('clock must be a function');
        this.runId = String(runId);
        this.agentId = agentId === null || agentId === undefined ? null : String(agentId);
        this.clock = clock;
        this.source = String(source);
        this.maxItems = cap(maxItems, 64);
        this.maxBlocks = cap(maxBlocks, 64);
        this.maxEntities = cap(maxEntities, 64);
        this.sequence = 0;
        this.readerId = createId('world-reader', randomUUID());
        this.subscriptionSequence = 0;
        this.subscriptions = new Map();
        this.closed = false;
    }

    _assertOpen() {
        if (this.closed) throw new Error('WorldEvidenceAdapter is closed');
    }

    _now() {
        return finite(this.clock()) ?? Date.now();
    }

    _limits(request = {}) {
        return {
            maxItems: cap(request.maxItems, this.maxItems),
            maxBlocks: cap(request.maxBlocks, this.maxBlocks),
            maxEntities: cap(request.maxEntities, this.maxEntities),
        };
    }

    async _readObservations(request, signal) {
        ensureNotAborted(signal);
        const options = { ...request, scope: request.scope ?? 'full', signal };
        const optionKeys = ['taskId', 'taskRef', 'planId', 'specRevision', 'taskSpecRevision', 'planRevision', 'actionId', 'runId', 'agentId'];
        for (const key of optionKeys) delete options[key];
        let result;
        if (typeof this.worldAdapter.read === 'function') result = this.worldAdapter.read(options);
        else if (typeof this.worldAdapter.observe === 'function') result = this.worldAdapter.observe(options);
        else result = this.worldAdapter.snapshot(options);
        result = await Promise.resolve(result);
        ensureNotAborted(signal);
        return { observations: asObservations(result), sourceResult: asResult(result) };
    }

    _buildData(observations, limits, request, snapshotPrefix) {
        const latest = kind => observations.filter(item => item?.kind === kind || item?.type === kind)
            .sort((a, b) => (stamp(b).observedAt ?? -1) - (stamp(a).observedAt ?? -1))[0] ?? null;
        const self = latest('self_state'), nearby = latest('nearby'), blocks = latest('blocks');
        const navigation = latest('navigation');
        const selfValue = valueOf(self), nearbyValue = valueOf(nearby), blocksValue = valueOf(blocks);
        const taskId = request.taskRef?.taskId ?? request.taskId ?? null;
        const planId = request.taskRef?.planId ?? request.planId ?? null;
        const data = {
            task_id: taskId, plan_id: planId, run_id: this.runId,
            action_id: request.actionId ?? null, worldSubjectId: this.agentId,
            position: selfValue.position && ['x', 'y', 'z'].every(key => finite(selfValue.position[key]) !== null) ? clone(selfValue.position) : null,
            dimension: text(selfValue.dimension), health: finite(selfValue.health), food: finite(selfValue.food ?? selfValue.hunger),
            inventory: null, blocks: null, entities: null,
            navigation: navigation ? clone(valueOf(navigation)) : null,
            worldTick: stamp(self).worldTick,
        };
        const coverage = {}, stampIds = new Map();
        const cover = (scope, observation, known, extra = {}) => {
            const timing = stamp(observation);
            const sourceValue = valueOf(observation);
            const sourceCoverage = observation?.coverage?.[scope] ?? sourceValue.coverage?.[scope] ?? observation?.metadata?.coverage?.[scope];
            const explicitSnapshot = observation?.snapshotId ?? observation?.metadata?.snapshotId ?? null;
            const signature = JSON.stringify(explicitSnapshot == null ? [timing.observedAt, timing.worldTick] : ['snapshot', explicitSnapshot]);
            if (!stampIds.has(signature)) stampIds.set(signature, `${snapshotPrefix}:snapshot:${stampIds.size}`);
            const invalidSource = observation?.complete === false || observation?.truncated === true || observation?.metadata?.complete === false
                || sourceValue.complete === false || sourceValue.truncated === true || sourceCoverage?.complete === false || sourceCoverage?.truncated === true
                || (Number.isFinite(sourceCoverage?.totalCount) && Number.isFinite(extra.observedCount) && sourceCoverage.totalCount > extra.observedCount);
            const identityMismatch = observation && ((observation.runId != null && String(observation.runId) !== this.runId)
                || (observation.agentId != null && this.agentId !== null && String(observation.agentId) !== this.agentId));
            const complete = known && !invalidSource && !identityMismatch && extra.truncated !== true && extra.invalidItems !== true;
            coverage[scope] = {
                status: !known ? 'unknown' : complete ? 'observed' : 'partial', complete,
                ...timing, snapshotId: timing.observedAt === null ? null : stampIds.get(signature),
                observationIds: observation?.id ? [String(observation.id)] : [], identityMismatch: Boolean(identityMismatch), ...extra,
            };
        };
        for (const scope of ['position', 'dimension', 'health', 'food', 'world_tick']) cover(scope, self, data[scopeField(scope)] !== null);
        const bounded = (scope, observation, raw, maximum, projection) => {
            const known = Array.isArray(raw);
            const values = known ? raw.slice(0, maximum).map(projection).filter(Boolean) : null;
            const invalidItems = known && (values.length !== Math.min(raw.length, maximum)
                || values.some(value => scope === 'inventory' ? !value.name || value.count === null || value.count < 0 : scope === 'blocks' ? !value.name || !value.position : !value.id));
            const sourceLimit = request._sourceReadLimit ?? null;
            const requestedBlocks = Array.isArray(request.blocks) ? request.blocks.length : null;
            const upstreamBound = known && sourceLimit !== null && scope !== 'inventory' && raw.length >= sourceLimit;
            const notAllBlocksRead = scope === 'blocks' && requestedBlocks !== null && known && raw.length < requestedBlocks;
            data[scope] = values;
            cover(scope, observation, known, { returnedCount: values?.length ?? null, observedCount: known ? raw.length : null,
                truncated: known && (raw.length > maximum || upstreamBound || notAllBlocksRead), invalidItems });
        };
        bounded('inventory', self, selfValue.inventory, limits.maxItems, inventoryFact);
        bounded('entities', nearby, nearbyValue.entities, limits.maxEntities, entityFact);
        bounded('blocks', blocks, blocksValue.blocks, limits.maxBlocks, blockFact);
        cover('navigation', navigation, data.navigation !== null);
        return { data, coverage };
    }

    _evidence(observations, request, limits, sourceResult = null) {
        const id = `${this.readerId}:evidence:${this.sequence++}`;
        const { data, coverage } = this._buildData(observations, limits, request, id);
        const scopes = requiredScopes(request, coverage);
        const normalizedScopes = scopes.map(scope => scope === 'time' ? 'world_tick' : scope);
        const usedScopes = normalizedScopes.includes('world_state')
            ? FACT_SCOPES.filter(scope => coverage[scope]?.status !== 'unknown')
            : normalizedScopes.filter(scope => coverage[scope]);
        const selected = [...new Set(usedScopes)].map(scope => coverage[scope]);
        const times = selected.map(value => value.observedAt);
        const observedAt = times.length && times.every(value => value !== null) ? Math.min(...times) : null;
        const confidences = selected.map(value => value.confidence);
        const confidence = confidences.length && confidences.every(value => value !== null) ? Math.min(...confidences) : null;
        const snapshots = [...new Set(selected.map(value => value.snapshotId))];
        const coherent = snapshots.length === 1 && snapshots[0] !== null;
        const explicitMissingScopes = Array.isArray(sourceResult?.missingScopes) ? sourceResult.missingScopes.map(String) : [];
        const revisionMismatch = request.worldRevision != null && String(request.worldRevision) !== String(data.worldTick);
        const identityMismatch = (request.taskRef?.runId != null && String(request.taskRef.runId) !== this.runId)
            || (request.runId != null && String(request.runId) !== this.runId)
            || (request.taskRef?.taskId != null && request.taskId != null && request.taskRef.taskId !== request.taskId)
            || (request.taskRef?.planId != null && request.planId != null && request.taskRef.planId !== request.planId);
        const dimensionMismatch = request.dimension != null && String(request.dimension).replace(/^minecraft:/, '') !== String(data.dimension).replace(/^minecraft:/, '');
        const sourceIncomplete = sourceResult?.complete === false || sourceResult?.truncated === true || ['partial', 'unknown', 'unavailable'].includes(sourceResult?.status);
        const missingScopes = [...new Set([
            ...explicitMissingScopes, ...missingFor(data, scopes, coverage),
            ...(sourceIncomplete ? ['source_incomplete'] : []),
            ...(revisionMismatch ? ['world_revision'] : []), ...(identityMismatch ? ['task_ref'] : []),
            ...(dimensionMismatch ? ['dimension'] : []), ...(!coherent ? ['snapshot_consistency'] : []),
        ])];
        const complete = missingScopes.length === 0;
        const taskRef = { runId: this.runId, planId: data.plan_id, taskId: data.task_id };
        const observationIds = [...new Set(observations.map(item => item?.id).filter(Boolean).map(String))];
        const parentIds = [...new Set([...(request.parentIds ?? []).map(String), ...observationIds])];
        const specRevision = request.specRevision ?? request.taskSpecRevision ?? null;
        const planRevision = request.planRevision ?? null;
        return {
            id, runId: this.runId, planId: taskRef.planId, taskId: taskRef.taskId, taskRef,
            agentId: this.agentId, worldSubjectId: this.agentId,
            actionId: request.actionId ?? null, type: 'world_state', kind: 'world_state',
            subjectId: request.subjectId ?? this.agentId, dimension: data.dimension,
            data, payload: clone(data), source: this.source,
            // Informational until the authority explicitly calls appendObserved.
            trust: 'observed', provenance: 'observed', observedAt, worldTick: data.worldTick,
            confidence, observationIds, parentIds, complete, missingScopes, coverage,
            snapshotId: coherent ? snapshots[0] : null, specRevision, planRevision,
            metadata: {
                taskRef, specRevision, planRevision, worldRevision: request.worldRevision ?? null,
                observedWorldTick: data.worldTick, stale: revisionMismatch,
                sourceComplete: sourceIncomplete ? false : sourceResult?.complete ?? null,
                snapshotConsistent: coherent, coverage: clone(coverage), missingScopes: [...missingScopes],
                bounded: { maxItems: limits.maxItems, maxBlocks: limits.maxBlocks, maxEntities: limits.maxEntities, sourceReadLimit: request._sourceReadLimit ?? null },
            },
        };
    }

    async read(request = {}, signal = request.signal) {
        this._assertOpen();
        ensureNotAborted(signal);
        const limits = this._limits(request);
        // One bounded look-ahead item reveals truncation; returned projections
        // still obey each caller limit. No unknown prefix is claimed complete.
        const sourceReadLimit = Math.min(256, Math.max(limits.maxItems, limits.maxBlocks, limits.maxEntities) + 1);
        const { observations, sourceResult } = await this._readObservations({
            ...request, maxItems: sourceReadLimit, maxBlocks: sourceReadLimit, maxEntities: sourceReadLimit,
        }, signal);
        const evidence = this._evidence(observations, { ...request, _sourceReadLimit: sourceReadLimit }, limits, sourceResult);
        ensureNotAborted(signal);
        return { evidence: [evidence], complete: evidence.complete, missingScopes: evidence.missingScopes };
    }

    async observe(request = {}, onEvidence = null, options = {}) {
        this._assertOpen();
        if (typeof request === 'function') {
            options = onEvidence ?? {};
            onEvidence = request;
            request = {};
        }
        if (typeof onEvidence !== 'function') throw new TypeError('onEvidence must be a function');
        const signal = request.signal ?? options.signal;
        ensureNotAborted(signal);
        if (typeof this.worldAdapter.subscribe !== 'function' && typeof this.worldAdapter.on !== 'function') {
            throw new TypeError('WorldAdapter must expose subscribe or on for observe');
        }
        const id = `evidence-subscription:${this.subscriptionSequence++}`;
        let active = true;
        const callback = async observation => {
            if (!active || this.closed) return;
            ensureNotAborted(signal);
            const ids = observation?.id ? [String(observation.id)] : [];
            const result = await this.read({ ...request, parentIds: [...(request.parentIds ?? []), ...ids] }, signal);
            if (!active || this.closed) return;
            for (const evidence of result.evidence) await onEvidence(clone(evidence));
        };
        const cleanup = typeof this.worldAdapter.subscribe === 'function'
            ? this.worldAdapter.subscribe(callback, options.events ? { events: options.events } : options)
            : this.worldAdapter.on(callback, options.events ? { events: options.events } : options);
        const cancel = () => {
            if (!active) return false;
            active = false;
            if (typeof cleanup === 'function') cleanup();
            else if (cleanup?.cancel) cleanup.cancel();
            else if (cleanup?.unsubscribe) cleanup.unsubscribe();
            this.subscriptions.delete(id);
            return true;
        };
        cancel.subscriptionId = id;
        cancel.unsubscribe = cancel;
        this.subscriptions.set(id, cancel);
        return { subscriptionId: id, cancel, unsubscribe: cancel, close: cancel };
    }

    unsubscribe(subscription) {
        const id = typeof subscription === 'function' ? subscription.subscriptionId : String(subscription ?? '');
        const cleanup = this.subscriptions.get(id);
        return cleanup ? cleanup() : false;
    }

    close() {
        if (this.closed) return { closed: true };
        for (const cleanup of [...this.subscriptions.values()]) cleanup();
        this.closed = true;
        return { closed: true };
    }
}

export function createWorldEvidenceAdapter(options) {
    return new WorldEvidenceAdapter(options);
}

export default WorldEvidenceAdapter;
