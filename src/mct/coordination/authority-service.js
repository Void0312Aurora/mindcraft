import { CollaborationRuntime } from '../collaboration/index.js';
import { EvidenceStore, VerificationPolicy } from '../verification/index.js';
import { createId } from '../core/ids.js';
import { taskRef, taskRefKey } from './task-ref.js';
import { RootGoalRegistry, PredicateRegistry, normalizeCriteria, evaluateCriteria } from '../goals/index.js';

const clone = value => value === undefined ? undefined : structuredClone(value);
const issue = (code, message, details = {}) => Object.assign(new Error(message), { code, ...details });
const stable = value => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
    return value;
};
const fingerprint = value => JSON.stringify(stable(value));

/** One run, one writable coordination graph and one evidence/verification chain.
 * All model-facing callers use command/query. World-producer capabilities are
 * issued only by the composition root and never accepted from a wire payload.
 */
export class CoordinationAuthorityService {
    #verificationAuthority = Object.freeze({});
    #producers = new WeakMap();
    #verifiers = new Map();
    constructor({ runId, members = [], now = () => Date.now(), evidenceStore = null, verificationPolicy = null } = {}) {
        if (typeof runId !== 'string' || !runId) throw new TypeError('authority.runId is required.');
        this.runId = runId;
        this.now = now;
        this.collaboration = new CollaborationRuntime({ now, members, verificationAuthority: this.#verificationAuthority });
        this.evidenceStore = evidenceStore ?? new EvidenceStore();
        this.verificationPolicy = verificationPolicy ?? new VerificationPolicy({ now });
        this.receipts = new Map();
        this.verifications = new Map();
        this.actions = new Map();
        this.bodySlots = new Map();
        this.drainProbes = new Map();
        this.bodyEpochs = new Map();
        this.worldReaders = new Map();
        this.agentEndpoints = new Map();
        this.messages = new Map();
        this.messageSequence = 0;
        this.listeners = new Set();
        this.events = [];
        this.serial = Promise.resolve();
        this.kernelCursor = 0;
        this.goals = new RootGoalRegistry({
            runId,
            now,
            evidenceStore: this.evidenceStore,
            readWorld: async request => {
                const reader = this.worldReaders.get(request.agentId);
                if (!reader) throw issue('WORLD_READER_UNAVAILABLE', `No independent world reader is registered for ${request.agentId}.`);
                return reader(request);
            },
            serialize: operation => this._serialized(operation),
            captureGuard: input => this._captureGoalGuard(input),
            assertGuard: input => this._assertGoalGuard(input),
            publish: (type, payload) => this._publish(type, payload),
        });
    }
    retainLeaseClock({ intervalMs = 250 } = {}) {
        this.clockOwners = (this.clockOwners ?? 0) + 1;
        if (!this.leaseClock) {
            this.leaseClock = setInterval(() => { void this.sweepExpired().catch(error => this._publish('coordination.clock_failed', { code: error.code ?? 'CLOCK_FAILED' })); }, intervalMs);
            this.leaseClock.unref?.();
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (--this.clockOwners === 0) { clearInterval(this.leaseClock); this.leaseClock = null; }
        };
    }
    sweepExpired() { return this._serialized(() => { this.collaboration.snapshot(); this._sync(); }); }
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    _publish(type, payload = {}) {
        const event = { id: `${this.runId}:coordination:${this.events.length + 1}`, runId: this.runId, sequence: this.events.length + 1, type, source: 'mct.coordination-authority', at: this.now(), payload: clone(payload) };
        this.events.push(event);
        for (const listener of this.listeners) { try { listener(clone(event)); } catch { /* observers never mutate authority */ } }
        return event;
    }
    _sync() {
        const events = this.collaboration.eventLog();
        const pending = events.slice(this.kernelCursor);
        this.kernelCursor = events.length;
        for (const event of pending) {
            this._publish(`collaboration.${event.type}`, event.payload);
            if (!['task_lease.expired', 'task_lease.released', 'task.cancelled', 'task.blocked', 'task.failed', 'plan.cancelled'].includes(event.type)) continue;
            for (const action of this.actions.values()) {
                if (action.taskRef.planId !== event.payload.planId || event.payload.taskId && action.taskRef.taskId !== event.payload.taskId || ['completed', 'cancelled'].includes(action.status)) continue;
                if (event.payload.leaseId && action.leaseId !== event.payload.leaseId) continue;
                action.cancelRequested = true;
                action.status = this._actionDrained(action) ? 'cancelled' : 'draining';
                if (action.status === 'cancelled') this._releaseBodySlot(action);
                try {
                    const endpoint = this.agentEndpoints.get(action.agentId);
                    const input = { actionId: action.actionId, intentId: action.intentId, taskRef: action.taskRef, reason: event.type };
                    const cancelling = [endpoint?.revoke?.(input), action.startedAt !== undefined ? endpoint?.cancel?.(input) : null];
                    Promise.all(cancelling).catch(error => this._publish('action.cancel_failed', { actionId: action.actionId, code: error.code ?? 'CANCEL_FAILED' }));
                } catch (error) { this._publish('action.cancel_failed', { actionId: action.actionId, code: error.code ?? 'CANCEL_FAILED' }); }
            }
        }
    }
    _serialized(operation) {
        const result = this.serial.then(operation);
        this.serial = result.catch(() => {});
        return result;
    }
    _captureGoalGuard({ participants = [] } = {}) {
        const participantSet = new Set(participants);
        for (const agentId of participantSet) {
            const slot = this.bodySlots.get(agentId);
            if (slot && (slot.status === 'running' || !this._actionDrained(slot))) throw issue('SDK_DRAINING', 'Current world verification requires idle, drained participant bodies.');
        }
        const plans = this.collaboration.listPlans().filter(plan => plan.goalId && plan.members.some(member => participantSet.has(member))).map(plan => ({
            planId: plan.id, goalId: plan.goalId, revision: plan.revision,
            tasks: plan.tasks.map(task => ({ taskId: task.id, revision: task.revision, specRevision: task.specRevision, lease: task.lease ? { id: task.lease.id, fence: task.lease.fence } : null })),
        }));
        return { bodyEpochs: Object.fromEntries([...participantSet].map(agentId => [agentId, this.bodyEpochs.get(agentId) ?? 0])), plans };
    }
    _assertGoalGuard(snapshot) {
        let current;
        try { current = this._captureGoalGuard({ participants: Object.keys(snapshot?.bodyEpochs ?? {}) }); }
        catch (cause) { throw issue('STALE_GOAL_VERIFICATION', 'Participant body changed while reading world evidence.', { cause: cause.code }); }
        if (fingerprint(current) !== fingerprint(snapshot)) throw issue('STALE_GOAL_VERIFICATION', 'Agent bodies or goal task definitions changed during root verification.');
        return true;
    }
    openGoal(contract) {
        const participants = contract?.participants;
        if (!Array.isArray(participants) || participants.some(agentId => !this.collaboration.listMembers().some(member => member.id === agentId))) throw issue('GOAL_PARTICIPANTS_INVALID', 'Root goal participants must be registered run members.');
        return this.goals.open(contract);
    }
    getGoal(goalId) { return this.goals.get(goalId); }
    listGoals() { return this.goals.list(); }
    _actor(identity, { read = false } = {}) {
        const actor = identity?.actorId;
        if (typeof actor !== 'string' || !actor) throw issue('IDENTITY_REQUIRED', 'A host-bound identity is required.');
        if (identity.roles?.includes('verifier') && identity.serviceId) return actor;
        if (read && identity.roles?.some(role => ['observer', 'admin', 'supervisor'].includes(role))) return actor;
        if (!this.collaboration.listMembers().some(member => member.id === actor)) throw issue('NOT_MEMBER', 'Actor is not a member of this run.');
        return actor;
    }
    _ref(input, taskRequired = true) { return taskRef(input, this.runId, { taskRequired }); }
    _task(ref) { return this.collaboration.getTask(ref.taskId, { planId: ref.planId }); }
    _memberOf(ref, actor) {
        const plan = this.collaboration.getPlan(ref.planId);
        if (!plan.members.includes(actor)) throw issue('NOT_PLAN_MEMBER', 'Actor is not a plan member.');
        return plan;
    }
    _ok(value, commandId = null) { return { ok: true, value: clone(value), meta: { runId: this.runId, commandId, sequence: this.events.length, revision: value?.revision ?? value?.task?.revision ?? null } }; }
    _error(error, commandId = null) {
        return { ok: false, error: { code: error.code ?? 'COORDINATION_ERROR', message: error.message ?? String(error), ...(error.result ? { result: clone(error.result) } : {}), ...(error.field ? { field: error.field } : {}), ...(error.expectedRevision !== undefined ? { expectedRevision: error.expectedRevision, actualRevision: error.actualRevision } : {}) }, meta: { runId: this.runId, commandId, sequence: this.events.length } };
    }
    command(request = {}, identity = {}, { signal = null } = {}) {
        let actor, key, signature;
        try {
            request = clone(request);
            identity = { ...identity, roles: [...(identity.roles ?? [])] };
            actor = this._actor(identity);
            if (!request.commandId || !request.type) throw issue('INVALID_COMMAND', 'commandId and type are required.');
            if (request.type === 'message.send' || request.type === 'message.ack') request.ref = request.ref ?? { runId: this.runId };
            const linkedGoalId = this._goalId(request);
            if (linkedGoalId && request.type !== 'message.send' && request.type !== 'message.ack') request.ref = { runId: this.runId, ...request.ref, goalId: linkedGoalId };
            if (request.runId && request.runId !== this.runId || request.ref?.runId && request.ref.runId !== this.runId) throw issue('RUN_MISMATCH', 'Command belongs to another run.');
            key = JSON.stringify([actor, request.commandId]);
            signature = fingerprint({ type: request.type, ref: request.ref, payload: request.payload, expectedRevision: request.expectedRevision });
            const old = this.receipts.get(key);
            if (old) return old.signature === signature ? old.promise.then(clone) : Promise.resolve(this._error(issue('COMMAND_ID_CONFLICT', 'A command ID was reused with different content.'), request.commandId));
        } catch (error) { return Promise.resolve(this._error(error, request.commandId)); }
        // Install pending receipt before any await; concurrent duplicate delivery
        // shares the same operation rather than starting a second side effect.
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        this.receipts.set(key, { signature, promise, state: 'pending', type: request.type });
        const operation = request.type === 'task.verify'
            ? this._verify(request, identity)
            : request.type === 'goal.verify'
                ? this._verifyGoal(request, identity, { signal })
                : request.type === 'action.started'
                    ? this._startWithConditions(request, identity)
                    : this._serialized(() => this._execute(request, identity));
        Promise.resolve(operation).then(value => {
            this._sync();
            const result = this._ok(value, request.commandId);
            Object.assign(this.receipts.get(key), { state: 'completed', result });
            resolve(result);
        }, error => {
            this._sync();
            const result = this._error(error, request.commandId);
            Object.assign(this.receipts.get(key), { state: 'completed', result });
            resolve(result);
        });
        return promise.then(clone);
    }
    _normalizeGoalTasks(tasks, participants, defaultSubject) {
        if (!Array.isArray(tasks)) throw issue('INVALID_INPUT', 'Goal-linked plan tasks must be an array.');
        return tasks.map((spec, index) => {
            if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw issue('INVALID_INPUT', `tasks[${index}] must be an object.`);
            const result = { ...spec };
            for (const field of ['acceptance', 'preconditions', 'holds']) {
                if (result[field] === undefined) continue;
                if (!Array.isArray(result[field])) throw issue('INVALID_INPUT', `${field} must be an array.`);
                result[field] = normalizeCriteria(result[field], { participants, defaultSubject: result.assignee ?? defaultSubject, prefix: `${spec.id ?? index}:${field}` });
            }
            if (result.acceptance === undefined) result.acceptance = [];
            return result;
        });
    }
    _goalTaskCriteria(task, plan, actor) {
        return normalizeCriteria(task.acceptance ?? [], { participants: plan.members, defaultSubject: task.assignee ?? actor, prefix: `${task.id}:acceptance` });
    }
    _goalId(request = {}) {
        const values = [request.ref?.goalId, request.goalId, request.payload?.goalId].filter(value => value !== undefined && value !== null);
        if (new Set(values.map(String)).size > 1) throw issue('GOAL_REF_CONFLICT', 'Goal references conflict.');
        return values.length ? String(values[0]) : null;
    }
    _assertPlanGoal(planId, goalId) {
        if (!goalId) return null;
        const plan = this.collaboration.getPlan(planId);
        if (plan.goalId !== goalId) throw issue('GOAL_BINDING_MISMATCH', 'Plan is bound to another root goal.');
        return plan;
    }
    async _verifyGoal(request, identity, { signal = null } = {}) {
        const actor = this._actor(identity), goalId = this._goalId(request);
        if (!goalId) throw issue('GOAL_ID_REQUIRED', 'goalId is required.');
        if (request.ref?.planId || request.ref?.taskId) throw issue('INVALID_GOAL_REF', 'Root verification uses only runId and goalId.');
        const goal = this.goals.get(goalId);
        if (!goal?.contract.participants.includes(actor)) throw issue('FORBIDDEN', 'Actor is not a root goal participant.');
        const payload = request.payload ?? {};
        if (Object.keys(payload).length) throw issue('INVALID_GOAL_VERIFICATION', 'goal.verify accepts no verdict or evidence payload.');
        return this.goals.verify({ goalId, actorId: actor, signal });
    }
    async query(request = {}, identity = {}) {
        try {
            const actor = this._actor(identity, { read: true });
            if (request.runId && request.runId !== this.runId || request.ref?.runId && request.ref.runId !== this.runId) throw issue('RUN_MISMATCH', 'Query belongs to another run.');
            await this.serial;
            const filter = request.filter ?? {};
            const goalId = this._goalId(request) ?? filter.goalId ?? null;
            if (goalId && request.ref?.planId) this._assertPlanGoal(request.ref.planId, goalId);
            if (request.type.startsWith('goal.') && (request.ref?.planId || request.ref?.taskId)) throw issue('INVALID_GOAL_REF', 'Goal queries use GoalRef, without planId or taskId.');
            let value;
            switch (request.type) {
            case 'coordinator.state': value = this.snapshot(); break;
            case 'goal.get': value = this.goals.get(this._goalId(request) ?? this._goalId({ ref: request.ref })); if (!value) throw issue('GOAL_NOT_FOUND', 'The root goal is not open.'); break;
            case 'goal.list': value = this.goals.list(); break;
            case 'plan.get': value = this.collaboration.getPlan(this._ref(request.ref, false).planId); break;
            case 'plan.list': value = this.collaboration.listPlans(filter).filter(plan => !goalId || plan.goalId === goalId); break;
            case 'task.get': value = this._task(this._ref(request.ref)); break;
            case 'task.list': value = this.collaboration.listTasks(filter).filter(task => !goalId || this.collaboration.getPlan(task.planId).goalId === goalId); break;
            case 'events': value = this.events.filter(event => event.sequence > (filter.afterSequence ?? 0)).slice(0, Math.min(filter.limit ?? 256, 1024)).map(clone); break;
            case 'message.inbox': value = this._inbox(actor, filter); break;
            case 'command.status': {
                const receipt = this.receipts.get(JSON.stringify([actor, filter.commandId]));
                value = receipt ? { state: receipt.state, result: receipt.result ?? null } : { state: 'not_found' };
                break;
            }
            default: throw issue('UNKNOWN_QUERY', `Unknown coordination query: ${request.type}`);
            }
            return this._ok(value);
        } catch (error) { return this._error(error); }
    }
    _execute(request, identity) {
        const actor = this._actor(identity), payload = request.payload ?? {}, type = request.type;
        let goalId = this._goalId(request);
        if (!goalId && type !== 'plan.create' && (request.ref?.planId ?? payload.planId)) goalId = this.collaboration.getPlan(request.ref?.planId ?? payload.planId).goalId;
        if (type === 'message.send') return this._sendMessage(actor, payload.message ?? payload);
        if (type === 'message.ack') return this._ackMessage(actor, payload);
        if (type === 'plan.create' && goalId) {
            const goal = this.goals.get(goalId);
            if (!goal) throw issue('GOAL_NOT_FOUND', 'The root goal is not open.');
            const members = payload.members ?? goal.contract.participants;
            if (!Array.isArray(members) || members.some(member => !goal.contract.participants.includes(member))) throw issue('GOAL_PARTICIPANTS_MISMATCH', 'Plan members must belong to the root goal.');
            payload.tasks = this._normalizeGoalTasks(payload.tasks ?? [], goal.contract.participants, actor);
        }
        if (type === 'plan.revise') {
            const planId = request.ref?.planId ?? payload.planId;
            for (const action of this.actions.values()) if (action.taskRef.planId === planId && action.startedAt !== undefined && !this._actionDrained(action)) throw issue('SDK_DRAINING', 'Plan revision requires all previous SDK operations to drain.');
        }
        if (type === 'plan.revise' && goalId) {
            const goal = this.goals.get(goalId);
            if (!goal) throw issue('GOAL_NOT_FOUND', 'The root goal is not open.');
            if (payload.members !== undefined && (!Array.isArray(payload.members) || payload.members.some(member => !goal.contract.participants.includes(member)))) throw issue('GOAL_PARTICIPANTS_MISMATCH', 'Revised plan members must belong to the immutable root goal.');
            if (payload.tasks !== undefined) payload.tasks = this._normalizeGoalTasks(payload.tasks, goal.contract.participants, actor);
        }
        const ref = this._ref(request.ref ?? { runId: this.runId, planId: payload.id ?? payload.planId }, type !== 'plan.create' && !type.startsWith('plan.'));
        if (goalId && type !== 'plan.create') this._assertPlanGoal(ref.planId, goalId);
        const options = { ...payload, planId: ref.planId, ...(ref.taskId ? { taskId: ref.taskId } : {}), expectedRevision: request.expectedRevision, actor, owner: actor };
        if (type === 'plan.create') {
            if (payload.creator && payload.creator !== actor) throw issue('ACTOR_MISMATCH', 'Plan creator is bound to the session.');
            const value = this.collaboration.createPlan({ ...payload, id: ref.planId, creator: actor, ...(goalId ? { goalId } : {}) });
            this._sync(); return value;
        }
        if (!identity.roles?.includes('verifier')) this._memberOf(ref, actor);
        let value;
        switch (type) {
        case 'plan.commit': value = this.collaboration.commitPlan(options); break;
        case 'plan.revise': value = this.collaboration.revisePlan(options); break;
        case 'task.commit': value = this.collaboration.commitTask(options); break;
        case 'task.claim': value = this.collaboration.acquireTaskLease(options); break;
        case 'task.renew': value = this.collaboration.renewTaskLease(options); break;
        case 'task.release': value = this.collaboration.releaseTaskLease(options); break;
        case 'task.start': value = this.collaboration.startTask(options); break;
        case 'task.heartbeat': value = this.collaboration.renewTaskLease(options); break;
        case 'task.block': value = this.collaboration.blockTask(options); break;
        case 'task.fail': value = this.collaboration.failTask(options); break;
        case 'task.retry': value = this.collaboration.retryTask(options); break;
        case 'task.cancel': value = this.collaboration.cancelTask(options); break;
        case 'evidence.record': value = this._recordEvidence(ref, payload.evidence ?? [], identity); break;
        case 'action.admit': value = this._admitAction(ref, options); break;
        case 'action.started': value = this._startAction(ref, options); break;
        case 'action.result': value = this._finishAction(ref, options); break;
        case 'action.cancel': value = this._cancelAction(ref, options); break;
        default: throw issue('UNKNOWN_COMMAND', `Unknown coordination command: ${type}`);
        }
        this._sync(); return value;
    }
    registerAgentEndpoint({ agentId, isDrained = () => true, cancel = null, revoke = null } = {}) {
        if (!this.collaboration.listMembers().some(member => member.id === agentId)) throw issue('NOT_MEMBER', 'Endpoint is not a run member.');
        if (this.agentEndpoints.has(agentId)) throw issue('ENDPOINT_EXISTS', 'An agent endpoint is already registered.');
        const endpoint = { isDrained, cancel, revoke };
        this.agentEndpoints.set(agentId, endpoint);
        this.bodyEpochs.set(agentId, (this.bodyEpochs.get(agentId) ?? 0) + 1);
        return () => {
            if (this.agentEndpoints.get(agentId) !== endpoint) return false;
            this.agentEndpoints.delete(agentId);
            this.bodyEpochs.set(agentId, (this.bodyEpochs.get(agentId) ?? 0) + 1);
            return true;
        };
    }
    registerWorldReader({ agentId, reader, source = 'world_adapter' } = {}) {
        if (typeof reader !== 'function') throw new TypeError('World reader callback is required.');
        if (!this.collaboration.listMembers().some(member => member.id === agentId)) throw issue('NOT_MEMBER', 'World reader is not a run member.');
        if (this.worldReaders.has(agentId)) throw issue('WORLD_READER_EXISTS', 'An agent world reader is already registered.');
        const capability = Object.freeze({});
        this.#producers.set(capability, { agentIds: [agentId], source });
        this.worldReaders.set(agentId, reader);
        this.bodyEpochs.set(agentId, (this.bodyEpochs.get(agentId) ?? 0) + 1);
        let closed = false;
        return Object.freeze({
            read: request => { if (closed || this.worldReaders.get(agentId) !== reader) throw issue('WORLD_READER_CLOSED', 'This world reader session is closed.'); return reader(request); },
            record: ({ ref, evidence, commandId = createId('world-record') }) => { if (closed) throw issue('WORLD_READER_CLOSED', 'This world reader session is closed.'); return this.command({ commandId, type: 'evidence.record', ref, payload: { evidence } }, { actorId: agentId, roles: ['agent'], capability }); },
            close: () => {
                if (closed) return false;
                closed = true; this.#producers.delete(capability);
                if (this.worldReaders.get(agentId) === reader) {
                    this.worldReaders.delete(agentId);
                    this.bodyEpochs.set(agentId, (this.bodyEpochs.get(agentId) ?? 0) + 1);
                }
                return true;
            },
        });
    }
    registerVerifier({ serviceId, agentIds, source = 'external_verifier' } = {}) {
        if (!serviceId || !Array.isArray(agentIds) || !agentIds.length) throw new TypeError('Verifier service and explicit agent scope are required.');
        for (const id of agentIds) if (!this.collaboration.listMembers().some(member => member.id === id)) throw issue('NOT_MEMBER', 'Verifier scope references another run member.');
        this.#verifiers.set(serviceId, { agentIds: [...agentIds], source });
    }
    _producer(identity) {
        if (identity.capability && this.#producers.has(identity.capability)) return this.#producers.get(identity.capability);
        if (identity.serviceId) {
            if (!identity.roles?.includes('verifier')) throw issue('VERIFIER_ROLE_REQUIRED', 'Evidence producer requires a verifier role.');
            const producer = this.#verifiers.get(identity.serviceId);
            if (!producer) throw issue('VERIFIER_UNREGISTERED', 'Evidence producer has no registered world scope.');
            return producer;
        }
        return null;
    }
    _prepareEvidence(ref, evidence, identity) {
        if (!Array.isArray(evidence) || !evidence.length) throw issue('EVIDENCE_REQUIRED', 'A non-empty evidence array is required.');
        const task = this._task(ref), producer = this._producer(identity);
        const currentPlanRevision = this.collaboration.getPlan(ref.planId).revision;
        const subject = producer && identity.observedAgentId ? identity.observedAgentId : task.lease?.owner ?? task.assignee ?? identity.actorId;
        if (producer && !producer.agentIds.includes(subject)) throw issue('EVIDENCE_SCOPE_MISMATCH', 'Producer does not observe this task subject.');
        const prepared = evidence.map(input => {
            for (const version of [input.specRevision, input.taskSpecRevision, input.metadata?.specRevision, input.metadata?.taskSpecRevision].filter(value => value !== undefined && value !== null)) if (version !== task.specRevision) throw issue('STALE_EVIDENCE', 'Evidence belongs to another task definition.');
            for (const version of [input.planRevision, input.metadata?.planRevision].filter(value => value !== undefined && value !== null)) if (version !== currentPlanRevision) throw issue('STALE_EVIDENCE', 'Evidence belongs to another plan revision.');
            if (input.runId && input.runId !== ref.runId) throw issue('RUN_MISMATCH', 'Evidence belongs to another run.');
            if (input.taskRef && taskRefKey(this._ref(input.taskRef)) !== taskRefKey(ref)) throw issue('TASK_REF_MISMATCH', 'Evidence belongs to another task.');
            const data = input.payload ?? input.data ?? input.value ?? {};
            if (data.taskId && data.taskId !== ref.taskId || data.task_id && data.task_id !== ref.taskId || data.planId && data.planId !== ref.planId) throw issue('TASK_REF_MISMATCH', 'Evidence task binding differs.');
            for (const alias of ['payload', 'data', 'value']) if (input[alias] !== undefined && fingerprint(input[alias]) !== fingerprint(data)) throw issue('EVIDENCE_ALIAS_CONFLICT', 'Evidence payload aliases conflict.');
            const canonical = { ...clone(data), taskId: ref.taskId, task_id: ref.taskId, planId: ref.planId, agentId: subject };
            const item = { ...clone(input), id: input.id ?? createId('evidence'), runId: ref.runId, planId: ref.planId, taskId: ref.taskId, taskRef: { ...ref }, taskSpecRevision: task.specRevision, specRevision: task.specRevision, planRevision: this.collaboration.getPlan(ref.planId).revision, subjectId: ref.taskId,
                payload: canonical, data: canonical, value: canonical,
                metadata: { ...clone(input.metadata ?? {}), taskRef: { ...ref }, planId: ref.planId, taskId: ref.taskId, agentId: subject, taskSpecRevision: task.specRevision, planRevision: this.collaboration.getPlan(ref.planId).revision },
                source: producer?.source ?? 'agent_report', kind: producer ? 'world_state' : (input.kind ?? input.type ?? 'reported'), observedAt: input.observedAt ?? this.now() };
            if (this.evidenceStore.get(item.id)) throw issue('DUPLICATE_EVIDENCE', 'Evidence ID already exists; reuse the original command receipt.');
            return item;
        });
        return prepared;
    }
    _recordEvidence(ref, evidence, identity) {
        const prepared = this._prepareEvidence(ref, evidence, identity);
        const producer = this._producer(identity);
        const recorded = producer ? this.evidenceStore.appendObservedMany(prepared) : this.evidenceStore.appendReportedMany(prepared);
        for (const item of recorded) this._publish('evidence.recorded', { evidence: item, taskRef: ref });
        return { evidence: recorded, complete: recorded.every(item => item.complete !== false) };
    }
    _validateLease(ref, payload, actor) {
        return this.collaboration.validateTaskLease({ planId: ref.planId, taskId: ref.taskId, owner: actor, leaseId: payload.leaseId, fence: payload.fence, expectedRevision: payload.expectedRevision });
    }
    _probeDrained(action) {
        const probe = this.drainProbes.get(action.actionId);
        try { return probe ? probe() === true : true; } catch { return false; }
    }
    _actionDrained(action) { return action.startedAt === undefined || this._probeDrained(action); }
    _drained(actor) {
        const slot = this.bodySlots.get(actor);
        if (slot) return this._actionDrained(slot);
        try { return this.agentEndpoints.get(actor)?.isDrained() !== false; } catch { return false; }
    }
    _releaseBodySlot(action) {
        if (this.bodySlots.get(action.agentId)?.actionId === action.actionId) this.bodySlots.delete(action.agentId);
    }
    _admitAction(ref, options) {
        this._validateLease(ref, options, options.owner);
        if (!Number.isSafeInteger(options.runtimeGeneration) || options.runtimeGeneration < 1) throw issue('RUNTIME_GENERATION_REQUIRED', 'A positive runtime generation is required.');
        if (!options.actionId || !options.intentId) throw issue('ACTION_BINDING_REQUIRED', 'actionId and intentId are required.');
        if (this.actions.has(options.actionId)) throw issue('DUPLICATE_ACTION', 'Action ID has already been admitted.');
        const pending = [...this.actions.values()].filter(action => action.agentId === options.owner && action.status === 'admitted').length;
        if (pending >= 32) throw issue('ACTION_QUEUE_FULL', 'Agent pending-action budget is exhausted.');
        const task = this._task(ref), plan = this.collaboration.getPlan(ref.planId);
        const action = { actionId: options.actionId, intentId: options.intentId, taskRef: { ...ref }, agentId: options.owner, leaseId: options.leaseId, fence: options.fence, taskSpecRevision: task.specRevision, planRevision: plan.revision, runtimeGeneration: options.runtimeGeneration, status: 'admitted', admittedAt: this.now() };
        this.actions.set(action.actionId, action);
        this.drainProbes.set(action.actionId, this.agentEndpoints.get(options.owner)?.isDrained ?? (() => true));
        this._publish('action.admitted', action); return action;
    }
    _boundAction(ref, options) {
        const action = this.actions.get(options.actionId);
        if (!action || action.agentId !== options.owner || taskRefKey(action.taskRef) !== taskRefKey(ref)) throw issue('ACTION_BINDING_MISMATCH', 'Action does not belong to this execution context.');
        if (action.fence !== options.fence || action.leaseId !== options.leaseId || action.runtimeGeneration !== options.runtimeGeneration) throw issue('STALE_ACTION', 'Action execution epoch is stale.');
        return action;
    }
    async _startWithConditions(request, identity) {
        const ref = this._ref(request.ref), actor = this._actor(identity);
        const options = { ...(request.payload ?? {}), planId: ref.planId, taskId: ref.taskId, owner: actor, actor };
        const snapshot = await this._serialized(() => {
            const plan = this._memberOf(ref, actor);
            this._assertPlanGoal(ref.planId, this._goalId(request) ?? plan.goalId);
            this._validateLease(ref, options, actor);
            const action = this._boundAction(ref, options), task = this._task(ref);
            if (action.status !== 'admitted') throw issue('ACTION_NOT_ADMITTED', 'Action is no longer admitted.');
            if (!plan.goalId) return { direct: true };
            const root = this.goals.get(plan.goalId);
            if (!root) throw issue('GOAL_NOT_FOUND', 'Task root is not open.');
            const heldTasks = this.collaboration.listPlans().filter(candidate => candidate.goalId === plan.goalId).flatMap(candidate => candidate.tasks).filter(candidate => candidate.status === 'verified');
            const declarations = [
                ...(task.preconditions ?? []).map((criterion, index) => ({ ...criterion, id: `${task.planId}:${task.id}:precondition:${criterion.id ?? index}` })),
                ...heldTasks.flatMap(candidate => [
                    ...(candidate.holds ?? []).map((criterion, index) => ({ ...criterion, id: `${candidate.planId}:${candidate.id}:hold:${criterion.id ?? index}` })),
                    ...(candidate.verificationMode === 'hold' ? candidate.acceptance ?? [] : []).map((criterion, index) => ({ ...criterion, id: `${candidate.planId}:${candidate.id}:acceptance:${criterion.id ?? index}` })),
                ]),
            ];
            const criteria = normalizeCriteria(declarations, { participants: root.contract.participants, defaultSubject: task.assignee ?? actor, prefix: `${task.id}:precondition` });
            if (!criteria.length) return { direct: true };
            const requests = new PredicateRegistry().requirements(criteria, { participants: root.contract.participants, defaultSubject: task.assignee ?? actor });
            const guard = this._captureGoalGuard({ participants: requests.map(item => item.agentId) });
            return { task, plan, criteria, requests, guard, participants: root.contract.participants, maxAgeMs: root.contract.maxAgeMs };
        });
        if (snapshot.direct) return this._serialized(() => this._startAction(ref, options));
        const sources = await Promise.all(snapshot.requests.map(async needed => {
            const reader = this.worldReaders.get(needed.agentId);
            if (!reader) throw issue('WORLD_READER_UNAVAILABLE', `No registered reader for ${needed.agentId}.`);
            const source = await reader({ ...needed, ...ref, taskRef: ref, agentId: needed.agentId, taskSpecRevision: snapshot.task.specRevision, planRevision: snapshot.plan.revision,
                scope: needed.requirements.includes('blocks') ? 'full' : 'self', requirements: [...new Set([...needed.requirements, 'dimension'])] });
            if (!source?.evidence?.length) throw issue('WORLD_EVIDENCE_INCOMPLETE', 'Action precondition world evidence is missing.');
            return { agentId: needed.agentId, source: clone(source) };
        }));
        return this._serialized(() => {
            this._assertGoalGuard(snapshot.guard);
            this._validateLease(ref, options, actor);
            const task = this._task(ref), plan = this.collaboration.getPlan(ref.planId);
            if (task.revision !== snapshot.task.revision || task.specRevision !== snapshot.task.specRevision || plan.revision !== snapshot.plan.revision) throw issue('STALE_PRECONDITION', 'Task changed while reading action preconditions.');
            const capability = Object.freeze({}); this.#producers.set(capability, { agentIds: snapshot.participants, source: 'world_adapter' });
            let prepared;
            try { prepared = sources.flatMap(({ agentId, source }) => this._prepareEvidence(ref, source.evidence.map(item => ({ ...item, complete: source.complete === true && item.complete === true })), { actorId: actor, capability, observedAgentId: agentId })); }
            finally { this.#producers.delete(capability); }
            const evidence = this.evidenceStore.appendObservedMany(prepared);
            const result = evaluateCriteria({ criteria: snapshot.criteria, participants: snapshot.participants, defaultSubject: task.assignee ?? actor, evidence, runId: this.runId, checkedAt: this.now(), maxAgeMs: snapshot.maxAgeMs, mode: 'precondition' });
            this._publish('action.preconditions_checked', { taskRef: ref, actionId: options.actionId, result });
            if (!result.verified) throw issue('PRECONDITION_FAILED', 'Fresh execution preconditions or delivery holds are not satisfied.', { result });
            return this._startAction(ref, options);
        });
    }
    _startAction(ref, options) {
        const action = this._boundAction(ref, options);
        if (action.status !== 'admitted') throw issue('ACTION_NOT_ADMITTED', 'Action is no longer admitted.');
        this._validateLease(ref, options, options.owner);
        const task = this._task(ref), plan = this.collaboration.getPlan(ref.planId);
        if (task.specRevision !== action.taskSpecRevision || plan.revision !== action.planRevision) throw issue('STALE_ACTION', 'Task definition changed before execution.');
        const previous = this.bodySlots.get(options.owner);
        if (previous && previous.actionId !== action.actionId) {
            if (['completed', 'cancelled', 'draining'].includes(previous.status) && this._actionDrained(previous)) this._releaseBodySlot(previous);
            else throw issue('BODY_BUSY', 'Another action still owns this body.');
        }
        for (const prior of this.actions.values()) {
            if (taskRefKey(prior.taskRef) !== taskRefKey(ref) || prior.agentId === options.owner || prior.actionId === action.actionId) continue;
            if (prior.status === 'running' || !this._actionDrained(prior)) throw issue('PREVIOUS_ATTEMPT_NOT_DRAINED', 'Previous task execution has not drained.');
        }
        if (!this._drained(options.owner) || !this._probeDrained(action)) throw issue('SDK_DRAINING', 'SDK body operations have not drained.');
        if (task.status !== 'running') this.collaboration.startTask({ ...options, planId: ref.planId, taskId: ref.taskId });
        this.bodySlots.set(options.owner, action);
        this.bodyEpochs.set(options.owner, (this.bodyEpochs.get(options.owner) ?? 0) + 1);
        action.status = 'running'; action.startedAt = this.now(); this._publish('action.started', action); return action;
    }
    _finishAction(ref, options) {
        const action = this._boundAction(ref, options);
        if (action.result !== undefined) return { action, unchanged: true };
        const drained = this._actionDrained(action);
        action.status = drained ? (action.cancelRequested ? 'cancelled' : 'completed') : 'draining';
        action.result = clone(options.result); action.endedAt = this.now();
        const id = `evidence:action:${options.actionId}`;
        const evidence = this.evidenceStore.get(id) ?? this.evidenceStore.appendReported({ id, kind: 'action_result', runId: ref.runId, taskRef: ref, subjectId: options.actionId, observedAt: this.now(), source: 'action_executor', payload: { taskId: ref.taskId, planId: ref.planId, actionId: options.actionId, result: options.result }, metadata: { taskRef: ref, taskId: ref.taskId, planId: ref.planId } });
        if (drained) this._releaseBodySlot(action);
        this._publish('action.result', { action, evidence });
        return { action, evidence };
    }
    _cancelAction(ref, options) {
        const action = this._boundAction(ref, options);
        if (['completed', 'cancelled'].includes(action.status)) return action;
        action.cancelRequested = true;
        action.status = this._actionDrained(action) ? 'cancelled' : 'draining';
        if (action.status === 'cancelled') this._releaseBodySlot(action);
        this._publish('action.cancelled', action); return action;
    }
    async _verifyTypedTask(request, identity) {
        const ref = this._ref(request.ref), actor = this._actor(identity), payload = clone(request.payload ?? {});
        if (Object.keys(payload).some(key => !['leaseId', 'fence'].includes(key))) throw issue('PROOF_NOT_ACCEPTED', 'Goal-linked tasks request fresh registered world verification only.');
        const snapshot = await this._serialized(() => {
            const plan = this._memberOf(ref, actor);
            this._assertPlanGoal(ref.planId, this._goalId(request) ?? plan.goalId);
            this._validateLease(ref, payload, actor);
            const task = this._task(ref);
            const root = this.goals.get(plan.goalId);
            if (!root) throw issue('GOAL_NOT_FOUND', 'The task root goal is not open.');
            const declarations = [
                ...(task.acceptance ?? []).map((criterion, index) => ({ ...criterion, id: `${task.id}:acceptance:${criterion.id ?? index}` })),
                ...(task.holds ?? []).map((criterion, index) => ({ ...criterion, id: `${task.id}:hold:${criterion.id ?? index}` })),
            ];
            const criteria = normalizeCriteria(declarations, { participants: root.contract.participants, defaultSubject: task.assignee ?? actor, prefix: `${task.id}:verification` });
            if (!criteria.length) throw issue('TASK_ACCEPTANCE_REQUIRED', 'Task verification needs explicit observable criteria.');
            const requests = new PredicateRegistry().requirements(criteria, { participants: root.contract.participants, defaultSubject: task.assignee ?? actor });
            const epochs = Object.fromEntries(requests.map(({ agentId }) => {
                const slot = this.bodySlots.get(agentId);
                if (slot && (slot.status === 'running' || !this._actionDrained(slot))) throw issue('SDK_DRAINING', 'Task verification requires idle, drained observed bodies.');
                return [agentId, this.bodyEpochs.get(agentId) ?? 0];
            }));
            return { plan, task, criteria, requests, epochs, participants: root.contract.participants, maxAgeMs: root.contract.maxAgeMs };
        });
        const sources = await Promise.all(snapshot.requests.map(async request => {
            const reader = this.worldReaders.get(request.agentId);
            if (!reader) throw issue('WORLD_READER_UNAVAILABLE', `No independent world reader for ${request.agentId}.`);
            const source = await reader({ ...request, runId: this.runId, ...ref, taskRef: ref, taskSpecRevision: snapshot.task.specRevision, planRevision: snapshot.plan.revision,
                scope: request.requirements.includes('blocks') ? 'full' : 'self', requirements: [...new Set([...request.requirements, 'dimension'])] });
            if (!source?.evidence?.length) throw issue('WORLD_EVIDENCE_INCOMPLETE', 'Independent task world evidence is missing.');
            return { agentId: request.agentId, source: clone(source) };
        }));
        return this._serialized(() => {
            this._validateLease(ref, payload, actor);
            const task = this._task(ref), plan = this.collaboration.getPlan(ref.planId);
            if (task.revision !== snapshot.task.revision || task.specRevision !== snapshot.task.specRevision || plan.revision !== snapshot.plan.revision) throw issue('STALE_VERIFICATION', 'Task changed during world IO.');
            for (const [agentId, epoch] of Object.entries(snapshot.epochs)) {
                const slot = this.bodySlots.get(agentId);
                if ((this.bodyEpochs.get(agentId) ?? 0) !== epoch || slot && (slot.status === 'running' || !this._actionDrained(slot))) throw issue('STALE_VERIFICATION', 'Observed body changed during task world IO.');
            }
            const capability = Object.freeze({});
            this.#producers.set(capability, { agentIds: snapshot.participants, source: 'world_adapter' });
            let prepared;
            try { prepared = sources.flatMap(({ agentId, source }) => this._prepareEvidence(ref, source.evidence.map(item => ({ ...item, complete: source.complete === true && item.complete === true })), { actorId: actor, capability, observedAgentId: agentId })); }
            finally { this.#producers.delete(capability); }
            const evidence = this.evidenceStore.appendObservedMany(prepared);
            const result = evaluateCriteria({ criteria: snapshot.criteria, participants: snapshot.participants, defaultSubject: task.assignee ?? actor, evidence, runId: this.runId, checkedAt: this.now(), maxAgeMs: snapshot.maxAgeMs, mode: task.verificationMode === 'hold' ? 'hold' : 'historical' });
            const verification = { ...clone(result), id: createId('verification'), taskRef: ref, planId: ref.planId, taskId: ref.taskId, planRevision: plan.revision, specRevision: task.specRevision, taskSpecRevision: task.specRevision };
            this.verifications.set(verification.id, verification);
            const updated = result.verified ? this.collaboration.verifyTask({ authority: this.#verificationAuthority, planId: ref.planId, taskId: ref.taskId, actor, leaseId: payload.leaseId, fence: payload.fence, verificationId: verification.id, evidenceIds: verification.evidenceIds, verification }) : null;
            for (const item of evidence) this._publish('evidence.recorded', { evidence: item, taskRef: ref });
            this._publish('verification.completed', { verification, result: verification, taskRef: ref });
            this._sync();
            return { verification, result: verification, collaboration: updated };
        });
    }
    async _verify(request, identity) {
        const typedPlan = this.collaboration.getPlan(this._ref(request.ref).planId);
        if (typedPlan.goalId) return this._verifyTypedTask(request, identity);
        const ref = this._ref(request.ref), payload = clone(request.payload ?? {}), actor = this._actor(identity);
        if (Object.hasOwn(payload, 'verified') || Object.hasOwn(payload, 'verification')) throw issue('PROOF_NOT_ACCEPTED', 'Callers request verification; they do not supply a verdict.');
        const snapshot = await this._serialized(() => {
            this._memberOf(ref, actor);
            this._validateLease(ref, payload, actor);
            const slot = this.bodySlots.get(actor);
            if (slot && (slot.status === 'running' || !this._actionDrained(slot))) throw issue('SDK_DRAINING', 'Verification requires idle, drained body operations.');
            return { task: this._task(ref), plan: this.collaboration.getPlan(ref.planId), bodyEpoch: this.bodyEpochs.get(actor) ?? 0 };
        });
        let source = null;
        if (!payload.evidenceIds?.length) {
            const reader = this.worldReaders.get(actor);
            if (!reader) throw issue('WORLD_READER_UNAVAILABLE', 'No independent world reader is registered.');
            source = await reader({ ...ref, taskRef: ref, taskSpecRevision: snapshot.task.specRevision, planRevision: snapshot.plan.revision, scope: payload.scope ?? 'self', requirements: payload.requirements ?? [] });
            if (source.complete !== true || !source.evidence?.length) throw issue('WORLD_EVIDENCE_INCOMPLETE', 'World evidence is incomplete.');
        }
        return this._serialized(() => {
            this._validateLease(ref, payload, actor);
            const task = this._task(ref), plan = this.collaboration.getPlan(ref.planId);
            const slot = this.bodySlots.get(actor);
            if ((this.bodyEpochs.get(actor) ?? 0) !== snapshot.bodyEpoch || slot && (slot.status === 'running' || !this._actionDrained(slot))) throw issue('STALE_VERIFICATION', 'Body execution changed while world evidence was being read.');
            if (task.specRevision !== snapshot.task.specRevision || plan.revision !== snapshot.plan.revision || task.revision !== snapshot.task.revision) throw issue('STALE_VERIFICATION', 'Task changed while its world evidence was being read.');
            if (source) {
                const capability = Object.freeze({});
                this.#producers.set(capability, { agentIds: [actor], source: 'world_adapter' });
                try {
                    const recorded = this._recordEvidence(ref, source.evidence, { actorId: actor, capability });
                    payload.evidenceIds = recorded.evidence.map(item => item.id);
                } finally { this.#producers.delete(capability); }
            }
            const selected = payload.evidenceIds.map(id => this.evidenceStore.get(id));
            if (selected.some(item => !item)) throw issue('EVIDENCE_NOT_FOUND', 'Verification references missing evidence.');
            const result = this.verificationPolicy.evaluate({ task: { ...task, id: ref.taskId, acceptance: task.acceptance, taskRef: ref }, claim: { ...(payload.claim ?? {}), type: 'world_state', taskId: ref.taskId, taskRef: ref, evidenceIds: payload.evidenceIds }, evidence: selected, observations: [], context: { taskRef: ref, actorId: actor } });
            const verification = { ...clone(result), id: createId('verification'), taskRef: ref, planId: ref.planId, taskId: ref.taskId, planRevision: plan.revision, specRevision: task.specRevision, taskSpecRevision: task.specRevision, evidenceIds: result.evidenceIds ?? payload.evidenceIds };
            this.verifications.set(verification.id, verification);
            let updated = null;
            if (result.verified) updated = this.collaboration.verifyTask({ authority: this.#verificationAuthority, planId: ref.planId, taskId: ref.taskId, actor, leaseId: payload.leaseId, fence: payload.fence, verificationId: verification.id, evidenceIds: verification.evidenceIds, verification });
            this._publish('verification.completed', { verification, result, taskRef: ref }); this._sync();
            return { verification, result: verification, collaboration: updated };
        });
    }
    _sendMessage(actor, input) {
        if (!input.id || !Array.isArray(input.recipientIds) || !input.recipientIds.length) throw issue('INVALID_MESSAGE', 'Message ID and explicit recipients are required.');
        for (const id of input.recipientIds) if (!this.collaboration.listMembers().some(member => member.id === id)) throw issue('NOT_MEMBER', 'Message recipient is not a run member.');
        if (input.taskRefs !== undefined) {
            if (!Array.isArray(input.taskRefs)) throw issue('INVALID_MESSAGE_TASK_REFS', 'taskRefs must be an array.');
            for (const raw of input.taskRefs) {
                const ref = this._ref(raw);
                this._task(ref);
            }
        }
        if (this.messages.has(input.id)) throw issue('DUPLICATE_MESSAGE', 'Message ID already exists.');
        const { delivery, acknowledgements, senderId, runId, sequence, sentAt, ...body } = clone(input);
        const message = { ...body, senderId: actor, runId: this.runId, sequence: ++this.messageSequence, sentAt: this.now(), acknowledgements: {} };
        this.messages.set(message.id, message); this._publish('message.stored', { message }); return message;
    }
    _inbox(actor, filter) { return [...this.messages.values()].filter(message => message.recipientIds.includes(actor) && message.sequence > (filter.afterSequence ?? 0)).slice(0, Math.min(filter.limit ?? 64, 256)).map(clone); }
    _ackMessage(actor, payload) {
        const message = this.messages.get(payload.messageId);
        if (!message?.recipientIds.includes(actor)) throw issue('MESSAGE_NOT_FOUND', 'Message is not addressed to this actor.');
        if (!['received', 'consumed'].includes(payload.stage)) throw issue('INVALID_ACK_STAGE', 'Acknowledgement stage is required.');
        const previous = message.acknowledgements[actor];
        if (previous?.stage === 'consumed' || previous?.stage === payload.stage) return clone(message);
        if (previous?.stage === 'received' && payload.stage !== 'consumed') return clone(message);
        message.acknowledgements[actor] = { stage: payload.stage, at: this.now() };
        this._publish(`message.${payload.stage}`, { messageId: message.id, recipientId: actor }); return message;
    }
    snapshot() {
        const kernel = this.collaboration.snapshot();
        this._sync();
        return { runId: this.runId, goals: this.goals.snapshot().goals, plans: this.collaboration.listPlans(), tasks: this.collaboration.listTasks(), leases: kernel.leases ?? [], barriers: kernel.barriers ?? [], members: this.collaboration.listMembers(), evidence: this.evidenceStore.snapshot(), verifications: [...this.verifications.values()].map(clone), actions: [...this.actions.values()].map(clone), events: this.events.map(clone), sequence: this.events.length };
    }
}
export default CoordinationAuthorityService;
