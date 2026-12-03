// Test-start gate only: the actual native observer must report a snapshot it applied.
// No game/model strategy, evidence grants or coordination writes.
export function awaitNativeObserver({ httpServer, runId, agentIds, minimumSequence = 1, timeoutMs = 180000, signal = null, onRequest = null } = {}) {
    if (!httpServer?.on || !runId || !agentIds?.length) throw new TypeError('Explicit server, run and participants required.');
    let off;
    const promise = new Promise((resolve, reject) => {
        let timer, settled = false;
        const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); httpServer.removeListener('request', listen); signal?.removeEventListener('abort', abort); error ? reject(error) : resolve(result); };
        const abort = () => finish(Object.assign(new Error('Observer preflight cancelled.'), { code: 'OBSERVER_PREFLIGHT_CANCELLED' }));
        const listen = request => {
            const url = new URL(request.url, 'http://127.0.0.1');
            if (request.method !== 'GET' || url.pathname !== '/snapshot') return;
            const headers = request.headers, appliedRun = headers['x-mct-applied-run'], appliedAgents = String(headers['x-mct-applied-agent-ids'] ?? '').split(',');
            const received = { at: Date.now(), nativeClient: headers['x-mct-observer'] === 'observatory-client', appliedRun, appliedAgents,
                appliedSequence: Number(headers['x-mct-applied-sequence']), requestedRun: url.searchParams.get('run_id') };
            onRequest?.(received);
            if (received.nativeClient && appliedRun === runId && received.requestedRun === runId && agentIds.every(id => appliedAgents.includes(id)) && Number.isSafeInteger(received.appliedSequence) && received.appliedSequence >= minimumSequence) finish(null, { ...received, verified: true });
        };
        off = () => finish(Object.assign(new Error('Observer preflight stopped.'), { code: 'OBSERVER_PREFLIGHT_CANCELLED' }));
        httpServer.on('request', listen); signal?.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => finish(Object.assign(new Error('Actual native observer did not apply this run and all participants before paid execution.'), { code: 'OBSERVER_PREFLIGHT_TIMEOUT' })), timeoutMs);
        if (signal?.aborted) abort();
    });
    promise.catch(() => {}); // Caller may still be writing the endpoint descriptor.
    return { promise, cancel: () => off?.() };
}
