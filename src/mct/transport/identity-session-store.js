import {
    TransportHostError,
    arrayOfStrings,
    clone,
    nowMs,
    stableId,
    text,
} from './common.js';

const DEFAULT_ROLES = Object.freeze(['agent']);
const SERVICE_ROLES = new Set(['verifier', 'observer', 'admin', 'supervisor']);

function normalizeRoles(roles, fallback = DEFAULT_ROLES) {
    const value = roles === undefined || roles === null ? fallback : roles;
    return arrayOfStrings(value, 'roles');
}

function normalizeAgent(input, options = {}) {
    const raw = typeof input === 'string' ? { agentId: input, ...options } : input;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new TransportHostError('INVALID_INPUT', 'agent registration must be an object.');
    }
    return {
        agentId: stableId(raw.agentId ?? raw.id, 'agentId'),
        roles: normalizeRoles(raw.roles),
        metadata: clone(raw.metadata ?? {}),
        credential: raw.credential ?? raw.token ?? null,
    };
}

/**
 * Run-scoped identity and session registry. It has no socket, HTTP, clock
 * global, or persistence dependency; transports provide connectionId values.
 */
export class IdentitySessionStore {
    constructor({ runId = 'run:transport-smoke', now = () => Date.now(), agents = [], services = [], allowSessionReplacement = true } = {}) {
        this.runId = stableId(runId, 'runId');
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        this.now = now;
        this.allowSessionReplacement = Boolean(allowSessionReplacement);
        this.agents = new Map();
        this.services = new Map();
        this.sessions = new Map();
        this.connectionSessions = new Map();
        this.sequence = 0;
        for (const agent of agents) this.registerAgent(agent);
        for (const service of services) this.registerService(service);
    }

    _next(prefix) { return `${prefix}:${this.runId}:${++this.sequence}`; }

    registerAgent(input, options = {}) {
        const agent = normalizeAgent(input, options);
        if (this.agents.has(agent.agentId)) {
            throw new TransportHostError('DUPLICATE', `Agent ${agent.agentId} is already registered.`, { agentId: agent.agentId });
        }
        this.agents.set(agent.agentId, agent);
        return clone({ ...agent, credential: undefined });
    }

    updateAgent(agentId, patch = {}) {
        const id = stableId(agentId, 'agentId');
        const prior = this.agents.get(id);
        if (!prior) throw new TransportHostError('NOT_FOUND', `No registered agent ${id}.`, { agentId: id });
        const next = {
            ...prior,
            ...clone(patch),
            agentId: id,
            roles: patch.roles === undefined ? prior.roles : normalizeRoles(patch.roles),
            credential: patch.credential ?? patch.token ?? prior.credential,
        };
        this.agents.set(id, next);
        return clone({ ...next, credential: undefined });
    }

