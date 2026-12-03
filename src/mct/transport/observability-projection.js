// Passive wire projection only. Raw runtime/events remain untouched.
// Each domain object has explicit fields; path points do not share a generic
// depth/array budget with histories, model contexts, or evidence audit trails.
export const MAX_OBSERVATORY_PATH_POINTS = 512;
const record = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const scalar = value => value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'string';
function pick(value, keys) {
    const source = record(value), result = {};
    for (const key of keys) if (source[key] !== undefined && scalar(source[key])) result[key] = typeof source[key] === 'string' ? source[key].slice(0, 2048) : source[key];
    return result;
}
const ids = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').slice(0, 32) : [];
export function projectPoint(value, allowAnyY = false) {
    const p = record(value);
    if (![p.x, p.z].every(item => typeof item === 'number' && Number.isFinite(item))) return null;
    if (!(typeof p.y === 'number' && Number.isFinite(p.y)) && !(allowAnyY && p.y == null)) return null;
    return { x: p.x, y: p.y ?? null, z: p.z };
}
function goal(value) {
    const outer = record(value), source = record(outer.contract ?? outer);
    const result = pick(source, ['id', 'goalId', 'mode', 'objective', 'radius', 'range', 'rangeSq', 'dimension', 'status']);
    const point = projectPoint(source.target ?? source.position ?? source, true);
    if (point) result.target = point;
    if (source.participants) result.participants = ids(source.participants);
    for (const field of ['acceptance', 'constraints']) if (Array.isArray(source[field])) result[field] = source[field].slice(0, 256).map(criterion);
    Object.assign(result, pick(source, ['maxAgeMs']));
    return result;
}
function criterion(value) {
    const source = record(value), result = pick(source, ['id', 'type', 'subject', 'dimension', 'item', 'block', 'min', 'max', 'maxDamage', 'radius', 'status', 'truth', 'passed', 'reason']);
    for (const key of ['target', 'position']) { const point = projectPoint(source[key]); if (point) result[key] = point; }
    return result;
}
function taskRef(value) { return pick(value, ['runId', 'goalId', 'planId', 'taskId']); }
function life(value) {
    const source = record(value), result = pick(source, ['lifeEpoch', 'phase', 'deathCount', 'respawnCount', 'eventSequence', 'eventsTruncatedBefore']);
    const event = item => { const projected = pick(item, ['sequence', 'kind', 'lifeEpoch', 'observationId', 'observedAt', 'dimension', 'health']); const point = projectPoint(item?.position); if (point) projected.position = point; return projected; };
    for (const key of ['lastDeath', 'lastRespawn']) if (source[key]) result[key] = event(source[key]);
    if (Array.isArray(source.recentEvents)) result.recentEvents = source.recentEvents.slice(-32).map(event);
    return result;
}
function action(value) {
    const source = record(value);
    const result = pick(source, ['id', 'actionId', 'intentId', 'taskId', 'goalId', 'capability', 'kind', 'type', 'status', 'generation', 'revision', 'startedAt', 'endedAt', 'mode', 'enteredWater', 'exitedWater', 'minObservedOxygen', 'minObservedHealth', 'reason']);
    const swim = record(source.result);
    Object.assign(result, pick(swim, ['mode', 'enteredWater', 'exitedWater', 'surfaced', 'minObservedOxygen', 'minObservedHealth', 'recoveryAttempted', 'floatAfterMs', 'reason', 'status']));
    if (swim.final && typeof swim.final === 'object') result.final = facts(swim.final);
    if (Array.isArray(swim.samples)) result.sampleCount = swim.samples.length;
    const input = record(source.input ?? source.params ?? source.choice?.input);
    result.input = toolInput(input);
    if (source.taskRef) result.taskRef = taskRef(source.taskRef);
    const target = projectPoint(input.target ?? source.target, true);
    if (target) result.input.target = target;
    return result;
}
function facts(value) {
    const source = record(value);
    const gameplay = record(source.gameplay);
    const merged = { ...gameplay, ...source };
    const result = pick(merged, ['event', 'health', 'food', 'hunger', 'oxygenLevel', 'airSupply', 'inWater', 'submerged', 'feetLiquid', 'headLiquid', 'headWater', 'headBlock', 'eyeHeight', 'onGround', 'lifeEpoch', 'dimension', 'worldTick', 'timeOfDay', 'source', 'reached', 'distance', 'radius', 'taskId', 'task_id', 'goalId']);
    if (merged.locomotionSupport) {
        const support = record(merged.locomotionSupport);
        result.locomotionSupport = { active: support.active ? pick(support.active, ['mode', 'phase']) : null, float: support.float ? pick(support.float, ['startedAt', 'expiresAt', 'risk']) : null, lastFloat: support.lastFloat ? pick(support.lastFloat, ['reason', 'endedAt']) : null };
    }
    if (merged.liquidSamples) {
        result.liquidSamples = pick(merged.liquidSamples, ['headYSource']);
        for (const key of ['feet', 'head']) { const sample = record(merged.liquidSamples[key]); result.liquidSamples[key] = pick(sample, ['name', 'liquid']); const point = projectPoint(sample.position); if (point) result.liquidSamples[key].position = point; }
    }
    const position = projectPoint(merged.position ?? merged);
    if (position) result.position = position;
    const target = projectPoint(merged.target, true);
    if (target) result.target = target;
    if (source.navigation && typeof source.navigation === 'object') result.navigation = pick(source.navigation, ['status', 'goalId', 'actionId', 'reason']);
    return result;
}
export function projectObservation(value) {
    const source = record(value);
    const result = pick(source, ['id', 'agentId', 'agent_id', 'runId', 'kind', 'type', 'observedAt', 'at', 'worldTick', 'sequence', 'source', 'confidence']);
    const content = facts({ ...record(source.data), ...record(source.payload), ...record(source.value) });
    result.value = content;
    result.payload = { ...content };
    result.parentIds = ids(source.parentIds ?? source.parent_ids);
    if (content.position) result.position = { ...content.position };
    return result;
}
function preview(value) {
    const source = record(value);
    const result = pick(source, ['status', 'pathfinderStatus', 'cost', 'elapsedMs', 'endpointDistance', 'reason']);
    for (const key of ['start', 'target', 'endpoint', 'failurePoint']) { const p = projectPoint(source[key]); if (p) result[key] = p; }
    if (Array.isArray(source.path)) {
        result.path = source.path.slice(0, MAX_OBSERVATORY_PATH_POINTS).map(item => projectPoint(item)).filter(Boolean);
        result.pathPointCount = source.pathPointCount ?? source.path.length;
        result.pathTruncated = source.path.length > result.path.length;
    }
    return result;
}
function verification(value) {
    const source = record(value);
    const result = pick(source, ['id', 'goalId', 'resultId', 'targetId', 'taskId', 'status', 'truth', 'verified', 'passed', 'confidence', 'checkedAt', 'verifier']);
    for (const field of ['criteria', 'acceptance', 'constraints']) if (Array.isArray(source[field])) result[field] = source[field].slice(0, 256).map(criterion);
    result.evidenceIds = ids(source.evidenceIds ?? source.usedEvidenceIds);
    result.reasons = ids(source.reasons);
    result.missing = ids(source.missing);
    if (Array.isArray(source.checks)) result.checks = source.checks.slice(0, 16).map(item => pick(item, ['name', 'passed']));
    return result;
}
function evidence(value) {
    const source = record(value);
    return { ...pick(source, ['id', 'kind', 'type', 'trust', 'independent', 'source', 'provenance', 'subjectId', 'observedAt', 'confidence']), payload: facts(source.payload ?? source.data ?? source.value), parentIds: ids(source.parentIds) };
}
function choice(value) {
    const source = record(value);
    const result = pick(source, ['kind', 'capability', 'index', 'range', 'timeoutMs', 'baseRevision', 'revision', 'reason']);
    const target = projectPoint(source.target, true);
    if (target) result.target = { ...target, ...pick(source.target, ['tolerance']) };
    if (Array.isArray(source.waypoints)) result.waypointCount = source.waypoints.length;
    if (source.input) result.input = toolInput(source.input);
    if (source.taskRef) result.taskRef = taskRef(source.taskRef);
    return result;
}
function toolInput(value) {
    // Input is a tool selection, not the unbounded model context/history. Keep
    // query shapes and model-authored typed DAG rows visible as well as targets.
    let remaining = 2048;
    const project = (item, depth = 0) => {
        if (--remaining < 0 || depth > 10) return '[projection omitted]';
        if (scalar(item)) return typeof item === 'string' ? item.slice(0, 2048) : item;
        if (Array.isArray(item)) return item.slice(0, 256).map(value => project(value, depth + 1));
        const result = {};
        for (const [key, value] of Object.entries(record(item)).slice(0, 64)) if (!['__proto__', 'constructor', 'prototype'].includes(key) && value !== undefined) result[key] = project(value, depth + 1);
        return result;
    };
    return project(record(value));
}
function toolResult(value, depth = 0) {
    const source = record(value);
    const result = { ...pick(source, ['id', 'actionId', 'intentId', 'taskId', 'ok', 'status', 'reason', 'range', 'timeoutMs', 'previewedAt', 'truncated', 'terminal', 'mode', 'enteredWater', 'exitedWater', 'surfaced', 'minObservedOxygen', 'minObservedHealth', 'recoveryAttempted', 'floatAfterMs', 'startedAt', 'endedAt']), ...facts(source) };
    for (const key of ['target', 'requested', 'resolved', 'position']) { const p = projectPoint(source[key], key !== 'position'); if (p) result[key] = p; }
    if (source.preview && typeof source.preview === 'object') result.preview = preview(source.preview);
    if (source.verification && typeof source.verification === 'object') result.verification = verification(source.verification);
    if (source.final && typeof source.final === 'object') result.final = facts(source.final);
    if (Array.isArray(source.samples)) result.sampleCount = source.samples.length;
    if (source.result && depth < 4) result.result = toolResult(source.result, depth + 1);
    if (source.error?.details?.mode && depth < 4) result.swimFailure = toolResult(source.error.details, depth + 1);
    if (source.error) result.error = typeof source.error === 'string' ? source.error.slice(0, 2048) : pick(source.error, ['code', 'message']);
    return result;
}
export function projectObservabilityState(value) {
    const outer = record(value), source = record(outer.runtime ?? outer);
    const result = pick(source, ['status', 'generation', 'revision', 'pauseRequested', 'observationCount', 'latestHealth', 'latestFood', 'latestDimension']);
    if (outer.life ?? source.life) result.life = life(outer.life ?? source.life);
    result.pendingIntentIds = ids(source.pendingIntentIds);
    result.activeAction = source.activeAction ? action(source.activeAction) : null;
    result.latestObservation = source.latestObservation ? projectObservation(source.latestObservation) : null;
    const p = projectPoint(source.latestPosition);
    if (p) result.latestPosition = p;
    result.latestDeath = source.latestDeath ? projectObservation(source.latestDeath) : null;
    return result;
}
function projectPayload(type, value, stateFactory, depth) {
    const source = record(value);
    const result = pick(source, ['agentId', 'agent_id', 'runId', 'intentId', 'decisionId', 'actionId', 'taskId', 'task_id', 'planId', 'goalId', 'leaseId', 'lease_id', 'owner', 'actor', 'status', 'state', 'reason', 'ok', 'verified', 'passed', 'verificationId', 'evidenceId', 'observationId', 'autonomyEventId', 'durationMs', 'decisions', 'totalTokens', 'generation', 'revision']);
    if (source.event && typeof source.event === 'object') result.event = type === 'bootstrap.life_changed' ? life({ recentEvents: [source.event] }).recentEvents[0] : depth < 8 ? projectObservabilityEvent(source.event, stateFactory, depth + 1) : { type: source.event.type, payload: { projectionOmitted: true } };
    if (source.life) result.life = life(source.life);
    if (source.state && typeof source.state === 'object') result.state = projectObservabilityState(stateFactory?.() ?? source.state);
    if (source.observation) result.observation = projectObservation(source.observation);
    if (source.action) result.action = action(source.action);
    if (source.intent) result.intent = { ...action(source.intent), ...pick(source.intent, ['goal', 'priority']) };
    if (source.goal) result.goal = goal(source.goal);
    if (source.goalRef) result.goalRef = taskRef(source.goalRef);
    if (source.participants) result.participants = ids(source.participants);
    if (source.taskRef) result.taskRef = taskRef(source.taskRef);
    if (Array.isArray(source.agentResults)) result.agentResults = source.agentResults.slice(0, 32).map(item => pick(item, ['agentId', 'goalId', 'status', 'reason', 'decisions', 'totalTokens', 'durationMs']));
    if (source.target) result.target = projectPoint(source.target, true);
    if (source.lease) result.lease = pick(source.lease, ['id', 'owner', 'taskId', 'planId', 'acquiredAt', 'expiresAt', 'ttlMs']);
    if (source.task) result.task = { ...pick(source.task, ['id', 'taskId', 'planId', 'state', 'status', 'assignee']), lease: source.task.lease ? pick(source.task.lease, ['id', 'owner', 'expiresAt']) : null };
    if (source.decision) result.decision = { ...pick(source.decision, ['id', 'intentId', 'status', 'rationale', 'confidence']), choice: choice(source.decision.choice) };
    if (source.choice) result.choice = choice(source.choice);
    if (source.evidence) result.evidence = Array.isArray(source.evidence) ? source.evidence.slice(0, 8).map(evidence) : evidence(source.evidence);
    if (source.verification) result.verification = verification(source.verification);
    if (source.result) result.result = /verification/.test(type) ? verification(source.result) : toolResult(source.result);
    if (source.error) result.error = typeof source.error === 'string' ? source.error.slice(0, 2048) : pick(source.error, ['code', 'message']);
    if (source.evidenceIds) result.evidenceIds = ids(source.evidenceIds);
    if (source.taskIds) result.taskIds = ids(source.taskIds);
    if (type === 'autonomy.context' || type === 'autonomy.goal.context') {
        const context = record(source.context);
        result.context = { agentId: context.agentId, goalId: context.goalId, currentPosition: projectPoint(context.currentPosition ?? context.self?.position), currentDimension: context.currentDimension ?? context.self?.dimension ?? null, goal: goal(context.goal), routeRevision: context.route?.revision ?? null };
        if (context.goalState) result.context.goalState = verification(context.goalState);
        if (context.self) result.context.self = facts(context.self);
        if (context.life) result.context.life = life(context.life);
        if (context.participantSessions) result.context.participantSessions = Object.fromEntries(Object.entries(context.participantSessions).slice(0, 32).map(([key, value]) => [key, pick(value, ['agentId', 'status', 'reason', 'decisions', 'observedAt'])]));
    }
    if (type === 'belief.updated') result.beliefCount = Array.isArray(source.beliefs) ? source.beliefs.length : Object.keys(record(source.beliefs)).length;
    return result;
}
export function projectObservabilityEvent(value, stateFactory = null, depth = 0) {
    const source = record(value);
    const result = pick(source, ['id', 'type', 'kind', 'source', 'at', 'timestamp', 'runId', 'run_id', 'agentId', 'agent_id', 'sequence', 'revision', 'goal_id', 'dimension', 'world_tick']);
    const type = String(source.type ?? source.kind ?? 'unknown');
    result.type = type;
    result.payload = projectPayload(type, source.payload, stateFactory, depth);
    result.parentIds = ids(source.parentIds ?? source.parent_ids);
    return result;
}
