// Short real-Minecraft coordination trial.
// Starts a MindServer, connects two real Mineflayer clients to the ordinary
// creative server, runs task/lease/heartbeat/evidence verification, then an
// all-of barrier using evidence read from the live inventories/positions.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { io } from 'socket.io-client';
import mineflayer from 'mineflayer';
import { createMindServer, registerAgent } from '../../src/mindcraft/mindserver.js';
import { RconClient } from './rcon-client.mjs';

const root = new URL('../../', import.meta.url).pathname.replace(/^\//, '').replaceAll('/', '\\');
const PORT = Number(process.env.MCT_COORD_PORT || 8080);
const MC_PORT = Number(process.env.MCT_MINECRAFT_PORT || 25586);
const RCON_PORT = Number(process.env.MCT_RCON_PORT || 25575);
const names = ['CoordLiveA', 'CoordLiveB'];
const runId = process.env.MCT_COORD_RUN_ID || `coordination-real-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const evidenceDir = join(root, 'run', 'evidence', runId);
mkdirSync(evidenceDir, { recursive: true });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = async (predicate, timeout = 15000, label = 'condition') => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
        const value = await predicate();
        if (value) return value;
        await sleep(100);
    }
    throw new Error(`Timed out waiting for ${label}`);
};
const rpc = (socket, event, payload = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} timed out`)), 10000);
    socket.emit(event, payload, result => {
        clearTimeout(timer);
        if (result?.error) reject(new Error(`${event}: ${result.error}`));
        else resolve(result);
    });
});
const login = (socket, name) => new Promise((resolve, reject) => {
    socket.once('connect', () => {
        socket.emit('login-agent', name);
        setTimeout(resolve, 80);
    });
    socket.once('connect_error', reject);
});
const inventoryEvidence = bot => {
    const counts = {};
    for (const item of bot.inventory.items()) counts[item.name] = (counts[item.name] || 0) + item.count;
    return { type: 'inventory', data: { cobblestone: counts.cobblestone || 0, ...counts } };
};
const positionEvidence = bot => ({
    type: 'position', data: { x: Math.floor(bot.entity.position.x), y: Math.floor(bot.entity.position.y), z: Math.floor(bot.entity.position.z) },
});
const botSpawn = bot => new Promise((resolve, reject) => {
    bot.once('spawn', resolve);
    bot.once('error', reject);
    bot.once('kicked', reason => reject(new Error(`kicked: ${reason}`)));
});

