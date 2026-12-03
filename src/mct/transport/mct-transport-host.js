import { AUTHORITY_QUERIES, CoordinatorRpcBoundary } from './coordinator-rpc-boundary.js';
import { EventSnapshotHost } from './event-snapshot-host.js';
import {
    TransportHostError, asHostError, arrayOfStrings, clone, expectRecord,
    fail, nowMs, ok, stableId, text,
} from './common.js';
import { IdentitySessionStore } from './identity-session-store.js';

const RUN_STATES = Object.freeze(['created', 'starting', 'running', 'pause_requested', 'paused', 'stop_requested', 'stopping', 'finished', 'failed']);
const TERMINAL_STATES = new Set(['finished', 'failed']);
const queries = new Set(AUTHORITY_QUERIES);

function contextOf(request = {}) {
    request ??= {};
    return { requestId: request.commandId ?? request.requestId ?? null, runId: request.runId ?? null, revision: request.expectedRevision ?? null, parentIds: request.parentIds ?? [] };
}

function agentIdentity(session) {
    return { actorId: session.agentId, kind: 'agent', roles: [...session.roles] };
}

function normalizeMessage(input) {
    expectRecord(input, 'message');
    const message = {
        id: stableId(input.id, 'message.id'),
        recipientIds: arrayOfStrings(input.recipientIds, 'message.recipientIds', { allowEmpty: false }),
        channel: input.channel ?? 'direct',
        body: clone(expectRecord(input.body, 'message.body')),
    };
    if (input.replyTo !== undefined) message.replyTo = input.replyTo;
    if (input.taskRefs !== undefined) message.taskRefs = clone(input.taskRefs);
    if (input.parentIds !== undefined) message.parentIds = clone(input.parentIds);
    // Sender, timestamps and receipt state are assigned by authority, never wire input.
    return message;
}

/** Identity/connection host and bounded event projection; all domain writes use authority. */
export class MctTransportHost {
    constructor({
        runId = 'run:transport-host', processId = null, now = () => Date.now(),
        members = [], services = [], verifierToken = null,
        authority = null, eventSink = null, sessionStore = null,
    } = {}) {
        this.runId = stableId(runId, 'runId');
        this.processId = stableId(processId ?? `process:${this.runId}`, 'processId');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.now = now;
        this.rpcBoundary = new CoordinatorRpcBoundary({ runId: this.runId, authority });
        this.authority = this.rpcBoundary.authority;
        if (this.authority.runId !== undefined && this.authority.runId !== this.runId) throw new TypeError('Authority and transport must belong to the same run.');
        const configuredServices = [...services];
        if (verifierToken !== null && verifierToken !== undefined) configuredServices.push({ serviceId: 'verifier', roles: ['verifier'], credential: verifierToken });
        this.identity = sessionStore ?? new IdentitySessionStore({ runId: this.runId, now, agents: members, services: configuredServices });
        this.events = eventSink ?? new EventSnapshotHost({ runId: this.runId, now });
        this.status = 'created';
        this.startedAt = null;
        this.endedAt = null;
        this.failure = null;
        this.projectionSequence = 0;
        this.unsubscribeAuthority = typeof this.authority.subscribe === 'function'
            ? this.authority.subscribe(event => this._projectAuthority(event)) : null;
    }

    _assertRun(runId) {
        if (runId !== undefined && runId !== null && runId !== this.runId) throw new TransportHostError('CONFLICT', 'Request belongs to another run.', { expectedRunId: this.runId, actualRunId: runId });
    }

    _projectAuthority(event = {}) {
        return this.events.publish({
            id: event.id ?? `authority:${this.runId}:${event.sequence ?? ++this.projectionSequence}`,
            runId: this.runId, type: event.type ?? 'authority.event',
            at: event.at ?? event.timestamp ?? nowMs(this.now), source: 'mct.coordination-authority',
            payload: clone(event.payload ?? event.value ?? {}), parentIds: event.parentIds ?? [], revision: event.revision ?? null,
        });
    }

