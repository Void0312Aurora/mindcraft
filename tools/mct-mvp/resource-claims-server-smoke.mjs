import assert from 'node:assert/strict';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { io } from 'socket.io-client';

process.env.MCT_TELEMETRY = '1';
process.env.MCT_RUN_ID = `resource-claims-server-${Date.now()}`;
const { createMindServer, registerAgent, getTelemetryStore } = await import('../../src/mindcraft/mindserver.js');

const server = createMindServer(false, 18132);
await once(server, 'listening');
registerAgent({ profile: { name: 'MCT_A' } }, 0);
registerAgent({ profile: { name: 'MCT_B' } }, 0);
const a = io('http://127.0.0.1:18132', { reconnection: false });
const b = io('http://127.0.0.1:18132', { reconnection: false });
const connect = async (client, name) => {
    await once(client, 'connect');
    client.emit('connect-agent-process', name);
    client.emit('login-agent', name);
};
const request = (client, event, payload) => new Promise(resolve => client.emit(event, payload, resolve));

try {
    await Promise.all([connect(a, 'MCT_A'), connect(b, 'MCT_B')]);
    const first = await request(a, 'claim-resource', {
        resource_type: 'spruce_log', resource_group: 'wood', dimension: 'overworld',
        position: { x: 0, y: 100, z: 0 }, exclusion_radius: 5,
    });
    assert.equal(first.granted, true);
    const renewed = await request(a, 'renew-resource', { token: first.token, ttl_ms: 20_000 });
    assert.equal(renewed.renewed, true);
    const denied = await request(b, 'claim-resource', {
        resource_type: 'spruce_log', resource_group: 'wood', dimension: 'overworld',
        position: { x: 3, y: 100, z: 2 }, exclusion_radius: 5,
    });
    assert.equal(denied.granted, false);
    assert.equal(denied.owner, 'MCT_A');
    const released = await request(a, 'release-resource', { token: first.token });
    assert.equal(released.released, 1);
    const afterRelease = await request(b, 'claim-resource', {
        resource_type: 'spruce_log', resource_group: 'wood', dimension: 'overworld',
        position: { x: 3, y: 100, z: 2 }, exclusion_radius: 5,
    });
    assert.equal(afterRelease.granted, true);
    const snapshot = getTelemetryStore().snapshot();
    assert.ok(snapshot.events.some(event => event.kind === 'resource.claimed'));
    assert.ok(snapshot.events.some(event => event.kind === 'resource.denied'));
    assert.ok(snapshot.events.some(event => event.kind === 'resource.renewed'));
    assert.ok(snapshot.events.some(event => event.kind === 'resource.released'));
    console.log(JSON.stringify({ ok: true, events: snapshot.events.length }));
} finally {
    a.close();
    b.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(getTelemetryStore().dir, { recursive: true, force: true });
}

