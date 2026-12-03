import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { awaitNativeObserver } from './observer-preflight.mjs';
const server = createServer((request, response) => response.end('{}'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
    const url = `http://127.0.0.1:${server.address().port}/snapshot?run_id=run:gate`;
    let accepted = false;
    const gate = awaitNativeObserver({ httpServer: server, runId: 'run:gate', agentIds: ['A', 'B'], timeoutMs: 2000 });
    const result = gate.promise.then(value => { accepted = true; return value; });
    const headers = { 'X-MCT-Observer': 'observatory-client', 'X-MCT-Applied-Run': 'run:gate', 'X-MCT-Applied-Agent-Ids': 'A,B', 'X-MCT-Applied-Sequence': '4' };
    for (const patch of [{ 'X-MCT-Observer': 'generic-client' }, { 'X-MCT-Applied-Run': 'run:old' }, { 'X-MCT-Applied-Agent-Ids': 'A' }, { 'X-MCT-Applied-Sequence': '0' }]) { await fetch(url, { headers: { ...headers, ...patch } }); assert.equal(accepted, false); }
    await fetch(url.replace('run:gate', 'run:old'), { headers }); assert.equal(accepted, false);
    await fetch(url, { headers }); assert.equal((await result).verified, true);
    const timed = awaitNativeObserver({ httpServer: server, runId: 'run:none', agentIds: ['C'], timeoutMs: 10 });
    await assert.rejects(timed.promise, { code: 'OBSERVER_PREFLIGHT_TIMEOUT' });
    const cancelled = awaitNativeObserver({ httpServer: server, runId: 'run:none', agentIds: ['C'] }); cancelled.cancel();
    await assert.rejects(cancelled.promise, { code: 'OBSERVER_PREFLIGHT_CANCELLED' });
    assert.equal(server.listenerCount('request'), 1, 'Every gate listener is removed.');
    console.log(JSON.stringify({ ok: true, offline: true, realMinecraft: false, realLlmInvoked: false, checks: 8 }));
} finally { await new Promise(resolve => server.close(resolve)); }
