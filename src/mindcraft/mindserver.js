import { Server } from 'socket.io';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mindcraft from './mindcraft.js';
import { readFileSync } from 'fs';
import { TelemetryStore } from './telemetry_store.js';
import { VoteBook } from './votes.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Mindserver is:
// - central hub for communication between all agent processes
// - api to control from other languages and remote users
// - host for webapp
// - keeper of votes among agents (votes.js): one shared state all agents see

let io;
let server;
let telemetryStore;
const agent_connections = {};
const agent_listeners = [];
// A disconnected agent stays a voter this long, enough for a process restart.
const VOTER_GRACE_MS = 45000;
// Resolutions from this far back are resent to an agent that logs in again.
const VOTE_RESEND_MS = 10 * 60000;
const leaveTimers = new Map();
// Each resolution reaches every voter's socket; telemetry records it once.
const votes = new VoteBook({
    onResolved: vote => {
        for (const name of vote.voters) agent_connections[name]?.socket?.emit('vote-resolved', vote);
        telemetryStore?.record({ kind: 'vote.resolved', source: 'mindserver', origin: 'mindserver',
            payload: { id: vote.id, kind: vote.kind, subject: vote.subject, status: vote.status, outcome: vote.outcome, summary: vote.summary, ballots: vote.ballots } });
    }
});

const settings_spec = JSON.parse(readFileSync(path.join(__dirname, 'public/settings_spec.json'), 'utf8'));

class AgentConnection {
    constructor(settings, viewer_port) {
        this.socket = null;
        this.settings = settings;
        this.in_game = false;
        this.full_state = null;
        this.viewer_port = viewer_port;
    }
    setSettings(settings) {
        this.settings = settings;
    }
}

export function registerAgent(settings, viewer_port) {
    let agentConnection = new AgentConnection(settings, viewer_port);
    agent_connections[settings.profile.name] = agentConnection;
    return agentConnection;
}

export function logoutAgent(agentName) {
    if (agent_connections[agentName]) {
        agent_connections[agentName].in_game = false;
        agentsStatusUpdate();
    }
}