    _setStatus(status, payload = {}) {
        if (!RUN_STATES.includes(status)) throw new TransportHostError('INVALID_INPUT', `Unknown run state ${status}.`);
        this.status = status;
        this.events.setStatus(status);
        this.events.publish({ id: `transport:${this.runId}:${++this.projectionSequence}`, runId: this.runId, type: `run.${status}`, source: 'mct.transport-host', payload: { runId: this.runId, processId: this.processId, ...clone(payload) } });
        return status;
    }

    _requireRunning() {
        if (this.status !== 'running') throw new TransportHostError(this.status === 'paused' ? 'PAUSED' : 'UNAVAILABLE', `Transport is ${this.status}.`);
    }

    _error(error, request = {}) {
        const result = fail(error, { ...contextOf(request), runId: this.runId });
        result.meta.commandId = request?.commandId ?? request?.requestId ?? null;
        return result;
    }

    start() {
        if (this.status === 'running') return ok(this.runRecord(), { runId: this.runId });
        if (TERMINAL_STATES.has(this.status)) return this._error(new TransportHostError('CONFLICT', `Run ${this.runId} is ${this.status}.`));
        try {
            this.startedAt = nowMs(this.now);
            this._setStatus('starting');
            this._setStatus('running');
            return ok(this.runRecord(), { runId: this.runId });
        } catch (error) {
            const normalized = asHostError(error);
            this.failure = { code: normalized.code, message: normalized.message };
            this._setStatus('failed', { failure: this.failure });
            return this._error(error);
        }
    }

    requestPause(reason = 'pause_requested') {
        if (this.status === 'paused') return ok(this.runRecord(), { runId: this.runId });
        if (this.status !== 'running') return this._error(new TransportHostError('CONFLICT', `Transport is ${this.status}.`));
        this._setStatus('pause_requested', { reason: text(reason) || 'pause_requested' });
        this._setStatus('paused', { reason: text(reason) || 'pause_requested' });
        return ok(this.runRecord(), { runId: this.runId });
    }

    resume() {
        if (this.status === 'running') return ok(this.runRecord(), { runId: this.runId });
        if (this.status !== 'paused') return this._error(new TransportHostError('CONFLICT', `Transport is ${this.status}.`));
        this._setStatus('running');
        return ok(this.runRecord(), { runId: this.runId });
    }

    stop(reason = 'stop_requested') {
        if (TERMINAL_STATES.has(this.status)) return ok(this.runRecord(), { runId: this.runId });
        if (this.status === 'created') this.startedAt = nowMs(this.now);
        this._setStatus('stop_requested', { reason: text(reason) || 'stop_requested' });
        this._setStatus('stopping');
        for (const session of this.identity.listSessions({ status: 'connected' })) this.identity.disconnect(session.sessionId, 'run_stopped');
        this.unsubscribeAuthority?.();
        this.unsubscribeAuthority = null;
        this.endedAt = nowMs(this.now);
        this._setStatus('finished', { reason: text(reason) || 'stop_requested' });
        this.events.close();
        return ok(this.runRecord(), { runId: this.runId });
    }

    connect(input = {}) {
        try {
            this._assertRun(input.runId);
            if (TERMINAL_STATES.has(this.status)) throw new TransportHostError('CONFLICT', `Transport is ${this.status}.`);
            const session = this.identity.connect({ ...input, runId: this.runId });
            this.events.publish({ id: `session:connected:${session.sessionId}`, runId: this.runId, type: 'session.connected', source: 'mct.transport-host', payload: { sessionId: session.sessionId, agentId: session.agentId } });
            return ok({ session, run: this.runRecord() }, { runId: this.runId, requestId: input.requestId });
        } catch (error) { return this._error(error, input); }
    }

