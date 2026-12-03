import {
    ContractError,
    confidence,
    copy,
    ensureRecord,
    finiteNumber,
    isContract,
    list,
    optionalText,
    record,
    text,
    timestamp,
} from './base.js';
import { createId, validateId } from './ids.js';
import { TASK_STATES as CANONICAL_TASK_STATES } from './task-states.js';

const statuses = Object.freeze({
    belief: ['active', 'superseded', 'retracted'],
    decision: ['proposed', 'accepted', 'rejected', 'superseded'],
    intent: ['pending', 'active', 'paused', 'completed', 'cancelled'],
    plan: ['draft', 'ready', 'running', 'blocked', 'completed', 'failed', 'cancelled'],
    task: CANONICAL_TASK_STATES,
    action: ['pending', 'running', 'succeeded', 'failed', 'cancelled'],
    verification: ['pending', 'passed', 'failed', 'inconclusive'],
});

export const BELIEF_STATUSES = statuses.belief;
export const DECISION_STATUSES = statuses.decision;
export const INTENT_STATUSES = statuses.intent;
export const PLAN_STATUSES = statuses.plan;
export const TASK_STATES = statuses.task;
export const ACTION_STATUSES = statuses.action;
export const VERIFICATION_STATUSES = statuses.verification;

function id(value, field, fallbackPrefix) {
    return value === undefined || value === null ? createId(fallbackPrefix) : validateId(value, field);
}

function enumValue(value, field, allowed, defaultValue) {
    const result = value === undefined || value === null ? defaultValue : text(value, field, { required: true });
    if (!allowed.includes(result)) throw new ContractError('INVALID', `${field} must be one of: ${allowed.join(', ')}.`, { path: field, value });
    return result;
}

function source(value, field = 'source') {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return text(value, field, { required: true, max: 256 });
    return record(value, field);
}

function common(input, prefix) {
    ensureRecord(input, prefix);
    return { id: id(input.id, 'id', prefix), metadata: record(input.metadata, 'metadata') };
}

export function validateObservation(input = {}) {
    ensureRecord(input, 'observation');
    const result = {
        ...common(input, 'observation'),
        kind: text(input.kind ?? input.type, 'kind', { required: true }),
        subjectId: input.subjectId === undefined || input.subjectId === null ? null : validateId(input.subjectId, 'subjectId'),
        value: copy(input.value),
        source: source(input.source),
        observedAt: timestamp(input.observedAt ?? input.at, 'observedAt'),
        confidence: confidence(input.confidence, 'confidence', null),
    };
    if (result.value === undefined) result.value = null;
    return result;
}
export const createObservation = validateObservation;
export const assertObservation = validateObservation;
export const isObservation = value => isContract(value, validateObservation);

export function validateBelief(input = {}) {
    ensureRecord(input, 'belief');
    const result = {
        ...common(input, 'belief'),
        proposition: text(input.proposition ?? input.claim, 'proposition', { required: true }),
        subjectId: input.subjectId === undefined || input.subjectId === null ? null : validateId(input.subjectId, 'subjectId'),
        confidence: confidence(input.confidence, 'confidence', 0.5),
        status: enumValue(input.status, 'status', statuses.belief, 'active'),
        observationIds: list(input.observationIds ?? input.sourceObservationIds, 'observationIds', { item: (v, field) => validateId(v, field), unique: true }),
        updatedAt: timestamp(input.updatedAt, 'updatedAt'),
    };
    return result;
}
export const createBelief = validateBelief;
export const assertBelief = validateBelief;
export const isBelief = value => isContract(value, validateBelief);

export function validateDecision(input = {}) {
    ensureRecord(input, 'decision');
    const choice = input.choice ?? input.option ?? input.action;
    return {
        ...common(input, 'decision'),
        intentId: input.intentId === undefined || input.intentId === null ? null : validateId(input.intentId, 'intentId'),
        choice: copy(choice),
        rationale: optionalText(input.rationale, 'rationale', { max: 4096 }),
        confidence: confidence(input.confidence, 'confidence', null),
        status: enumValue(input.status, 'status', statuses.decision, 'proposed'),
        evidenceIds: list(input.evidenceIds, 'evidenceIds', { item: (v, field) => validateId(v, field), unique: true }),
        decidedAt: timestamp(input.decidedAt, 'decidedAt'),
    };
}
export const createDecision = validateDecision;
export const assertDecision = validateDecision;
export const isDecision = value => isContract(value, validateDecision);

export function validateIntent(input = {}) {
    ensureRecord(input, 'intent');
    return {
        ...common(input, 'intent'),
        goal: text(input.goal ?? input.objective, 'goal', { required: true, max: 4096 }),
        priority: finiteNumber(input.priority, 'priority', { integer: true, defaultValue: 0 }),
        constraints: list(input.constraints, 'constraints'),
        status: enumValue(input.status, 'status', statuses.intent, 'pending'),
        createdAt: timestamp(input.createdAt, 'createdAt'),
        deadlineAt: timestamp(input.deadlineAt, 'deadlineAt'),
    };
}
export const createIntent = validateIntent;
export const assertIntent = validateIntent;
export const isIntent = value => isContract(value, validateIntent);