// Initialize the server
export function createMindServer(host_public = false, port = 8080) {
    const app = express();
    server = http.createServer(app);
    io = new Server(server);
    telemetryStore = new TelemetryStore({ enabled: globalThis.process?.env?.MCT_TELEMETRY === '1' });

    // Small polling bridge for a future Fabric observer. It exposes only the
    // redacted, bounded telemetry buffer; agent behavior does not depend on a
    // client consuming it.
    app.get('/mct/observability/snapshot', (req, res) => {
        if (!telemetryStore?.enabled) return res.status(404).json({ error: 'telemetry_disabled' });
        const after = Number.parseInt(req.query.after || '0', 10);
        res.json(telemetryStore.snapshot(Number.isFinite(after) ? after : 0,
            typeof req.query.run_id === 'string' ? req.query.run_id : null));
    });

    // Serve static files
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    app.use(express.static(path.join(__dirname, 'public')));

    // Texture proxy: resolve item/block textures using minecraft-assets with version fallback
    app.get('/assets/item/:agent/:name.png', async (req, res) => {
        try {
            const agentName = req.params.agent;
            const rawName = req.params.name;
            const itemName = String(rawName).toLowerCase();
            const conn = agent_connections[agentName];
            const preferred = conn?.settings?.minecraft_version;
            const candidates = [];
            if (preferred && preferred !== 'auto') candidates.push(preferred);
            candidates.push('1.21.8');

            // Lazy import to avoid ESM/CJS conflicts
            const mod = await import('minecraft-assets');
            const mcAssetsFactory = mod.default || mod;

            for (const ver of candidates) {
                try {
                    const assets = mcAssetsFactory(ver);
                    // Prefer items path first, then blocks
                    const item = assets.items[itemName];
                    const block = assets.blocks[itemName];
                    const tex = assets.textureContent?.[itemName]?.texture
                        || (item ? assets.textureContent?.[itemName]?.texture : null)
                        || (block ? assets.textureContent?.[itemName]?.texture : null);
                    if (tex) {
                        // textureContent already provides a data URL in many versions
                        if (tex.startsWith('data:image')) {
                            const base64 = tex.split(',')[1];
                            const img = globalThis.Buffer.from(base64, 'base64');
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(img);
                        }
                    }
                    // If textureContent missing, try static path resolution inside package
                    // Helps with some strange blocks like Leaf Litter
                    const guessPaths = [];
                    const base = assets.directory;
                    guessPaths.push(path.join(base, 'items', `${itemName}.png`));
                    guessPaths.push(path.join(base, 'blocks', `${itemName}.png`));
                    for (const p of guessPaths) {
                        try {
                            const fsMod = await import('fs');
                            const buf = fsMod.readFileSync(p);
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(buf);
                        } catch { /* ignore */ }
                    }
                } catch { /* ignore */ }
            }
            // Not found, fallback svg
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(404).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">?</text></svg>');
        } catch (e) {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(500).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">!</text></svg>');
        }
    });

    // Socket.io connection handling
    io.on('connection', (socket) => {
        let curAgentName = null;
        console.log('Client connected');

        agentsStatusUpdate(socket);

        socket.on('create-agent', async (settings, callback) => {
            console.log('API create agent...');
            for (let key in settings_spec) {
                if (!(key in settings)) {
                    if (settings_spec[key].required) {
                        callback({ success: false, error: `Setting ${key} is required` });
                        return;
                    }
                    else {
                        settings[key] = settings_spec[key].default;
                    }
                }
            }
            for (let key in settings) {
                if (!(key in settings_spec)) {
                    delete settings[key];
                }
            }
            if (settings.profile?.name) {
                if (settings.profile.name in agent_connections) {
                    callback({ success: false, error: 'Agent already exists' });
                    return;
                }
                let returned = await mindcraft.createAgent(settings);
                callback({ success: returned.success, error: returned.error });
                let name = settings.profile.name;
                if (!returned.success && agent_connections[name]) {
                    mindcraft.destroyAgent(name);
                    delete agent_connections[name];
                }
                agentsStatusUpdate();
            }
            else {
                console.error('Agent name is required in profile');
                callback({ success: false, error: 'Agent name is required in profile' });
            }
        });

        socket.on('get-settings', (agentName, callback) => {
            if (agent_connections[agentName]) {
                callback({ settings: agent_connections[agentName].settings });
            } else {
                callback({ error: `Agent '${agentName}' not found.` });
            }
        });

        socket.on('connect-agent-process', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agentsStatusUpdate();
            }
        });

        socket.on('login-agent', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agent_connections[agentName].in_game = true;
                curAgentName = agentName;
                agentsStatusUpdate();
                // back within the grace period: still a voter
                clearTimeout(leaveTimers.get(agentName)); leaveTimers.delete(agentName);
                // a restarted process lost the vote notices it had queued, and may
                // have missed a resolution while its socket was down: resend them
                for (const vote of votes.find({ voter: agentName })) {
                    if (vote.status === 'open' && !vote.ballots[agentName]) socket.emit('vote-created', vote);
                    else if (vote.status !== 'open' && Date.now() - vote.resolved_at < VOTE_RESEND_MS) socket.emit('vote-resolved', vote);
                }
            }
            else {
                console.warn(`Unregistered agent ${agentName} tried to login`);
            }
        });

        socket.on('disconnect', () => {
            if (agent_connections[curAgentName]) {
                console.log(`Agent ${curAgentName} disconnected`);
                agent_connections[curAgentName].in_game = false;
                agent_connections[curAgentName].socket = null;
                agentsStatusUpdate();
                // an agent that has not come back within the grace period stops
                // counting as a voter, so it cannot hold a unanimous vote open
                const name = curAgentName;
                clearTimeout(leaveTimers.get(name));
                const timer = setTimeout(() => { leaveTimers.delete(name); if (!agent_connections[name]?.in_game) votes.dropVoter(name); }, VOTER_GRACE_MS);
                timer.unref?.();
                leaveTimers.set(name, timer);
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
        });

        socket.on('chat-message', (agentName, json) => {
            if (!agent_connections[agentName]) {
                console.warn(`Agent ${agentName} tried to send a message but is not logged in`);
                return;
            }
            // The recipient's socket is null while its process restarts; a message
            // in flight then crashed the whole MindServer and every agent with it.
            const target = agent_connections[agentName].socket;
            if (!target) {
                console.warn(`${curAgentName} -> ${agentName}: recipient is reconnecting, message dropped.`);
                return;
            }
            console.log(`${curAgentName} sending message to ${agentName}: ${json.message}`);
            target.emit('chat-message', curAgentName, json);
        });

        socket.on('set-agent-settings', (agentName, settings) => {
            const agent = agent_connections[agentName];
            if (agent) {
                agent.setSettings(settings);
                agent.socket?.emit('restart-agent');
            }
        });

        socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            agent_connections[agentName]?.socket?.emit('restart-agent');
        });

        socket.on('stop-agent', (agentName) => {
            mindcraft.stopAgent(agentName);
        });

        socket.on('start-agent', (agentName) => {
            mindcraft.startAgent(agentName);
        });

        socket.on('destroy-agent', (agentName) => {
            if (agent_connections[agentName]) {
                mindcraft.destroyAgent(agentName);
                delete agent_connections[agentName];
            }
            agentsStatusUpdate();
        });

        socket.on('stop-all-agents', () => {
            console.log('Killing all agents');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
        });

        socket.on('shutdown', () => {
            console.log('Shutting down');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
            // wait 2 seconds
            setTimeout(() => {
                console.log('Exiting MindServer');
                globalThis.process.exit(0);
            }, 2000);
            
        });

		socket.on('send-message', (agentName, data) => {
			if (!agent_connections[agentName]) {
				console.warn(`Agent ${agentName} not in game, cannot send message via MindServer.`);
                return;
			}
			try {
                agent_connections[agentName].socket.emit('send-message', data);
			} catch (error) {
				console.error('Error: ', error);
			}
		});

        socket.on('bot-output', (agentName, message) => {
            io.emit('bot-output', agentName, message);
        });

        socket.on('telemetry-event', (event) => {
            const recorded = telemetryStore?.record(event);
            if (recorded) io.emit('telemetry-event', recorded);
        });

        // Votes. Voters default to every agent in game; the creator is one of them.
        socket.on('create-vote', (spec, callback) => {
            const voters = spec.voters?.length ? spec.voters
                : Object.entries(agent_connections).filter(([, c]) => c.in_game).map(([n]) => n);
            const res = votes.create({ ...spec, creator: curAgentName || spec.creator, voters });
            if (res.vote) {
                telemetryStore?.record({ kind: 'vote.created', source: 'mindserver', origin: 'mindserver', agent_id: res.vote.creator,
                    payload: { id: res.vote.id, kind: res.vote.kind, subject: res.vote.subject, question: res.vote.question, voters: res.vote.voters, rule: res.vote.rule, options: res.vote.options } });
                // every voter hears about a new vote, like a group message
                for (const name of res.vote.voters) agent_connections[name]?.socket?.emit('vote-created', res.vote);
            }
            callback?.(res);
        });
        socket.on('cast-vote', (spec, callback) => {
            const res = votes.cast({ ...spec, voter: curAgentName || spec.voter });
            if (res.vote && !res.error)
                telemetryStore?.record({ kind: 'vote.cast', source: 'mindserver', origin: 'mindserver', agent_id: curAgentName || spec.voter,
                    payload: { id: spec.id, choice: String(spec.choice || '').toLowerCase(), reason: spec.reason || '' } });
            callback?.(res);
        });
        socket.on('list-votes', (filter, callback) => {
            callback?.({ votes: votes.find(filter || {}) });
        });
        socket.on('close-vote', (spec, callback) => {
            const present = Object.entries(agent_connections).filter(([, c]) => c.in_game).map(([n]) => n);
            callback?.(votes.close({ ...spec, by: curAgentName || spec.by, present }));
        });

        socket.on('listen-to-agents', () => {
            addListener(socket);
        });
    });

    if (host_public) {
        console.log('Public hosting not supported yet. Using localhost.');
    }
    // Bind explicitly to IPv4 loopback so local Fabric clients and Node tools
    // resolve the same endpoint; this remains local-only and is not public
    // exposure.
    const host = '127.0.0.1';
    server.listen(port, host, () => {
        console.log(`MindServer running on port ${port} on host ${host}`);
        if (telemetryStore?.enabled) {
            console.log(`MCT telemetry enabled: ${telemetryStore.dir}`);
            startTelemetryPolling();
        }
    });

    return server;
}