const results = { runId, server: { port: PORT, minecraftPort: MC_PORT }, checks: [], events: [] };
let server;
let rcon;
const sockets = [];
const bots = [];
const pass = (name, details = {}) => { results.checks.push({ name, status: 'PASS', ...details }); };
try {
    // Register authenticated socket identities before the clients log in.
    for (const name of names) registerAgent({ profile: { name } }, null);
    server = createMindServer(false, PORT);
    await new Promise(resolve => server.once('listening', resolve));

    for (const name of names) {
        const socket = io(`http://127.0.0.1:${PORT}`, { reconnection: false });
        sockets.push(socket);
        await login(socket, name);
    }
    pass('MindServer and authenticated agent sockets ready');

    // Connect sequentially: the bundled Fabric 1.20.1 server can trip its
    // LegacyRandomSource guard when two login packets arrive in the same tick.
    for (const name of names) {
        const bot = mineflayer.createBot({ host: '127.0.0.1', port: MC_PORT, username: name, version: '1.20.1' });
        bots.push(bot);
        await botSpawn(bot);
        await sleep(500);
    }
    pass('two real Mineflayer clients spawned', { players: names });

    rcon = new RconClient({ password: 'mct-observability', port: RCON_PORT });
    await rcon.connect();
    await rcon.command(`op ${names[0]}`);
    await rcon.command(`op ${names[1]}`);
    await rcon.command(`clear ${names[0]}`);
    await rcon.command(`clear ${names[1]}`);
    await rcon.command(`give ${names[0]} minecraft:cobblestone 3`);
    await rcon.command(`tp ${names[1]} 12 80 12`);
    await waitFor(() => bots[0].inventory.items().some(item => item.name === 'cobblestone' && item.count >= 3), 10000, 'live inventory update');
    await waitFor(() => Math.floor(bots[1].entity.position.x) === 12, 10000, 'live position update');
    const inv = inventoryEvidence(bots[0]);
    const pos = positionEvidence(bots[1]);
    pass('Minecraft evidence observed', { inventory: inv.data, position: pos.data });

    const taskA = await rpc(sockets[0], 'coordination-create-task', {
        id: 'real.collect.cobble', objective: 'Collect three cobblestone in the live inventory',
        capabilities: ['collect'], acceptance: [{ type: 'inventory', key: 'cobblestone', min: 3 }], priority: 5,
    });
    let task = taskA.result;
    task = (await rpc(sockets[0], 'coordination-mark-ready', { id: task.id, expectedRevision: task.revision })).result;
    task = (await rpc(sockets[0], 'coordination-claim-task', { id: task.id, ttlMs: 12000, expectedRevision: task.revision })).result;
    const leaseId = task.lease.id;
    task = (await rpc(sockets[0], 'coordination-start-task', { id: task.id, leaseId, actionId: 'real-collect-action', expectedRevision: task.revision })).result;
    task = (await rpc(sockets[0], 'coordination-heartbeat', { id: task.id, leaseId, actionId: 'real-collect-action', expectedRevision: task.revision })).result;
    assert.equal(task.state, 'running');
    pass('task claim/start/heartbeat on live server', { taskId: task.id, heartbeatCount: task.action.heartbeatCount });

    const verify = await rpc(sockets[0], 'coordination-verify-task', {
        id: task.id, leaseId, expectedRevision: task.revision, evidence: [inv],
    });
    assert.equal(verify.result.verified, true);
    assert.equal(verify.result.task.state, 'verified');
    pass('evidence verification accepted actual inventory', { taskId: task.id, evidence: inv });

    const barrier = (await rpc(sockets[0], 'coordination-create-barrier', {
        id: 'real.checkpoint.1', type: 'all_of', members: names,
    })).result;
    const signalA = (await rpc(sockets[0], 'coordination-signal-barrier', { id: barrier.id })).result;
    assert.equal(signalA.state, 'waiting');
    const signalB = (await rpc(sockets[1], 'coordination-signal-barrier', { id: barrier.id })).result;
    assert.equal(signalB.state, 'released');
    pass('all-of barrier released only after both authenticated agents signaled', { barrier: signalB });

    const state = await rpc(sockets[0], 'coordination-state');
    const liveTask = state.tasks.find(item => item.id === 'real.collect.cobble');
    const liveBarrier = state.barriers.find(item => item.id === 'real.checkpoint.1');
    assert.equal(liveTask.state, 'verified');
    assert.equal(liveBarrier.state, 'released');
    results.events = state.events;
    results.summary = { taskState: liveTask.state, barrierState: liveBarrier.state, eventCount: state.events.length };
    pass('coordination state matches expected terminal states', results.summary);

    // Anonymous socket must not read the coordination state.
    const anonymous = io(`http://127.0.0.1:${PORT}`, { reconnection: false });
    const denied = await new Promise(resolve => {
        const timer = setTimeout(() => resolve({ error: 'timeout' }), 5000);
        anonymous.emit('coordination-state', {}, value => { clearTimeout(timer); resolve(value); });
    });
    anonymous.close();
    assert.match(denied.error || '', /Log in as an agent/);
    pass('anonymous coordination-state request denied');
} catch (error) {
    results.error = error.stack || String(error);
    throw error;
} finally {
    results.finishedAt = new Date().toISOString();
    writeFileSync(join(evidenceDir, 'coordination-real-result.json'), JSON.stringify(results, null, 2));
    for (const bot of bots) bot.quit();
    for (const socket of sockets) socket.close();
    rcon?.close();
    await new Promise(resolve => server?.close(() => resolve()) || resolve());
}
for (const check of results.checks) console.log(`PASS ${check.name}`);
console.log(JSON.stringify({ runId, checks: results.checks.length, summary: results.summary, evidence: join(evidenceDir, 'coordination-real-result.json') }, null, 2));
process.exit(0);
