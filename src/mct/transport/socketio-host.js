import express from 'express';
import { createServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { MctTransportHost } from './mct-transport-host.js';
import { fail, TransportHostError } from './common.js';

function jsonResponse(response, value) {
    response.status(value?.ok === false ? 400 : 200).json(value);
}

/** Network serialization only. Domain state is owned by the injected authority. */
export class MctSocketIoHost {
    constructor({ host = '127.0.0.1', port = 0, transport = null, transportOptions = {}, cors = { origin: '*' } } = {}) {
        this.host = host;
        this.port = Number(port);
        this.transport = transport ?? new MctTransportHost(transportOptions);
        this.app = express();
        this.httpServer = createServer(this.app);
        this.io = new SocketIOServer(this.httpServer, { cors });
        this.started = false;
        this.connections = new Map();
        this.lifecycleHandlers = {};
        this._configure();
    }

    setLifecycleHandlers(handlers = {}) { this.lifecycleHandlers = { ...handlers }; }

    _http(operation) {
        return async (request, response) => {
            try { jsonResponse(response, await operation(request)); }
            catch (error) { jsonResponse(response, fail(error, { runId: this.transport.runId, requestId: request.body?.requestId ?? null })); }
        };
    }

    _configure() {
        this.app.use(express.json({ limit: '512kb' }));
        this.app.get('/health', this._http(() => this.transport.health()));
        this.app.get('/snapshot', this._http(request => this.transport.snapshot(request.query ?? {})));
        this.app.post('/lifecycle/:action', this._http(async request => {
            const action = request.params.action;
            const handler = this.lifecycleHandlers[action];
            if (handler) return await handler(request.body ?? {});
            if (action === 'start') return await this.transport.start();
            if (action === 'pause') return await this.transport.requestPause(request.body?.reason);
            if (action === 'resume') return await this.transport.resume();
            if (action === 'stop') return await this.transport.stop(request.body?.reason);
            throw new TransportHostError('NOT_FOUND', `Unknown lifecycle action ${action}.`);
        }));
        this.app.post('/rpc', this._http(request => this.transport.rpc(request.body ?? {})));
        this.app.post('/message', this._http(request => this.transport.sendMessage(request.body ?? {})));
        this.app.post('/inbox', this._http(request => this.transport.inbox(request.body ?? {})));
        this.app.post('/inbox/ack', this._http(request => this.transport.ackMessage(request.body ?? {})));
        this.app.post('/evidence', this._http(request => this.transport.submitEvidence(request.body ?? {})));
        this.io.on('connection', socket => { void this._connectSocket(socket); });
    }

    _socketReply(socket, event, operation) {
        return async input => {
            try { socket.emit(event, await operation(input ?? {})); }
            catch (error) { socket.emit(event, fail(error, { runId: this.transport.runId, requestId: input?.requestId ?? null })); }
        };
    }

    async _connectSocket(socket) {
        try {
            const auth = socket.handshake.auth ?? {};
            const connected = await this.transport.connect({
                agentId: auth.agentId, credential: auth.credential ?? auth.token ?? null,
                // Socket.IO opaque IDs are not themselves domain IDs.
                connectionId: `socket:${socket.id}`, clientVersion: auth.clientVersion ?? null,
                metadata: auth.metadata ?? {},
            });
            if (!connected.ok) {
                socket.emit('transport.error', connected);
                socket.disconnect(true);
                return;
            }
            const sessionId = connected.value.session.sessionId;
            this.connections.set(socket.id, sessionId);
            socket.on('message', this._socketReply(socket, 'message.result', input => this.transport.sendMessage({ ...input, sessionId })));
            socket.on('rpc', this._socketReply(socket, 'rpc.result', input => this.transport.rpc({ ...input, sessionId })));
            socket.on('inbox', this._socketReply(socket, 'inbox.result', input => this.transport.inbox({ ...input, sessionId })));
            socket.on('inbox.ack', this._socketReply(socket, 'inbox.ack.result', input => this.transport.ackMessage({ ...input, sessionId })));
            socket.on('evidence', this._socketReply(socket, 'evidence.result', input => this.transport.submitEvidence(input)));
            socket.on('snapshot', this._socketReply(socket, 'snapshot.result', input => this.transport.snapshot(input)));
            socket.on('disconnect', async reason => {
                const id = this.connections.get(socket.id);
                this.connections.delete(socket.id);
                if (id) await this.transport.disconnect(id, reason || 'socket_disconnect');
            });
            // Connected is a session fact, not message delivery or model consumption.
            socket.emit('transport.connected', connected.value);
        } catch (error) {
            socket.emit('transport.error', fail(error, { runId: this.transport.runId }));
            socket.disconnect(true);
        }
    }

    async listen() {
        if (this.started) return this.address();
        const result = await this.transport.start();
        if (!result.ok) throw new TransportHostError(result.error?.code ?? 'UNAVAILABLE', result.error?.message ?? 'Transport start failed.');
        try {
            await new Promise((resolve, reject) => {
                const onError = error => { this.httpServer.off('listening', onListening); reject(error); };
                const onListening = () => { this.httpServer.off('error', onError); resolve(); };
                this.httpServer.once('error', onError);
                this.httpServer.once('listening', onListening);
                this.httpServer.listen(this.port, this.host);
            });
        } catch (error) {
            await this.transport.stop('listen_failed');
            throw error;
        }
        this.started = true;
        return this.address();
    }

    address() {
        const address = this.httpServer.address();
        return typeof address === 'string' ? { address } : { host: address?.address ?? this.host, port: address?.port ?? this.port };
    }

    async close(reason = 'transport_host_closed') {
        for (const socket of this.io.sockets.sockets.values()) socket.disconnect(true);
        await new Promise(resolve => this.io.close(() => resolve()));
        if (this.httpServer.listening) await new Promise(resolve => this.httpServer.close(() => resolve()));
        await this.transport.stop(reason);
        this.started = false;
        return { closed: true };
    }
}

export function createMctSocketIoHost(options) { return new MctSocketIoHost(options); }
export default MctSocketIoHost;
