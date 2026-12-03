// Independent lossless wire-encoding gate. Real Controller -> Bootstrap ->
// default ModelGateway -> injected provider. No Minecraft, paid LLM or body I/O.
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { UnifiedGoalController } from '../../src/mct/runtime/unified-goal-controller.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { compactObservations } from '../../src/mct/runtime/navigation-context.js';

const copy = value => structuredClone(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const cases = [], sizes = []; let sequence = 0;
const stop = { kind: 'stop', input: { reason: 'Offline observation encoding assertions complete.' } };
const decode = rows => rows === null ? null : rows.map(source => {
    const row = copy(source);
    if (row.payloadAlias === 'value') {
        assert.ok(own(row, 'value'), 'An alias must resolve to a present value, including explicit null.');
        assert.equal(own(row, 'payload'), false, 'Aliased row must not silently carry a different payload.');
        row.payload = copy(row.value); delete row.payloadAlias;
    }
    return row;
});
function data(depth = 0) {
    const block = index => ({ position: { x: index % 8 - 4, y: 63 + (index % 3), z: Math.floor(index / 8) - 4 }, name: index % 3 === 0 ? 'air' : 'stone',
        properties: { known: true, waterlogged: false, fixture: `block:${index}` }, customFact: { exactIndex: index, optional: index % 2 ? null : false } });
    let trace = { sentinel: 'FULL_FACT_AT_DEEP_LEAF', exact: { x: 23.125, y: -12, z: 90.5 }, unknown: null };
    for (let index = 0; index < depth; index++) trace = { [`level${index}`]: trace, sibling: { index, absentMeaning: null } };
    return { blocks: Array.from({ length: 64 }, (_, index) => block(index)), inventory: null, entities: [],
        coverage: { blocks: { complete: false, status: 'partial', truncated: true, requestedCount: 65, returnedCount: 64, unknownPositions: [{ x: 9, y: 63, z: 9 }],
            snapshotId: 'scope:snapshot:exact', observedAt: 12345, worldTick: 777, sourceDetails: { packet: { known: true, label: '世界事实' } } } },
        customPayload: { text: '保留原始字段—данные—🧭', falseIsKnown: false, zeroIsKnown: 0, nullable: null, trace } };
}
function observation(value, changes = {}) {
    return { id: `obs:encoding:${++sequence}`, type: 'blocks', kind: 'blocks', subjectId: 'A', source: { adapter: 'fixture:world', channel: 'independent:observation' },
        observedAt: 12345, worldTick: 777, confidence: 0.75, freshnessMs: 4000, parentIds: ['parent:prior', 'parent:query'],
        key: 'block_samples', value: copy(value), payload: copy(value), metadata: { coverage: { complete: false, missing: ['one-position'] }, customField: { nested: ['exact', null, 0, false] } }, ...copy(changes) };
}
async function integration(rows, { requestObservation = true, gatewayOptions = {}, expectedFailure = null } = {}) {
    const id = ++sequence, runId = `run:observation-encoding:${id}`, agentId = 'A';
    const authority = new CoordinationAuthorityService({ runId, members: [agentId], now: () => 12400 });
    const contract = { id: `goal:encoding:${id}`, objective: 'Inspect exact observations without strategy or body execution.', participants: [agentId],
        acceptance: [{ type: 'health', subject: agentId, min: 1, dimension: 'overworld' }], maxAgeMs: 5000 };
    authority.openGoal(contract);
    let selfSequence = 0, explicitReads = 0, bodyCalls = 0;
    const sourceRows = copy(rows);
    const world = { snapshot(request = {}) {
        if (request.scope === 'blocks') { explicitReads++; return copy(sourceRows); }
        return [{ id: `${runId}:self:${++selfSequence}`, runId, agentId, kind: 'self_state', value: { position: { x: 0, y: 64, z: 0 }, dimension: 'overworld', health: 20, inventory: [] },
            observedAt: 12400, worldTick: 777, confidence: 1, parentIds: [] }];
    }, subscribe() { return { unsubscribe() {} }; }, close() {} };
    const contexts = [], requests = [], events = [];
    const choices = requestObservation ? [{ kind: 'observe', input: { scope: 'blocks', blocks: Array.from({ length: 64 }, (_, index) => ({ x: index % 8 - 4, y: 63 + (index % 3), z: Math.floor(index / 8) - 4 })) } }, stop] : [stop];
    const bootstrap = new ProductionBootstrap({ runId, agentId, now: () => 12400, coordinationAuthority: authority, worldAdapter: world, autoObserveWorld: false,
        drivers: { wait: async () => { bodyCalls++; throw new Error('No body execution belongs in an encoding regression.'); } },
        modelProvider: { async generate(request) {
            // JSON round trip models the actual provider wire, not object aliases.
            const captured = JSON.parse(JSON.stringify(request)); requests.push(captured); contexts.push(captured.context);
            const choice = choices.shift(); assert.ok(choice, 'Unexpected extra model strategy decision.');
            return { output: JSON.stringify({ intentId: request.context.intentId, choice }), usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        } } });
    assert.ok(bootstrap.modelGateway instanceof ModelGateway);
    // Only explicit host envelope limits vary in boundary cases. The generic
    // production depth remains six and no strategy/tool input is changed.
    for (const key of Object.keys(gatewayOptions)) assert.ok(['maxContextChars', 'maxItems'].includes(key));
    Object.assign(bootstrap.modelGateway, gatewayOptions);
    assert.equal(bootstrap.modelGateway.maxDepth, 6, 'The default gateway depth must not be relaxed by the fixture.');
    bootstrap.start();
    const controller = new UnifiedGoalController({ bootstrap, goalId: contract.id, now: () => 12400, maxDecisions: 2, maxDurationMs: 4000, toolTimeoutMs: 1000, modelTimeoutMs: 1000, actionTimeoutMs: 1000,
        onEvent: event => events.push(copy(event)) });
    try {
        const result = await controller.run(contract.id);
        if (expectedFailure) { assert.equal(result.status, 'model_unavailable', JSON.stringify(result)); assert.equal(result.reason, expectedFailure); }
        else assert.equal(result.status, 'stopped', JSON.stringify(result));
        assert.equal(bodyCalls, 0); assert.equal(authority.snapshot().plans.length, 0); assert.equal(authority.snapshot().actions.length, 0);
        assert.equal(explicitReads, requestObservation ? 1 : 0); assert.deepEqual(sourceRows, rows, 'Encoding or ingress mutated the source fixture.');
        const before = controller.requestedObservations == null ? null : copy(controller.requestedObservations);
        return { before, contexts, requests, events, provider: contexts.at(-1)?.requestedObservations, store: bootstrap.observationStore.all(), result, bodyCalls, explicitReads };
    } finally { await controller.stop('encoding fixture cleanup'); await bootstrap.stop(); bootstrap.dispose(); }
}
async function check(name, operation) {
    try { await operation(); cases.push({ name, ok: true }); }
    catch (error) { cases.push({ name, ok: false, message: error.message.slice(0, 1800), stack: error.stack?.split('\n').slice(-5).join('\n') }); }
}
async function contextCapTerminationProbe({ maxContextChars = 128, maxStringLength = 4096, mode = 'request', context = { intentId: 'intent:bounded-context', self: { knownFact: 'x'.repeat(2000) }, ordinary: 'x' } } = {}) {
    const gatewayUrl = new URL('../../src/mct/adapters/model/model-gateway.js', import.meta.url).href;
    const configuration = { maxContextChars, maxStringLength, mode, context };
    const worker = new Worker(`(async()=>{const {parentPort}=require('node:worker_threads');const {ModelGateway}=await import(${JSON.stringify(gatewayUrl)});const configuration=${JSON.stringify(configuration)};let calls=0;const gateway=new ModelGateway({maxContextChars:configuration.maxContextChars,maxStringLength:configuration.maxStringLength,provider:{generate(){calls++;throw new Error('Provider must not be called');}}});try{const clipped=configuration.mode==='clip'?gateway.clipContext(configuration.context):await gateway.requestDecision(configuration.context);parentPort.postMessage({code:null,calls,clipped});}catch(error){parentPort.postMessage({code:error.code,calls});}})().catch(error=>{require('node:worker_threads').parentPort.postMessage({message:error.message});});`, { eval: true });
    let timer;
    try {
        return await new Promise((resolve, reject) => {
            worker.once('message', resolve); worker.once('error', reject);
            worker.once('exit', code => { if (code !== 0) reject(new Error(`Context cap probe worker exited ${code}`)); });
            timer = setTimeout(() => reject(new Error('Context cap clipping failed to terminate; selected exact facts must raise a bounded explicit error.')), 2000);
        });
    } finally { clearTimeout(timer); await worker.terminate(); }
}

function exact(result) {
    const recovered = decode(result.provider);
    assert.deepEqual(recovered, result.before, 'Provider-wire observations must decode to the exact original normalized observation rows.');
    const rawEvent = result.events.filter(row => row.type === 'autonomy.goal.context').at(-1).payload.context.requestedObservations;
    assert.deepEqual(result.provider, rawEvent, 'The default ModelGateway changed the observation facts after controller encoding.');
    return recovered;
}

await check('equal-value-payload-alias-roundtrips-the-real-provider-request-exactly', async () => {
    const result = await integration([observation(data())]); const recovered = exact(result);
    assert.equal(result.provider[0].payloadAlias, 'value'); assert.equal(own(result.provider[0], 'payload'), false);
    assert.deepEqual(recovered[0].parentIds, ['parent:prior', 'parent:query']); assert.equal(recovered[0].observedAt, 12345); assert.equal(recovered[0].worldTick, 777);
    assert.equal(recovered[0].confidence, 0.75); assert.equal(recovered[0].freshnessMs, 4000); assert.deepEqual(recovered[0].metadata.customField.nested, ['exact', null, 0, false]);
});
await check('all-64-literal-block-positions-and-custom-fields-survive-with-no-sampling', async () => {
    const result = await integration([observation(data())]); const recovered = exact(result)[0];
    assert.equal(recovered.value.blocks.length, 64); assert.deepEqual(recovered.value.blocks, data().blocks);
    assert.deepEqual(recovered.value.coverage, data().coverage); assert.deepEqual(recovered.value.customPayload, data().customPayload);
    assert.equal(recovered.value.inventory, null); assert.deepEqual(recovered.value.entities, []);
});
await check('different-payload-is-never-deleted-or-replaced-with-a-value-alias', async () => {
    const value = data(), payload = { ...data(), customPayload: { differs: true, actual: null }, blocks: data().blocks.toReversed() };
    const result = await integration([observation(value, { payload })]); const recovered = exact(result)[0];
    assert.equal(own(result.provider[0], 'payloadAlias'), false); assert.deepEqual(recovered.value, value); assert.deepEqual(recovered.payload, payload);
    assert.notDeepEqual(recovered.value, recovered.payload);
});
await check('no-explicit-observation-is-null-not-an-observed-empty-result', async () => {
    const result = await integration([], { requestObservation: false }); assert.equal(result.provider, null); assert.equal(result.before, null);
    const empty = await integration([]); assert.deepEqual(empty.provider, []); assert.deepEqual(empty.before, []);
    assert.notDeepEqual(empty.provider, result.provider);
});
await check('explicit-null-and-empty-collection-facts-remain-distinct-after-ingress-and-encoding', async () => {
    const result = await integration([observation({ inventory: null, blocks: null, status: 'unknown', coverage: { complete: false } }),
        observation({ inventory: [], blocks: [], status: 'observed', coverage: { complete: true } }), observation(null), observation([])]);
    const recovered = exact(result); assert.equal(recovered[0].value.inventory, null); assert.deepEqual(recovered[1].value.inventory, []);
    assert.equal(recovered[2].value, null); assert.deepEqual(recovered[3].value, []);
});
await check('deep-custom-observation-facts-are-not-replaced-by-default-depth-six-clipping', async () => {
    const result = await integration([observation(data(12), { metadata: { deepCoverage: data(8).customPayload.trace, explicitUnknown: null } })]);
    const recovered = exact(result);
    assert.deepEqual(recovered[0].value.customPayload.trace, data(12).customPayload.trace);
    assert.equal(JSON.stringify(result.provider).includes('[clipped]'), false);
});
await check('direct-mechanical-compactor-retains-unrecognized-top-level-fields-without-mutating-source', async () => {
    const source = observation(data(), { operatorTag: { custom: true, knownZero: 0, unknown: null }, sourceCoverage: { required: true, parentVersion: 5 } });
    const saved = copy(source); const encoded = compactObservations([source]);
    assert.deepEqual(source, saved); assert.deepEqual(decode(encoded), [saved]);
    assert.deepEqual(encoded[0].operatorTag, saved.operatorTag); assert.deepEqual(encoded[0].sourceCoverage, saved.sourceCoverage);
});
await check('JSON-byte-savings-come-only-from-removing-one-exact-duplicate-and-are-reversible', async () => {
    const result = await integration([observation(data())]); exact(result);
    const before = bytes(result.before), after = bytes(result.provider), restored = bytes(decode(result.provider));
    assert.ok(after < before, 'Alias encoding did not reduce serialized observation bytes.');
    assert.equal(restored, before, 'The byte reduction came from deleting or changing facts.');
    const row = { fixture: '64-blocks-with-provenance-and-unknown-coverage', beforeJsonBytes: before, afterJsonBytes: after, restoredJsonBytes: restored, afterBeforeRatio: Number((after / before).toFixed(6)), savedJsonBytes: before - after };
    sizes.push(row);
    assert.match(result.requests.at(-1).instruction, /payloadAlias/); assert.match(result.requests.at(-1).instruction, /value/);
});

await check('custom-long-strings-over-generic-4096-limit-stay-exact-inside-observation-facts', async () => {
    const long = '事实:🧭:exact|'.repeat(600);
    assert.ok(long.length > 4096);
    const value = { custom: { long }, inventory: null, coverage: { status: 'unknown', complete: false } };
    const result = await integration([observation(value)]); const recovered = exact(result);
    assert.equal(recovered[0].value.custom.long, long); assert.equal(recovered[0].data.custom.long, long);
    assert.equal(recovered[0].payload.custom.long, long);
});
await check('depth-65-observed-facts-fail-explicitly-before-an-extra-provider-call-or-SDK', async () => {
    const result = await integration([observation(data(65))], { expectedFailure: 'OBSERVATION_CONTEXT_TOO_DEEP' });
    assert.equal(result.requests.length, 1, 'Only the prior explicit observe decision may call the provider.');
    assert.equal(result.bodyCalls, 0); assert.equal(result.explicitReads, 1); assert.equal(result.before[0].value.customPayload.trace.level64.sibling.index, 63);
    const last = result.events.findLast(event => event.type === 'autonomy.goal.model_failed');
    assert.equal(last.payload.error.code, 'OBSERVATION_CONTEXT_TOO_DEEP');
});
await check('oversize-observed-fact-envelope-fails-explicitly-instead-of-silently-truncating', async () => {
    const long = 'x'.repeat(262145);
    const result = await integration([observation({ customLongFact: long })], { expectedFailure: 'OBSERVATION_CONTEXT_TOO_LARGE' });
    assert.equal(result.requests.length, 1); assert.equal(result.bodyCalls, 0);
    assert.equal(result.before[0].value.customLongFact, long, 'The rejection path must not rewrite the source fact.');
    const last = result.events.findLast(event => event.type === 'autonomy.goal.model_failed');
    assert.equal(last.payload.error.code, 'OBSERVATION_CONTEXT_TOO_LARGE');
});
await check('insufficient-total-context-budget-rejects-with-no-provider-call-no-SDK-and-no-fact-deletion', async () => {
    const preflight = await contextCapTerminationProbe();
    assert.equal(preflight.code, 'OBSERVATION_CONTEXT_TOO_LARGE'); assert.equal(preflight.calls, 0);
    const result = await integration([], { requestObservation: false, gatewayOptions: { maxContextChars: 128 }, expectedFailure: 'OBSERVATION_CONTEXT_TOO_LARGE' });
    assert.equal(result.requests.length, 0); assert.equal(result.bodyCalls, 0); assert.equal(result.explicitReads, 0);
    const attempted = result.events.findLast(event => event.type === 'autonomy.goal.context').payload.context;
    assert.ok(Array.isArray(attempted.observations) && attempted.observations.length > 0);
    assert.deepEqual(decode(attempted.observations)[0].value.inventory, []);
});
await check('ordinary-untrusted-metadata-is-still-clipped-while-selected-facts-are-exact', async () => {
    const requests = [], source = observation(data(12)), long = 'm'.repeat(7000);
    const gateway = new ModelGateway({ provider: { async generate(request) {
        requests.push(JSON.parse(JSON.stringify(request))); return { output: JSON.stringify({ intentId: request.context.intentId, choice: stop }), usage: { totalTokens: 1 } };
    } } });
    const original = { intentId: 'intent:metadata-counterexample', observations: [source], requestedObservations: [source], self: { trace: data(12).customPayload.trace, exactLong: long },
        metadata: { trace: data(12).customPayload.trace, ordinaryLong: long }, notes: long };
    const saved = copy(original); const result = await gateway.requestDecision(original);
    assert.equal(result.status, 'accepted'); assert.equal(gateway.maxDepth, 6); assert.equal(requests.length, 1);
    const actual = requests[0].context;
    assert.deepEqual(actual.observations, original.observations); assert.deepEqual(actual.requestedObservations, original.requestedObservations); assert.deepEqual(actual.self, original.self);
    assert.ok(JSON.stringify(actual.metadata.trace).includes('[clipped]')); assert.equal(actual.metadata.ordinaryLong.length, 4096); assert.equal(actual.notes.length, 4096);
    assert.deepEqual(original, saved, 'The generic clipping counterexample mutated its original context.');
});
await check('explicit-top-level-maxItems-limit-still-selects-only-two-complete-fact-records', async () => {
    const requests = [], rows = [observation(data(10)), observation({ inventory: null }), observation({ inventory: [] })];
    const gateway = new ModelGateway({ maxItems: 2, provider: { async generate(request) {
        requests.push(JSON.parse(JSON.stringify(request))); return { output: JSON.stringify({ intentId: request.context.intentId, choice: stop }), usage: { totalTokens: 1 } };
    } } });
    assert.equal((await gateway.requestDecision({ intentId: 'intent:top-record-bound', observations: rows, requestedObservations: rows })).status, 'accepted');
    assert.deepEqual(requests[0].context.observations, rows.slice(0, 2)); assert.deepEqual(requests[0].context.requestedObservations, rows.slice(0, 2));
    assert.equal(gateway.maxDepth, 6); assert.equal(rows.length, 3);
});
await check('each-exact-fact-field-rejects-depth-and-size-overflow-before-provider-dispatch', async () => {
    for (const field of ['observations', 'requestedObservations', 'self']) {
        let calls = 0; const gateway = new ModelGateway({ provider: { generate() { calls++; throw new Error('Out-of-bounds facts must never reach the provider.'); } } });
        for (const [value, code] of [[{ deep: data(65).customPayload.trace }, 'OBSERVATION_CONTEXT_TOO_DEEP'], [{ text: 'f'.repeat(262145) }, 'OBSERVATION_CONTEXT_TOO_LARGE']]) {
            const context = { intentId: 'intent:bounded-fact-fields', [field]: field === 'self' ? value : [value] };
            await assert.rejects(gateway.requestDecision(context), error => error.code === code);
        }
        assert.equal(calls, 0);
    }
});

await check('tiny-context-cap-zero-and-128-terminate-with-explicit-fact-error-and-zero-provider-calls', async () => {
    for (const maxContextChars of [0, 128]) for (const maxStringLength of [0, 1, 4096]) {
        const result = await contextCapTerminationProbe({ maxContextChars, maxStringLength });
        assert.equal(result.code, 'OBSERVATION_CONTEXT_TOO_LARGE'); assert.equal(result.calls, 0);
    }
});
await check('ordinary-one-character-ellipsis-is-reducible-to-empty-and-never-loops', async () => {
    for (const maxStringLength of [0, 1]) {
        const result = await contextCapTerminationProbe({ maxContextChars: 0, maxStringLength, mode: 'clip', context: { notes: 'ordinary-text' } });
        assert.equal(result.code, null); assert.equal(result.clipped.notes, ''); assert.equal(result.calls, 0);
    }
    const ellipsis = await contextCapTerminationProbe({ maxContextChars: 128, maxStringLength: 1, mode: 'clip', context: { notes: 'ordinary-text', self: { knownZero: 0, unknown: null } } });
    assert.equal(ellipsis.code, null); assert.equal(ellipsis.clipped.notes, '…'); assert.deepEqual(ellipsis.clipped.self, { knownZero: 0, unknown: null });
});
await check('preexisting-ordinary-notes-context-cap-64-still-fits-with-no-fact-policy-bypass', async () => {
    const result = await contextCapTerminationProbe({ maxContextChars: 64, mode: 'clip', context: { notes: 'n'.repeat(2000) } });
    assert.equal(result.code, null); assert.ok(JSON.stringify(result.clipped).length <= 64); assert.equal(result.calls, 0);
    assert.equal(typeof result.clipped.notes, 'string'); assert.ok(result.clipped.notes.length < 2000);
});

const failed = cases.filter(row => !row.ok);
console.log(JSON.stringify({ ok: failed.length === 0, offline: true, realMinecraft: false, realLlmInvoked: false, realControllerGatewayProviderPath: true, defaultGatewayDepth: 6,
    checks: cases.length, passed: cases.length - failed.length, failed: failed.length, encodingSizeMetrics: sizes, cases }));
if (failed.length) process.exitCode = 1;