    registerService(input, options = {}) {
        const raw = typeof input === 'string' ? { serviceId: input, ...options } : input;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new TransportHostError('INVALID_INPUT', 'service registration must be an object.');
        }
        const serviceId = stableId(raw.serviceId ?? raw.id, 'serviceId');
        const roles = normalizeRoles(raw.roles, ['verifier']);
        if (!roles.some(role => SERVICE_ROLES.has(role))) {
            throw new TransportHostError('INVALID_INPUT', 'service roles must include verifier, observer, admin, or supervisor.');
        }
        if (this.services.has(serviceId)) {
            throw new TransportHostError('DUPLICATE', `Service ${serviceId} is already registered.`, { serviceId });
        }
        const service = { serviceId, roles, metadata: clone(raw.metadata ?? {}), credential: raw.credential ?? raw.token ?? null };
        this.services.set(serviceId, service);
        return clone({ ...service, credential: undefined });
    }

    _assertRun(runId) {
        if (runId !== undefined && runId !== null && runId !== this.runId) {
            throw new TransportHostError('CONFLICT', `Request belongs to run ${runId}, not ${this.runId}.`, {
                expectedRunId: this.runId,
                actualRunId: runId,
            });
        }
    }

    _assertCredential(record, credential, field) {
        if (record.credential !== null && record.credential !== undefined && record.credential !== credential) {
            throw new TransportHostError('FORBIDDEN', `${field} credential is invalid.`);
        }
    }

    connect({ runId = this.runId, agentId, connectionId = null, credential = null, clientVersion = null, metadata = {} } = {}) {
        this._assertRun(runId);
        const id = stableId(agentId, 'agentId');
        const agent = this.agents.get(id);
        if (!agent) throw new TransportHostError('FORBIDDEN', `Agent ${id} is not registered.`, { agentId: id });
        this._assertCredential(agent, credential, 'agent');
        const connection = stableId(connectionId ?? this._next('connection'), 'connectionId');
        const existing = [...this.sessions.values()].find(session => session.agentId === id && session.status === 'connected');
        if (existing && !this.allowSessionReplacement) {
            throw new TransportHostError('CONFLICT', `Agent ${id} already has an active session.`, { agentId: id, sessionId: existing.sessionId });
        }
        if (existing) this.disconnect(existing.sessionId, 'session_replaced');
        const session = {
            sessionId: this._next('session'),
            connectionId: connection,
            runId: this.runId,
            agentId: id,
            roles: [...agent.roles],
            clientVersion: clientVersion === null ? null : String(clientVersion),
            metadata: clone(metadata),
            connectedAt: nowMs(this.now),
            disconnectedAt: null,
            status: 'connected',
            reason: null,
        };
        this.sessions.set(session.sessionId, session);
        this.connectionSessions.set(connection, session.sessionId);
        return clone(session);
    }

    hello(input = {}) { return this.connect(input); }

    disconnect(sessionId, reason = 'client_disconnect') {
        const id = stableId(sessionId, 'sessionId');
        const session = this.sessions.get(id);
        if (!session) return { disconnected: false, sessionId: id };
        if (session.status === 'connected') {
            session.status = 'disconnected';
            session.disconnectedAt = nowMs(this.now);
            session.reason = text(reason) || 'client_disconnect';
            this.connectionSessions.delete(session.connectionId);
        }
        return clone({ disconnected: true, sessionId: id, agentId: session.agentId, runId: session.runId });
    }

    getSession(sessionId, { connectedOnly = false } = {}) {
        const session = this.sessions.get(stableId(sessionId, 'sessionId'));
        if (!session || (connectedOnly && session.status !== 'connected')) {
            throw new TransportHostError('NOT_FOUND', `No ${connectedOnly ? 'connected ' : ''}session ${sessionId}.`, { sessionId });
        }
        return clone(session);
    }

    sessionForConnection(connectionId) {
        const sessionId = this.connectionSessions.get(stableId(connectionId, 'connectionId'));
        return sessionId ? this.getSession(sessionId, { connectedOnly: true }) : null;
    }

    requireSession(sessionId, { runId = this.runId } = {}) {
        const session = this.getSession(sessionId, { connectedOnly: true });
        this._assertRun(runId);
        return session;
    }

    authenticateService({ serviceId, credential = null, runId = this.runId } = {}) {
        this._assertRun(runId);
        const id = stableId(serviceId, 'serviceId');
        const service = this.services.get(id);
        if (!service) throw new TransportHostError('FORBIDDEN', `Service ${id} is not registered.`, { serviceId: id });
        this._assertCredential(service, credential, 'service');
        return clone({ serviceId: service.serviceId, runId: this.runId, roles: service.roles, metadata: service.metadata, kind: 'service' });
    }

    authorize(sessionId, permission, { roles = [], runId = this.runId } = {}) {
        const session = this.requireSession(sessionId, { runId });
        const accepted = Array.isArray(roles) && roles.length ? roles : [permission];
        if (accepted.some(role => session.roles.includes(role) || session.roles.includes('admin') || session.roles.includes('supervisor'))) return session;
        throw new TransportHostError('FORBIDDEN', `${session.agentId} lacks permission ${permission}.`, { agentId: session.agentId, permission });
    }

    listSessions({ status = undefined, agentId = undefined } = {}) {
        return [...this.sessions.values()]
            .filter(session => status === undefined || session.status === status)
            .filter(session => agentId === undefined || session.agentId === agentId)
            .map(clone);
    }

    listAgents() {
        return [...this.agents.values()].map(agent => ({
            agentId: agent.agentId,
            roles: [...agent.roles],
            metadata: clone(agent.metadata),
            connected: [...this.sessions.values()].some(session => session.agentId === agent.agentId && session.status === 'connected'),
        }));
    }

    snapshot() {
        return {
            runId: this.runId,
            agents: this.listAgents(),
            sessions: this.listSessions(),
            services: [...this.services.values()].map(service => ({ serviceId: service.serviceId, roles: [...service.roles], metadata: clone(service.metadata) })),
        };
    }
}

export default IdentitySessionStore;