    disconnect(sessionId, reason = 'client_disconnect') {
        try {
            const session = this.identity.getSession(sessionId);
            const result = this.identity.disconnect(sessionId, reason);
            this.events.publish({ id: `session:disconnected:${session.sessionId}:${result.disconnected}`, runId: this.runId, type: 'session.disconnected', source: 'mct.transport-host', payload: { sessionId, agentId: session.agentId, reason } });
            return ok(result, { runId: this.runId });
        } catch (error) { return this._error(error); }
    }

    async rpc(request = {}) {
        try {
            this._assertRun(request.runId);
            const session = this.identity.requireSession(request.sessionId, { runId: this.runId });
            const operation = this.rpcBoundary.normalize(request);
            if (queries.has(operation.type)) this.identity.authorize(session.sessionId, 'observer', { roles: ['agent', 'observer', 'admin', 'supervisor'], runId: this.runId });
            else {
                this._requireRunning();
                this.identity.authorize(session.sessionId, 'agent', { roles: ['agent', 'admin', 'supervisor'], runId: this.runId });
            }
            const result = await this.rpcBoundary.call(request, { identity: agentIdentity(session) });
            if (result.ok) this.events.publish({ id: `transport-rpc:${this.runId}:${++this.projectionSequence}`, runId: this.runId, type: 'coordinator.rpc.completed', source: 'mct.transport-host', payload: { type: operation.type, requestId: result.meta?.commandId ?? request.requestId ?? null }, revision: result.meta?.revision ?? null });
            return result;
        } catch (error) { return this._error(error, request); }
    }

    async sendMessage(request = {}) {
        try {
            const message = normalizeMessage(request.message ?? request.payload?.message ?? request.input);
            return await this.rpc({ ...request, type: 'message.send', method: undefined, payload: { message } });
        } catch (error) { return this._error(error, request); }
    }

    async inbox(request = {}) {
        return await this.rpc({ ...request, type: 'message.inbox', method: undefined, filter: request.filter ?? request.input ?? {} });
    }

    async ackMessage(request = {}) {
        const payload = request.payload ?? request.input ?? { messageId: request.messageId, stage: request.stage };
        return await this.rpc({ ...request, type: 'message.ack', method: undefined, payload });
    }

    async submitEvidence(request = {}) {
        try {
            this._assertRun(request.runId);
            this._requireRunning();
            const service = this.identity.authenticateService({ serviceId: request.serviceId, credential: request.credential ?? request.token ?? null, runId: this.runId });
            if (!service.roles.includes('verifier')) throw new TransportHostError('FORBIDDEN', 'Evidence producers require the registered verifier role.');
            if (request.verify !== undefined) throw new TransportHostError('INVALID_INPUT', 'Submit evidence.record facts and request task.verify separately.');
            const result = await this.rpcBoundary.call({ ...request, type: 'evidence.record', method: undefined, payload: request.payload ?? { evidence: request.evidence ?? [] } }, {
                identity: { actorId: service.serviceId, serviceId: service.serviceId, kind: 'service', roles: [...service.roles] },
            });
            if (result.ok) this.events.publish({ id: `transport-evidence:${this.runId}:${++this.projectionSequence}`, runId: this.runId, type: 'evidence.received', source: 'mct.transport-host', payload: { serviceId: service.serviceId, requestId: result.meta?.commandId ?? request.requestId ?? null }, revision: result.meta?.revision ?? null });
            return result;
        } catch (error) { return this._error(error, request); }
    }

    publish(event, context = {}) { return this.events.publish({ ...event, runId: event?.runId ?? this.runId }, context); }
    snapshot(query = {}) { return this.events.snapshot({ ...query, runId: query.runId ?? this.runId }); }
    runRecord() {
        return { runId: this.runId, processId: this.processId, status: this.status, startedAt: this.startedAt, endedAt: this.endedAt, activeAgentIds: this.identity.listAgents().filter(agent => agent.connected).map(agent => agent.agentId), eventSequence: this.events.sequence, failure: clone(this.failure) };
    }
    health() { return { ok: !['failed'].includes(this.status), run: this.runRecord(), identity: this.identity.snapshot() }; }
}

export { RUN_STATES };
export default MctTransportHost;
