import { MctProductionLauncher } from './production-launcher.js';
import { MctSocketIoHost } from '../transport/socketio-host.js';
import { UnifiedGoalController } from './unified-goal-controller.js';
import { GroupBudget } from './group-budget.js';
import { normalizeGoalContract } from '../goals/index.js';
import { createId } from '../core/ids.js';
import { projectObservabilityEvent, projectObservabilityState } from '../transport/observability-projection.js';
const issue = (code, message) => Object.assign(new Error(message), { code });
const copy = value => value === undefined ? undefined : structuredClone(value);

/** Owns one run's agent launchers and socket, never an external Minecraft server.
 * Root goals are opened here; every participant uses the same controller/authority. */
export class MctProductionHost {
    constructor({ launchers = null, launcher = null, launcherOptions = {}, socketHost = null, transportOptions = {}, eventSource = null, goalOptions = {}, groupBudgetOptions = {}, now = () => Date.now() } = {}) {
        this.launchers = launchers ?? [launcher ?? new MctProductionLauncher(launcherOptions)];
        if (!Array.isArray(this.launchers) || !this.launchers.length) throw new TypeError('At least one production launcher is required.');
        this.authority = this.launchers[0].authority; this.runId = this.launchers[0].runId;
        if (new Set(this.launchers.map(item => item.agentId)).size !== this.launchers.length) throw new TypeError('Launcher agent IDs must be unique.');
        if (this.launchers.some(item => item.authority !== this.authority || item.runId !== this.runId)) throw new TypeError('All launchers must share one run and authority.');
        this.socketHost = socketHost ?? new MctSocketIoHost({ transportOptions: { ...transportOptions, runId: this.runId, authority: this.authority, members: transportOptions.members ?? this.launchers.map(item => item.agentId) } });
        if (this.socketHost.transport.authority !== this.authority) throw new TypeError('Launchers and transport must share one coordination authority.');
        Object.assign(this, { eventSource, goalOptions, groupBudgetOptions, now });
        this.started = false; this.controllers = new Map(); this.subscriptions = []; this.botEnds = []; this.budgetRestorers = []; this.goalCompletion = null; this.group = null;
        this.socketHost.setLifecycleHandlers?.({ pause: body => this.pause(body.reason), resume: () => this.resume(), stop: body => this.requestStop(body.reason) });
    }
    get launcher() { return this.launchers[0]; }
    async start() {
        if (this.started) return this.snapshot();
        try {
            const network = await this.socketHost.listen();
            const snapshots = [];
            for (const launcher of this.launchers) {
                snapshots.push(await launcher.start());
                const source = this.eventSource ?? launcher;
                if (typeof source.subscribe === 'function') this.subscriptions.push(source.subscribe((event, state) => this.socketHost.transport.publish({ id: `runtime:${launcher.agentId}:${event.id ?? createId('event')}`, runId: this.runId, type: event.type, source: 'mct.production-host', payload: { agentId: launcher.agentId, event: projectObservabilityEvent(event), state: projectObservabilityState(state) }, parentIds: event.parentIds ?? [], revision: state?.revision ?? null })));
                const onEnd = () => { if (this.stopping) return; if (this.group && !this.group.participants.includes(launcher.agentId)) return; this.disconnectCompletion = this.stop('minecraft_disconnected').catch(error => { this.failure = { code: error.code ?? 'STOP_FAILED', message: error.message }; }); };
                launcher.bot?.once?.('end', onEnd); this.botEnds.push(() => launcher.bot?.removeListener?.('end', onEnd));
            }
            this.started = true;
            return { network, launchers: snapshots, launcher: snapshots[0], transport: this.socketHost.transport.runRecord() };
        } catch (error) { await this.stop('startup_failed').catch(() => {}); throw error; }
    }
    _participants() { return this.launchers.filter(item => this.group?.participants.includes(item.agentId)); }
    _wrapBudget(launcher) {
        const bootstrap = launcher.bootstrap, originalDecide = bootstrap.decide, originalAdmit = bootstrap.admitIntent;
        bootstrap.decide = async (context, options = {}) => {
            const budget = this.budget;
            if (!this.group || context.goalId !== this.group.goalId) return originalDecide.call(bootstrap, context, options);
            const observedContext = { ...context, participantSessions: Object.fromEntries([...this.controllers].map(([agentId, controller]) => [agentId, { agentId, status: controller.status, reason: controller.result?.reason ?? null, decisions: controller.decisions, observedAt: this.now() }])) };
            const clipped = bootstrap.modelGateway.clipContext(bootstrap._decisionContext(observedContext));
            // UTF-8 bytes conservatively reserve prompt tokens including request
            // framing/instruction overhead. The provider gets the bounded output cap.
            const inputTokens = Buffer.byteLength(JSON.stringify(clipped), 'utf8') + Buffer.byteLength(JSON.stringify(clipped.contract ?? {}), 'utf8') + 2048;
            const reservation = await budget.reserve({ agentId: launcher.agentId, goalId: this.group.goalId, inputTokens, signal: options.signal });
            try {
                const response = await originalDecide.call(bootstrap, observedContext, { ...options, requestId: reservation.requestId, generation: { ...options.generation, maxTokens: reservation.maxTokens } });
                budget.complete(reservation, response.usage);
                return { ...response, requestId: reservation.requestId };
            } catch (error) { budget.complete(reservation, error.usage); error.requestId = reservation.requestId; throw error; }
        };
        bootstrap.admitIntent = (input, options) => { if (this.group && this.controllers.has(launcher.agentId)) this.budget.consumeAction({ agentId: launcher.agentId, goalId: this.group.goalId }); return originalAdmit.call(bootstrap, input, options); };
        this.budgetRestorers.push(() => { bootstrap.decide = originalDecide; bootstrap.admitIntent = originalAdmit; });
    }
    startGoal(contractOrId, options = {}) {
        if (!this.started || this.stopping) throw new Error('Production host must be running before startGoal.');
        if (this.group && ['running', 'pausing', 'paused'].includes(this.group.status)) throw new Error('A root goal session is already active.');
        let root;
        if (typeof contractOrId === 'string') root = this.authority.getGoal(contractOrId);
        else {
            const contract = normalizeGoalContract(contractOrId);
            if (contract.participants.some(id => !this.launchers.some(item => item.agentId === id))) throw issue('GOAL_PARTICIPANT_UNAVAILABLE', 'Every root participant needs a launcher in this host.');
            const existing = this.authority.getGoal(contract.id);
            if (existing && JSON.stringify(existing.contract) !== JSON.stringify(contract)) throw issue('GOAL_IMMUTABLE', 'A root ID already belongs to another immutable contract.');
            root = existing ?? this.authority.openGoal(contract);
        }
        if (!root) throw issue('GOAL_NOT_FOUND', 'The host must explicitly open the root goal.');
        if (root.contract.participants.some(id => !this.launchers.some(item => item.agentId === id))) throw issue('GOAL_PARTICIPANT_UNAVAILABLE', 'Every root participant needs a launcher in this host.');
        for (const restore of this.budgetRestorers.splice(0)) restore();
        this.controllers.clear();
        const { onEvent = null, onFinish = null, signal = null, ...settings } = { ...this.goalOptions, ...options };
        this.budget = new GroupBudget({ ...settings, ...this.groupBudgetOptions, now: this.now }); this.budget.resume();
        this.group = { goalId: root.contract.id, participants: [...root.contract.participants], status: 'running', onEvent, onFinish, signal, reason: null, settings };
        for (const launcher of this._participants()) {
            this._wrapBudget(launcher);
            const controller = new UnifiedGoalController({ bootstrap: launcher.bootstrap, goalId: root.contract.id, now: this.now, ...settings, groupBudget: this.budget, onEvent: event => onEvent?.({ ...event, agentId: launcher.agentId }) });
            this.controllers.set(launcher.agentId, controller);
        }
        this.goalCompletion = this._drive(false); return this.goalCompletion;
    }
    async _waitDrained() {
        const participants = this.group ? this._participants() : this.launchers;
        for (const item of participants) item.capabilityFacade?.swimExecutor?.stopFloat('host_drain');
        await Promise.all(participants.map(item => item.bootstrap.runtime.flush()));
        const timeoutMs = (this.group?.settings.drainTimeoutMs ?? this.group?.settings.actionTimeoutMs ?? 30000) + 1000;
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const allDrained = participants.every(launcher => this.authority._drained(launcher.agentId) && [...this.authority.actions.values()].filter(action => action.agentId === launcher.agentId).every(action => action.status !== 'running' && this.authority._actionDrained(action)));
            if (allDrained) return;
            if (Date.now() >= deadline) throw issue('SDK_DRAIN_TIMEOUT', 'Owned SDK operations have not drained; root success is withheld.');
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }
    async _verifyFinalRoot(group) {
        const remainingMs = this.budget.maxDurationMs - this.budget.durationMs;
        if (remainingMs <= 0) { group.reason = 'duration_budget_exhausted'; throw issue('GROUP_BUDGET_EXHAUSTED', group.reason); }
        const timeoutMs = Math.min(remainingMs, group.settings.toolTimeoutMs ?? 15000);
        const controller = new AbortController(); group.finalAbort = controller;
        let timer, abortListener;
        const aborted = new Promise((_, reject) => {
            abortListener = () => {
                const reason = String(controller.signal.reason ?? 'cancelled');
                reject(issue(reason === 'duration_budget_exhausted' ? 'GROUP_BUDGET_EXHAUSTED' : reason === 'final_verification_timeout' ? 'FINAL_VERIFICATION_TIMEOUT' : 'CANCELLED', reason));
            };
            controller.signal.addEventListener('abort', abortListener, { once: true });
            timer = setTimeout(() => {
                const reason = remainingMs <= timeoutMs ? 'duration_budget_exhausted' : 'final_verification_timeout';
                if (reason === 'duration_budget_exhausted') group.reason = reason;
                controller.abort(reason);
            }, timeoutMs);
        });
        try {
            const response = await Promise.race([
                this.authority.command({ commandId: createId('host-root-final'), type: 'goal.verify', ref: { runId: this.runId, goalId: group.goalId }, payload: {} }, { actorId: group.participants[0], kind: 'agent', roles: ['agent'] }, { signal: controller.signal }),
                aborted,
            ]);
            if (!response.ok) throw issue(response.error.code, response.error.message);
            return response.value;
        } finally { clearTimeout(timer); controller.signal.removeEventListener('abort', abortListener); if (group.finalAbort === controller) group.finalAbort = null; }
    }
    async _drive(resuming) {
        const group = this.group;
        this.goalResult = null;
        group.status = 'running'; group.candidate = null; group.session = new AbortController();
        const abort = () => { group.reason = String(group.signal.reason ?? 'cancelled'); group.session.abort(group.reason); group.finalAbort?.abort(group.reason); };
        if (group.signal?.aborted) abort(); else group.signal?.addEventListener('abort', abort, { once: true });
        const duration = Math.max(1, this.budget.maxDurationMs - this.budget.durationMs);
        const timer = setTimeout(() => { group.reason = 'duration_budget_exhausted'; group.session.abort(group.reason); group.finalAbort?.abort(group.reason); }, duration);
        let summary;
        try {
            const pending = [...this.controllers].map(([agentId, controller]) => {
                const operation = Promise.resolve().then(() => resuming && controller.status !== 'paused' ? controller.result ?? controller.snapshot() : resuming ? controller.resume({ signal: group.session.signal }) : controller.run(group.goalId, { signal: group.session.signal }));
                return operation.then(result => {
                    if (result.status === 'succeeded' && group.status !== 'pausing' && !group.session.signal.aborted) { group.candidate = agentId; group.session.abort('root_candidate_verified'); }
                    return { agentId, ...result };
                }, error => { group.reason = error.code ?? 'controller_start_failed'; group.session.abort(group.reason); throw error; });
            });
            const settled = await Promise.allSettled(pending);
            const agentResults = settled.map((item, index) => item.status === 'fulfilled' ? item.value : { agentId: [...this.controllers.keys()][index], status: 'failed', reason: item.reason?.code ?? item.reason?.message ?? 'CONTROLLER_FAILED' });
            if (group.status === 'pausing') { await this._waitDrained(); summary = { status: 'paused', goalId: group.goalId, agentResults, verification: null }; }
            else {
                await this._waitDrained();
                let verification = null;
                if (group.candidate && !group.reason && !this.stopping) {
                    verification = await this._verifyFinalRoot(group);
                }
                const status = group.reason ? group.reason === 'duration_budget_exhausted' ? 'budget_exhausted' : 'cancelled' : verification?.verified === true && !this.stopping ? 'succeeded' : group.candidate ? 'not_verified' : this.budget.exhausted ? 'budget_exhausted' : agentResults.some(item => item.status === 'model_unavailable') ? 'model_unavailable' : agentResults.some(item => item.status === 'failed') ? 'failed' : agentResults.every(item => item.status === 'stopped') ? 'stopped' : 'not_verified';
                summary = { status, goalId: group.goalId, agentResults, verification };
            }
        } catch (error) { summary = { status: group.status === 'pausing' ? 'paused' : group.reason === 'duration_budget_exhausted' ? 'budget_exhausted' : group.reason ? 'cancelled' : 'failed', goalId: group.goalId, reason: group.status === 'pausing' ? 'pause_requested' : group.reason ?? error.code ?? error.message, verification: null }; }
        finally { clearTimeout(timer); group.signal?.removeEventListener('abort', abort); this.budget.pause(); }
        group.status = summary.status; this.goalResult = { ...summary, budget: this.budget.snapshot() };
        const finalEvent = { id: createId('group-event'), type: 'autonomy.goal.group.finished', runId: this.runId, at: this.now(), payload: { ...copy(this.goalResult), participants: [...group.participants] } };
        this.socketHost.transport.publish(projectObservabilityEvent(finalEvent));
        group.onEvent?.(finalEvent);
        if (summary.status !== 'paused') await group.onFinish?.(this.goalResult);
        return copy(this.goalResult);
    }
    async pause(reason = 'pause_requested') {
        for (const item of this.launchers) item.capabilityFacade?.swimExecutor?.stopFloat(reason);
        const active = this.group && this.group.status === 'running';
        if (active) { this.group.status = 'pausing'; this.group.finalAbort?.abort('goal_paused'); }
        const controllers = active ? [...this.controllers.values()].map(controller => controller.pause(reason)) : [];
        await Promise.all([...controllers, ...this.launchers.map(item => item.bootstrap.runtime.pause())]);
        if (active) {
            const paused = await this.goalCompletion;
            if (paused.status !== 'paused') return { ok: false, error: { code: paused.reason ?? 'GROUP_PAUSE_FAILED', message: 'Group pause did not reach a drained checkpoint.' }, value: paused };
        } else await this._waitDrained();
        const result = this.socketHost.transport.requestPause(reason);
        return { ...result, value: { ...result.value, pauseScope: 'agent_group', worldFrozen: false, goal: this.goalResult ?? null } };
    }
    async resume() {
        for (const launcher of this.launchers) launcher.bootstrap.runtime.resume();
        const result = this.socketHost.transport.resume();
        if (this.group?.status === 'paused') { this.budget.resume(); this.goalCompletion = this._drive(true); }
        return { ...result, value: { ...result.value, goalId: this.group?.goalId ?? null } };
    }
    async stopGoal(reason = 'goal_stop_requested') {
        for (const item of this.launchers) item.capabilityFacade?.swimExecutor?.stopFloat(reason);
        if (!this.group) return null;
        const wasPaused = this.group.status === 'paused';
        this.group.reason = reason; this.group.session?.abort(reason); this.group.finalAbort?.abort(reason);
        await Promise.all([...this.controllers.values()].map(controller => controller.stop(reason)));
        if (wasPaused) {
            this.group.status = 'cancelled';
            this.goalResult = { ...this.goalResult, status: 'cancelled', reason, verification: null, budget: this.budget.snapshot() };
            await this.group.onFinish?.(this.goalResult);
            this.goalCompletion = Promise.resolve(copy(this.goalResult));
        }
        return this.goalCompletion;
    }
    requestStop(reason = 'stop_requested') { return this.stop(reason); }
    stop(reason = 'production_host_stopped') {
        if (this.stopCompletion) return this.stopCompletion;
        this.stopping = true;
        this.stopCompletion = (async () => {
            for (const off of this.botEnds.splice(0)) off();
            const failures = [];
            try { await this.stopGoal(reason); } catch (error) { failures.push(error); }
            for (const off of this.subscriptions.splice(0)) { try { off?.(); } catch (error) { failures.push(error); } }
            const stopped = await Promise.allSettled(this.launchers.map(item => item.stop({ reason })));
            failures.push(...stopped.filter(item => item.status === 'rejected').map(item => item.reason));
            try { await this.socketHost.close(reason); } catch (error) { failures.push(error); }
            for (const restore of this.budgetRestorers.splice(0)) restore();
            this.started = false;
            if (failures.length) throw new AggregateError(failures, 'Production host cleanup failed.');
            return { stopped: true, reason };
        })();
        return this.stopCompletion;
    }
    snapshot() { const launchers = this.launchers.map(item => item.snapshot()); return { started: this.started, launchers, launcher: launchers[0], transport: this.socketHost.transport.health(), network: this.socketHost.address(), goal: this.goalResult ?? (this.group ? { goalId: this.group.goalId, status: this.group.status } : null), controllers: [...this.controllers].map(([agentId, controller]) => ({ agentId, ...controller.snapshot() })), budget: this.budget?.snapshot() ?? null }; }
}
export function createMctProductionHost(options) { return new MctProductionHost(options); }
export default MctProductionHost;
