import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const runnerSource = await readFile(new URL('./real-800-segmented.mjs', import.meta.url), 'utf8');
const helperSource = runnerSource.slice(0, runnerSource.indexOf('async function main()')).replace(/^import[^\n]*\n/gm, '');
const { createSegmentedRunner } = await import(`data:text/javascript;base64,${Buffer.from(helperSource).toString('base64')}`);

function mockEntry({ mode = 'success' } = {}) {
    const listeners = new Set();
    const calls = { start: 0, stop: 0, leaseRelease: 0, evidence: 0, verify: 0, admits: 0 };
    const logs = [];
    let actionSequence = 0;
    const emit = event => { for (const listener of [...listeners]) listener(event, { runtime: { status: 'running' } }); };
    const bootstrap = {
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        createPlan(input) { return { plan: { id: input.id, taskIds: [input.tasks[0].id] } }; },
        commitPlan() { return { status: 'committed' }; },
        commitTask() { return { status: 'committed' }; },
        acquireTaskLease() { return { id: 'lease:1', planId: 'plan:test', taskId: 'task:test', owner: 'MOCK', ttlMs: 600000 }; },
        releaseTaskLease(input) { calls.leaseRelease++; return { released: true, leaseId: input.leaseId }; },
        recordWorldEvidence(input) { calls.evidence++; return { evidence: [input.evidence] }; },
        verifyTask() { calls.verify++; return { verification: { status: 'passed' }, result: { verified: true } }; },
        admitIntent(input) {
            calls.admits++;
            const actionId = `action:${++actionSequence}`;
            const taskId = input.choice.taskId;
            if (mode === 'failure') {
                emit({ type: 'action.result', id: `event:failure:${actionId}`, payload: { result: { actionId, status: 'failed', capability: 'navigate', error: { code: 'PATH_FAILED', message: 'mock path failed' } }, error: { code: 'PATH_FAILED', message: 'mock path failed' } } });
            } else {
                const result = { actionId, status: 'succeeded', capability: 'navigate', taskId, result: { reached: true } };
                emit({ type: 'action.result', id: `event:result:${actionId}`, payload: { result } });
                emit({ type: 'runtime.action.completed', id: `event:completed:${actionId}`, payload: { result } });
            }
            return { accepted: true, intentId: input.id };
        },
    };
    return {
        config: { agentId: 'MOCK', runId: 'run:mock' },
        launcher: { bootstrap, agentId: 'MOCK' },
        host: {
            async start() { calls.start++; return { network: { port: 0 } }; },
            async stop(reason) { calls.stop++; logs.push({ type: 'host.stop', reason }); },
        },
        calls,
        logs,
    };
}

async function failureCase() {
    const entry = mockEntry({ mode: 'failure' });
    const logs = [];
    const runner = createSegmentedRunner({
        entry,
        route: { start: { x: 0, y: 0, z: 0 }, destination: { x: -40, y: 0, z: 0 }, arrivalRadius: 2 },
        segmentLength: 20,
        verifyTarget: async () => { throw new Error('failure path must not verify'); },
        logger: value => logs.push(value),
    });
    const result = await Promise.race([
        runner.start(),
        new Promise((_, reject) => {
            const timer = setTimeout(() => { void runner.stop('smoke_timeout'); reject(new Error('failure lifecycle timeout')); }, 1000);
            timer.unref?.();
        }),
    ]);
    assert.equal(result.status, 'failed');
    assert.equal(result.verificationPerformed, false);
    assert.equal(entry.calls.admits, 1, 'failed segment terminates immediately');
    assert.equal(entry.calls.evidence, 0, 'failed run emits no fabricated world evidence');
    assert.equal(entry.calls.verify, 0, 'failed run does not verify');
    assert.equal(entry.calls.leaseRelease, 1, 'failed run releases its lease');
    assert.equal(entry.calls.stop, 1, 'failed run stops host');
    assert.ok(logs.some(item => item.type === 'runtime_event' && item.resultStatus === 'failed'));
    return { result, calls: entry.calls };
}

async function successCase() {
    const entry = mockEntry({ mode: 'success' });
    const logs = [];
    let verifierCalls = 0;
    const runner = createSegmentedRunner({
        entry,
        route: { start: { x: 0, y: 0, z: 0 }, destination: { x: -40, y: 0, z: 0 }, arrivalRadius: 2, waypoints: [{ x: -20, y: 0, z: 0 }, { x: -40, y: 0, z: 0 }] },
        verifyTarget: async ({ target }) => { verifierCalls++; return { reached: true, position: { ...target }, source: 'mock-verifier' }; },
        logger: value => logs.push(value),
    });
    const result = await Promise.race([
        runner.start(),
        new Promise((_, reject) => {
            const timer = setTimeout(() => { void runner.stop('smoke_timeout'); reject(new Error('success lifecycle timeout')); }, 1000);
            timer.unref?.();
        }),
    ]);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.verificationPerformed, true);
    assert.equal(entry.calls.admits, 2, 'success advances through both segments');
    assert.equal(entry.calls.evidence, 1, 'success records evidence once');
    assert.equal(entry.calls.verify, 1, 'success verifies once');
    assert.equal(verifierCalls, 1, 'success uses explicit target verifier');
    assert.equal(entry.calls.leaseRelease, 1, 'success releases its lease');
    assert.equal(entry.calls.stop, 1, 'success stops host');
    assert.ok(logs.some(item => item.type === 'world_evidence'));
    assert.ok(logs.some(item => item.type === 'verification.completed'));
    return { result, calls: entry.calls };
}

const failure = await failureCase();
const success = await successCase();
console.log(JSON.stringify({ ok: true, failure, success }));