function agentsStatusUpdate(socket) {
    if (!socket) {
        socket = io;
    }
    let agents = [];
    for (let agentName in agent_connections) {
        const conn = agent_connections[agentName];
        agents.push({
            name: agentName, 
            in_game: conn.in_game,
            viewerPort: conn.viewer_port,
            socket_connected: !!conn.socket
        });
    };
    socket.emit('agents-status', agents);
}


let listenerInterval = null;
let telemetryInterval = null;
let telemetryPollActive = false;
let stateCollectionPromise = null;
const configuredStateRequestTimeoutMs = Number.parseInt(process.env.MCT_STATE_REQUEST_TIMEOUT_MS || '800', 10);
const stateRequestTimeoutMs = Number.isFinite(configuredStateRequestTimeoutMs)
    ? Math.max(100, configuredStateRequestTimeoutMs) : 800;
const stateRequestErrors = new Map();

function requestAgentState(agentName, agent) {
    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(result);
        };
        const timer = setTimeout(() => finish({ error: 'timeout' }), stateRequestTimeoutMs);
        if (!agent.socket || agent.socket.disconnected) {
            finish({ error: 'disconnected' });
            return;
        }
        try {
            agent.socket.emit('get-full-state', state => {
                finish(state ? { state } : { error: 'empty_response' });
            });
        } catch (error) {
            finish({ error: 'request_error', message: String(error?.message || error) });
        }
    });
}

