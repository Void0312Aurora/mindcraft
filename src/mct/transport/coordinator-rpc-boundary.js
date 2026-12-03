import {
    TransportHostError,
    clone,
    expectRecord,
    fail,
    stableId,
    text,
} from './common.js';

// These are protocol operations, not a second coordinator implementation.
export const AUTHORITY_COMMANDS = Object.freeze([
    'plan.create', 'plan.commit', 'plan.revise',
    'task.commit', 'task.claim', 'task.renew', 'task.release', 'task.start',
    'task.heartbeat', 'task.block', 'task.fail', 'task.retry', 'task.cancel', 'task.verify',
    'action.admit', 'action.started', 'action.result', 'action.cancel',
    'evidence.record', 'message.send', 'message.ack', 'goal.verify',
]);
export const AUTHORITY_QUERIES = Object.freeze([
    'coordinator.state', 'plan.get', 'plan.list', 'task.get', 'task.list',
    'message.inbox', 'events', 'command.status', 'goal.get', 'goal.list',
]);
const commands = new Set(AUTHORITY_COMMANDS);
const queries = new Set(AUTHORITY_QUERIES);
const identityFields = ['actor', 'actorId', 'agent', 'agentId', 'owner', 'creator', 'serviceId', 'roles'];

function boundIdentity(identity) {
    const actorId = stableId(identity?.actorId, 'identity.actorId');
    const roles = Array.isArray(identity?.roles) ? identity.roles.map(String) : [];
    const kind = identity?.kind === 'service' ? 'service' : 'agent';
    return { actorId, kind, roles, ...(kind === 'service' ? { serviceId: stableId(identity.serviceId, 'identity.serviceId') } : {}) };
}

/** A stateless, asynchronous protocol adapter over the injected authority port. */
export class CoordinatorRpcBoundary {
    constructor({ runId, authority } = {}) {
        this.runId = stableId(runId, 'runId');
        this.authority = authority;
        if (authority?.identity) throw new TypeError('Transport requires authority, not a fixed-identity LocalCoordinationPort.');
        if (typeof this.authority?.command !== 'function' || typeof this.authority?.query !== 'function') {
            throw new TypeError('An explicit Promise-based authority command/query port is required.');
        }
    }

    _assertRun(value) {
        if (value !== undefined && value !== null && value !== this.runId) {
            throw new TransportHostError('CONFLICT', 'Request belongs to another run.', { expectedRunId: this.runId, actualRunId: value });
        }
    }

