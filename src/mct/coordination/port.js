import { createId } from '../core/ids.js';
import { requireCoordinationResult } from './task-ref.js';

// The identity is bound by the host, never selected by a model tool payload.
export class LocalCoordinationPort {
    constructor({ authority, identity } = {}) {
        if (!authority?.command || !authority?.query) throw new TypeError('An explicit coordination authority is required.');
        if (!identity?.actorId) throw new TypeError('A bound coordination identity is required.');
        this.authority = authority;
        this.identity = Object.freeze({ ...identity, roles: Object.freeze([...(identity.roles ?? ['agent'])]) });
    }
    command(request) { return this.authority.command({ commandId: createId('coord-command'), ...request }, this.identity); }
    query(request) { return this.authority.query(request, this.identity); }
    subscribe(listener) { return this.authority.subscribe(listener); }
    snapshot() { return this.authority.snapshot(); }
    async request(type, ref, payload = {}, options = {}) { return requireCoordinationResult(await this.command({ type, ref, payload, ...options })); }
}

// Same wire protocol, with transport supplied by the host. No secondary task store.
export class RemoteCoordinationPort {
    constructor({ request, subscribe = null } = {}) {
        if (typeof request !== 'function') throw new TypeError('A remote request transport is required.');
        this.transport = request;
        this.listen = subscribe;
        this.cachedSnapshot = null;
    }
    async command(command) { return this.transport({ commandId: createId('coord-command'), ...command }); }
    async query(query) {
        const result = await this.transport({ ...query, query: true });
        if (result?.ok && query.type === 'coordinator.state') this.cachedSnapshot = result.value;
        return result;
    }
    subscribe(listener) { return this.listen?.(listener) ?? (() => {}); }
    snapshot() { return this.cachedSnapshot; }
    async request(type, ref, payload = {}, options = {}) { return requireCoordinationResult(await this.command({ type, ref, payload, ...options })); }
}
