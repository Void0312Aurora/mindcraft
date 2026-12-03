import { copy } from '../core/base.js';
import { createId, createIntent, createEvent } from '../core/index.js';
import { AgentRuntime } from './agent-runtime.js';
import { ObservationStore, BeliefReducer } from '../observation/index.js';
import { LocalCoordinationPort } from '../coordination/port.js';
import { taskRef, requireCoordinationResult } from '../coordination/task-ref.js';

const clone = value => value === undefined ? undefined : copy(value);
const error = (code, message) => Object.assign(new Error(message), { code });

/** Per-agent execution/observation facade. All shared task and evidence writes
 * go through the injected asynchronous coordination port. There is no local
 * PlanBook, task map, verification policy, or alternate proof application path.
 */
export class MctAgentRuntime {
    constructor({ agentId = 'agent:1', runId = null, now = () => Date.now(), authority = null, coordinationPort = null, worldEvidencePort = null, actionPort = null, observationStore = null, beliefReducer = null } = {}) {
        this.agentId = agentId;
        this.runId = runId ?? authority?.runId ?? coordinationPort?.authority?.runId;
        this.now = now;
        if (authority && coordinationPort && coordinationPort.authority !== authority) throw new TypeError('Authority and local coordination port must reference the same service.');
        if (authority && this.runId !== authority.runId) throw new TypeError('Runtime authority belongs to another run.');
        this.coordination = coordinationPort ?? (authority ? new LocalCoordinationPort({ authority, identity: { actorId: agentId, roles: ['agent'] } }) : null);
        if (!this.coordination) throw new TypeError('MctAgentRuntime requires an explicit coordination port.');
        this.authority = authority ?? this.coordination.authority ?? null;
        this.worldEvidencePort = worldEvidencePort;
        this.observationStore = observationStore ?? new ObservationStore();
        this.beliefReducer = beliefReducer ?? new BeliefReducer({ now });
        this.listeners = new Set();
        this.events = [];
        this.actions = new Map();
        this.bindings = new Map();
        this.pendingWrites = new Set();
        if (typeof actionPort?.execute !== 'function') throw new TypeError('An explicit action execution port is required.');
        const downstream = actionPort;
        this.shell = new AgentRuntime({ actionPort: {
            execute: (action, context) => this._executeGuarded(action, context, downstream),
            cancel: input => downstream.cancel?.(input),
        } });
        this.agentRuntime = this.shell;
        this._unsubscribeShell = this.shell.subscribe((event, state) => {
            if (event.type === 'action.started' && event.payload?.action) this.actions.set(event.payload.action.id, clone(event.payload.action));
            this._publish(event.type.startsWith('runtime.') ? event.type : `runtime.${event.type}`, { event: clone(event), state: clone(state) }, event.parentIds ?? []);
        });
        this._unsubscribeCoordination = this.coordination.subscribe(event => this._publish(event.type, event.payload, [event.id]));
    }
    get state() { return this.shell.state; }
    get activeAction() { return this.shell.activeAction; }
    get eventLog() { return this.events.map(clone); }
    get evidenceStore() { return this.authority?.evidenceStore ?? null; }
    subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    _publish(type, payload = {}, parentIds = []) {
        const event = createEvent(type, payload, { id: `${this.agentId}:runtime:${this.events.length + 1}`, source: 'mct.agent-runtime', at: this.now(), parentIds });
        this.events.push(event);
        for (const listener of this.listeners) { try { listener(clone(event), this.state); } catch { /* read-only observers never steer execution */ } }
        return event;
    }
    _ref(input = {}) { return taskRef(input.taskRef ?? { runId: this.runId, planId: input.planId, taskId: input.taskId }, this.runId); }
    async _command(type, input = {}, { plan = false } = {}) {
        const ref = plan ? { runId: this.runId, planId: input.planId ?? input.id } : this._ref(input);
        const payload = { ...input }; delete payload.taskRef;
        return requireCoordinationResult(await this.coordination.command({ commandId: input.commandId ?? createId('coord-command'), type, ref, expectedRevision: input.expectedRevision, payload }));
    }
    start() { return this.shell.start(); }
    pause() {
        const completion = this.shell.pause();
        for (const id of this.bindings.keys()) this._cancelBinding(id, 'runtime_paused');
        return Promise.resolve(completion).then(async state => { await this.flush(); return state; });
    }
    resume() { return this.shell.resume(); }
    stop() {
        const state = this.shell.stop();
        for (const id of this.bindings.keys()) this._cancelBinding(id, 'runtime_stopped');
        return this.flush().then(() => state);
    }
    _cancelBinding(id, reason) {
        const binding = this.bindings.get(id);
        if (!binding) return;
        this.bindings.delete(id);
        const write = this._command('action.cancel', { ...binding.taskRef, ...binding, reason }).catch(cause => { this._publish('coordination.cancel_failed', { code: cause.code, intentId: id }); });
        this.pendingWrites.add(write);
        void write.finally(() => this.pendingWrites.delete(write));
    }
    cancelIntent(id, reason = 'cancelled') {
        const cancelled = this.shell.cancelIntent(id, reason);
        this._cancelBinding(id, reason);
        return cancelled;
    }
    cancelIntents(ids, reason = 'cancelled') { return ids.map(id => this.cancelIntent(id, reason)); }
    observations() { return this.observationStore.all(); }
    beliefs() { return this.beliefReducer.reduce(this.observationStore); }
    observe(input) {
        const observation = this.observationStore.append(input);
        const event = this._publish('observation.recorded', { observation });
        this._publish('belief.updated', { observationId: observation.id, observationCount: this.observationStore.size, materialized: false }, [event.id]);
        const runtime = this;
        return { observation, get beliefs() { return runtime.beliefs(); }, event };
    }
    async createPlan(input = {}) {
        const id = input.id ?? input.planId ?? createId('plan');
        const plan = await this._command('plan.create', { ...input, id, planId: id }, { plan: true });
        return { plan, collaboration: plan, tasks: plan.tasks ?? [] };
    }
    commitPlan(input) { return this._command('plan.commit', input, { plan: true }); }
    commitTask(input) { return this._command('task.commit', input); }
    acquireTaskLease(input) { return this._command('task.claim', input); }
    renewTaskLease(input) { return this._command('task.renew', input); }
    releaseTaskLease(input) { return this._command('task.release', input); }
    async getTask(input) { return requireCoordinationResult(await this.coordination.query({ type: 'task.get', ref: this._ref(input) })); }
    async admitIntent(input = {}, options = {}) {
        const signal = options.signal ?? input.signal ?? null;
        const admissionInput = { ...input };
        delete admissionInput.signal;
        const initialGeneration = this.state.generation;
        const ref = this._ref(admissionInput), lease = admissionInput.lease ?? {};
        const action = clone(admissionInput.action ?? admissionInput.choice ?? {});
        const actionId = action.actionId ?? action.id ?? createId('action');
        const intentId = admissionInput.id ?? createId('intent');
        const normalizedIntent = createIntent({ ...admissionInput, id: intentId, createdAt: admissionInput.createdAt ?? this.now() });
        const permission = await this._command('action.admit', { ...admissionInput, ...ref, actionId, intentId, leaseId: admissionInput.leaseId ?? lease.id, fence: admissionInput.fence ?? lease.fence, runtimeGeneration: initialGeneration });
        if (signal?.aborted || this.state.status !== 'running' || this.state.generation !== initialGeneration) {
            await this._command('action.cancel', { ...ref, ...permission, owner: this.agentId }).catch(() => {});
            throw error('CANCELLED', 'Action admission became stale before local scheduling.');
        }
        const coordinated = { ...action, id: actionId, actionId, taskId: ref.taskId, planId: ref.planId, runId: ref.runId, agentId: this.agentId, coordination: permission };
        const intent = { ...normalizedIntent, capability: admissionInput.capability ?? action.capability ?? action.kind, action: coordinated, choice: coordinated };
        this.bindings.set(intentId, permission);
        const admitted = this.shell.admitIntent(intent);
        if (!admitted.accepted) {
            this.bindings.delete(intentId);
            await this._command('action.cancel', { ...ref, ...permission, owner: this.agentId });
        }
        return { ...admitted, intent: clone(intent) };
    }
    submitIntent(input) { return this.admitIntent(input); }
    async _executeGuarded(action, context, downstream) {
        const binding = action.coordination;
        if (!binding) throw error('ACTION_BINDING_REQUIRED', 'Runtime action lacks an authority admission.');
        const input = { ...binding.taskRef, ...binding };
        if (context.signal?.aborted || binding.runtimeGeneration !== this.state.generation) {
            await this._command('action.cancel', input);
            if (this.bindings.get(binding.intentId)?.actionId === binding.actionId) this.bindings.delete(binding.intentId);
            throw error('CANCELLED', 'Action was cancelled before execution.');
        }
        try {
            await this._command('action.started', input);
            if (context.signal?.aborted || binding.runtimeGeneration !== this.state.generation) throw error('CANCELLED', 'Action became stale during its execution gate.');
            const result = await downstream.execute(action, context);
            await this._command('action.result', { ...input, result });
            return result;
        } catch (cause) {
            await this._command('action.result', { ...input, result: { ok: false, status: 'failed', error: { code: cause.code ?? 'ACTION_FAILED', message: cause.message ?? String(cause), ...(cause.result ? { result: clone(cause.result) } : {}) } } }).catch(() => {});
            throw cause;
        } finally {
            if (this.bindings.get(binding.intentId)?.actionId === binding.actionId) this.bindings.delete(binding.intentId);
        }
    }
    async reportActionResult() { throw error('DIRECT_ACTION_REPORT_RETIRED', 'Action results are recorded by the guarded execution port.'); }
    async reportEvidence(input = {}) {
        return this._command('evidence.record', { ...input, evidence: input.evidence ?? [input] });
    }
    async recordWorldEvidence(input = {}) {
        if (!this.worldEvidencePort?.record) throw error('WORLD_PRODUCER_REQUIRED', 'A host-registered world evidence producer is required.');
        const result = requireCoordinationResult(await this.worldEvidencePort.record({ ref: this._ref(input), evidence: input.evidence ?? [] }));
        return result;
    }
    async verifyTask(input = {}) {
        return this._command('task.verify', { ...input, leaseId: input.leaseId ?? input.context?.leaseId, fence: input.fence ?? input.context?.fence });
    }
    snapshot() {
        return { agentId: this.agentId, state: clone(this.state), observations: this.observationStore.snapshot(), beliefs: this.beliefs(), collaboration: this.coordination.snapshot(), evidence: this.evidenceStore?.snapshot() ?? null, events: this.eventLog, actions: [...this.actions.values()].map(clone) };
    }
    async flush() { await Promise.allSettled([...this.pendingWrites]); }
    dispose() { this._unsubscribeShell?.(); this._unsubscribeCoordination?.(); this.listeners.clear(); }
}
export default MctAgentRuntime;