    normalize(request = {}) {
        expectRecord(request, 'request');
        const type = text(request.type ?? request.method);
        if (request.type !== undefined && request.method !== undefined && request.type !== request.method) throw new TransportHostError('INVALID_INPUT', 'type and method must identify the same operation.');
        if (!commands.has(type) && !queries.has(type)) throw new TransportHostError('INVALID_INPUT', `Unknown authority operation ${type || '(empty)'}.`, { type });
        if (request.query === true && !queries.has(type)) throw new TransportHostError('READ_ONLY_QUERY_REQUIRED', 'A query envelope may only invoke read operations.');
        const params = expectRecord(request.params ?? {}, 'params');
        const rawRef = expectRecord(request.ref ?? {}, 'ref');
        const payload = clone(expectRecord(request.payload ?? request.input ?? params, 'payload'));
        for (const run of [request.runId, rawRef.runId, params.runId, payload.runId]) this._assertRun(run);
        const planId = rawRef.planId ?? params.planId ?? payload.planId ?? request.planId ?? (type === 'plan.create' ? payload.id : undefined);
        const taskId = rawRef.taskId ?? params.taskId ?? payload.taskId ?? request.taskId;
        const goalId = rawRef.goalId ?? params.goalId ?? payload.goalId ?? request.goalId;
        const ref = { runId: this.runId };
        if (planId !== undefined && planId !== null) ref.planId = stableId(planId, 'ref.planId');
        if (taskId !== undefined && taskId !== null) ref.taskId = stableId(taskId, 'ref.taskId');
        if (goalId !== undefined && goalId !== null) ref.goalId = stableId(goalId, 'ref.goalId');
        for (const field of ['planId', 'taskId', 'goalId']) {
            const supplied = [rawRef[field], params[field], payload[field], request[field]].filter(value => value !== undefined && value !== null);
            if (new Set(supplied).size > 1) throw new TransportHostError('INVALID_INPUT', `Conflicting ${field} references.`, { field });
        }
        if (type === 'plan.create' && payload.id !== undefined && payload.id !== ref.planId) throw new TransportHostError('INVALID_INPUT', 'Plan id and ref.planId differ.');
        const taskOperation = (type.startsWith('task.') && type !== 'task.list') || type.startsWith('action.');
        const planOperation = type.startsWith('plan.') && type !== 'plan.list';
        if ((taskOperation || type === 'evidence.record') && (!ref.planId || !ref.taskId)) {
            throw new TransportHostError('INVALID_INPUT', 'A full TaskRef containing runId, planId and taskId is required.', { field: 'ref' });
        }
        if (planOperation && !ref.planId) throw new TransportHostError('INVALID_INPUT', 'Plan operations require ref.planId.', { field: 'ref.planId' });
        if (type.startsWith('goal.') && type !== 'goal.list' && !ref.goalId) throw new TransportHostError('INVALID_INPUT', 'Goal operations require ref.goalId.', { field: 'ref.goalId' });
        if (type.startsWith('goal.') && (ref.planId || ref.taskId)) throw new TransportHostError('INVALID_INPUT', 'Goal operations use GoalRef only, without planId or taskId.', { field: 'ref' });
        const revisions = [request.expectedRevision, params.expectedRevision, payload.expectedRevision].filter(value => value !== undefined);
        if (new Set(revisions).size > 1) throw new TransportHostError('INVALID_INPUT', 'Conflicting expectedRevision values.');
        const expectedRevision = revisions[0];
        for (const field of ['runId', 'planId', 'taskId', 'goalId', 'expectedRevision', ...identityFields]) delete payload[field];
        if (type === 'plan.create' || type === 'plan.revise') {
            if (ref.goalId) payload.goalId = ref.goalId;
        }
        if (type === 'goal.verify' && Object.keys(payload).length) throw new TransportHostError('INVALID_INPUT', 'goal.verify requests the immutable root contract; payload must be empty.');
        const filter = clone(expectRecord(request.filter ?? payload, 'filter'));
        this._assertRun(filter.runId);
        delete filter.runId;
        if (ref.goalId) {
            if (filter.goalId !== undefined && filter.goalId !== ref.goalId) throw new TransportHostError('INVALID_INPUT', 'Goal filter and ref.goalId differ.');
            if (['goal.list', 'plan.list', 'task.list'].includes(type)) filter.goalId = ref.goalId;
        }
        if (type === 'task.list' && ref.planId) {
            if (filter.planId !== undefined && filter.planId !== ref.planId) throw new TransportHostError('INVALID_INPUT', 'Task filter and ref.planId differ.');
            filter.planId = ref.planId;
        }
        for (const field of identityFields) delete filter[field];
        const commandId = request.commandId ?? request.requestId;
        if (request.commandId !== undefined && request.requestId !== undefined && request.commandId !== request.requestId) {
            throw new TransportHostError('INVALID_INPUT', 'commandId and requestId must identify the same command.');
        }
        return { type, ref, expectedRevision, payload, filter, commandId, query: queries.has(type) };
    }

    async call(request = {}, { identity = null } = {}) {
        const requestId = request?.commandId ?? request?.requestId ?? null;
        try {
            const operation = this.normalize(request);
            const actor = boundIdentity(identity);
            if (operation.query) return await this.authority.query({ type: operation.type, ref: operation.ref, filter: operation.filter }, actor);
            const commandId = stableId(operation.commandId, 'commandId');
            // Idempotency, revisions, leases and verdicts belong solely to authority.
            return await this.authority.command({ commandId, type: operation.type, ref: operation.ref, expectedRevision: operation.expectedRevision, payload: operation.payload }, actor);
        } catch (error) {
            const result = fail(error, { requestId, runId: this.runId });
            result.meta.commandId = requestId;
            return result;
        }
    }

    async handle(request = {}, context = {}) { return await this.call(request, context); }
}

export default CoordinatorRpcBoundary;