export function validatePlan(input = {}) {
    ensureRecord(input, 'plan');
    const taskIds = list(input.taskIds ?? input.tasks, 'taskIds', { item: (v, field) => {
        if (typeof v === 'string') return validateId(v, field);
        ensureRecord(v, field);
        return validateId(v.id, `${field}.id`);
    }});
    return {
        ...common(input, 'plan'),
        intentId: input.intentId === undefined || input.intentId === null ? null : validateId(input.intentId, 'intentId'),
        objective: optionalText(input.objective, 'objective', { max: 4096 }),
        taskIds,
        steps: list(input.steps, 'steps'),
        status: enumValue(input.status, 'status', statuses.plan, 'draft'),
        version: finiteNumber(input.version, 'version', { integer: true, min: 1, defaultValue: 1 }),
    };
}
export const createPlan = validatePlan;
export const assertPlan = validatePlan;
export const isPlan = value => isContract(value, validatePlan);

export function validateTask(input = {}) {
    ensureRecord(input, 'task');
    return {
        ...common(input, 'task'),
        objective: text(input.objective ?? input.goal, 'objective', { required: true, max: 4096 }),
        description: optionalText(input.description, 'description', { max: 4096 }),
        dependencies: list(input.dependencies, 'dependencies', { item: (v, field) => validateId(v, field), unique: true }),
        acceptance: list(input.acceptance, 'acceptance'),
        priority: finiteNumber(input.priority, 'priority', { integer: true, defaultValue: 0 }),
        state: enumValue(input.state ?? input.status, 'state', statuses.task, 'draft'),
        attempts: finiteNumber(input.attempts, 'attempts', { integer: true, min: 0, defaultValue: 0 }),
        maxAttempts: finiteNumber(input.maxAttempts, 'maxAttempts', { integer: true, min: 1, defaultValue: 3 }),
        deadlineAt: timestamp(input.deadlineAt, 'deadlineAt'),
        assignee: input.assignee === undefined || input.assignee === null ? null : validateId(input.assignee, 'assignee'),
    };
}
export const createTask = validateTask;
export const assertTask = validateTask;
export const isTask = value => isContract(value, validateTask);

export function validateAction(input = {}) {
    ensureRecord(input, 'action');
    return {
        ...common(input, 'action'),
        taskId: input.taskId === undefined || input.taskId === null ? null : validateId(input.taskId, 'taskId'),
        kind: text(input.kind ?? input.type, 'kind', { required: true }),
        input: copy(input.input ?? input.params ?? {}),
        status: enumValue(input.status, 'status', statuses.action, 'pending'),
        startedAt: timestamp(input.startedAt, 'startedAt'),
        endedAt: timestamp(input.endedAt, 'endedAt'),
        result: copy(input.result),
        error: optionalText(input.error, 'error', { max: 4096 }),
    };
}
export const createAction = validateAction;
export const assertAction = validateAction;
export const isAction = value => isContract(value, validateAction);

export function validateEvidence(input = {}) {
    ensureRecord(input, 'evidence');
    return {
        ...common(input, 'evidence'),
        type: text(input.type ?? input.kind, 'type', { required: true }),
        subjectId: input.subjectId === undefined || input.subjectId === null ? null : validateId(input.subjectId, 'subjectId'),
        data: record(input.data ?? input.value, 'data'),
        source: source(input.source),
        observedAt: timestamp(input.observedAt ?? input.at, 'observedAt'),
        confidence: confidence(input.confidence, 'confidence', 1),
    };
}
export const createEvidence = validateEvidence;
export const assertEvidence = validateEvidence;
export const isEvidence = value => isContract(value, validateEvidence);

export function validateVerification(input = {}) {
    ensureRecord(input, 'verification');
    const hasVerificationSignal = input.status !== undefined
        || input.criteria !== undefined
        || input.evidenceIds !== undefined
        || input.checkedAt !== undefined;
    if (!hasVerificationSignal) {
        throw new ContractError('REQUIRED', 'verification needs status, criteria, evidenceIds, or checkedAt.', { path: 'verification' });
    }
    return {
        ...common(input, 'verification'),
        targetId: validateId(input.targetId ?? input.taskId, 'targetId'),
        status: enumValue(input.status, 'status', statuses.verification, 'pending'),
        criteria: list(input.criteria, 'criteria'),
        evidenceIds: list(input.evidenceIds, 'evidenceIds', { item: (v, field) => validateId(v, field), unique: true }),
        checkedAt: timestamp(input.checkedAt, 'checkedAt'),
        details: record(input.details, 'details'),
    };
}
export const createVerification = validateVerification;
export const assertVerification = validateVerification;
export const isVerification = value => isContract(value, validateVerification);

export const CONTRACT_VALIDATORS = Object.freeze({
    Observation: validateObservation,
    Belief: validateBelief,
    Decision: validateDecision,
    Intent: validateIntent,
    Plan: validatePlan,
    Task: validateTask,
    Action: validateAction,
    Evidence: validateEvidence,
    Verification: validateVerification,
});

export const CONTRACT_FACTORIES = Object.freeze({
    Observation: createObservation,
    Belief: createBelief,
    Decision: createDecision,
    Intent: createIntent,
    Plan: createPlan,
    Task: createTask,
    Action: createAction,
    Evidence: createEvidence,
    Verification: createVerification,
});