async function collectAgentStates() {
    if (stateCollectionPromise) return stateCollectionPromise;
    stateCollectionPromise = (async () => {
    const states = {};
    const pending = Object.entries(agent_connections)
        .filter(([, agent]) => agent.in_game)
        .map(async ([agentName, agent]) => [agentName, await requestAgentState(agentName, agent)]);
    for (const [agentName, result] of await Promise.all(pending)) {
        if (result.state) {
            states[agentName] = result.state;
            stateRequestErrors.delete(agentName);
        } else {
            states[agentName] = { error: result.error };
            if (stateRequestErrors.get(agentName) !== result.error) {
                stateRequestErrors.set(agentName, result.error);
                telemetryStore?.record({
                    kind: `agent.state_request_${result.error}`,
                    source: 'mindserver',
                    agent_id: agentName,
                    entity_id: agentName,
                    origin: 'mindserver',
                    payload: { timeout_ms: stateRequestTimeoutMs, error: result.message || result.error }
                });
            }
        }
    }
    return states;
    })().finally(() => { stateCollectionPromise = null; });
    return stateCollectionPromise;
}

function startTelemetryPolling() {
    if (telemetryInterval) return;
    telemetryInterval = setInterval(async () => {
        if (telemetryPollActive) return;
        telemetryPollActive = true;
        try {
            const states = await collectAgentStates();
            for (const [agentName, state] of Object.entries(states)) {
                if (!state || state.error) continue;
                const gameplay = state.gameplay || {};
                telemetryStore.record({
                    kind: 'agent.state_snapshot',
                    source: 'mindserver',
                    agent_id: agentName,
                    entity_id: agentName,
                    dimension: gameplay.dimension || null,
                    world_tick: gameplay.worldTick ?? null,
                    origin: 'minecraft',
                    payload: state
                });
            }
        } finally {
            telemetryPollActive = false;
        }
    }, 1000);
    telemetryInterval.unref?.();
}

function addListener(listener_socket) {
    agent_listeners.push(listener_socket);
    if (agent_listeners.length === 1) {
        listenerInterval = setInterval(async () => {
            const states = await collectAgentStates();
            for (let listener of agent_listeners) {
                listener.emit('state-update', states);
            }
        }, 1000);
    }
}

function removeListener(listener_socket) {
    agent_listeners.splice(agent_listeners.indexOf(listener_socket), 1);
    if (agent_listeners.length === 0) {
        clearInterval(listenerInterval);
        listenerInterval = null;
    }
}

// Optional: export these if you need access to them from other files
export const getIO = () => io;
export const getServer = () => server;
export const numStateListeners = () => agent_listeners.length;
export const getTelemetryStore = () => telemetryStore;
export const getVoteBook = () => votes;
export const collectAgentStatesForTest = collectAgentStates;
