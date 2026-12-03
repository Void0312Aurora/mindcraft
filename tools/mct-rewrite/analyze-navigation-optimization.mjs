import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
import { packTerrainNetwork, unpackTerrainNetwork } from '../../src/mct/runtime/navigation-context.js';

const root = resolve('run/evidence');
const finalDirectory = resolve(process.argv[2] ?? '');
if (!finalDirectory.startsWith(root + '\\') && !finalDirectory.startsWith(root + '/')) throw new Error('Pass a final run directory inside run/evidence');
const load = async directory => JSON.parse(await readFile(join(directory, 'summary.json'), 'utf8'));
const baselineDirectory = join(root, 'run_llm-navigation-2026-11-08T07-50-13-360Z');
const failedDirectory = join(root, 'run_llm-navigation-2026-11-08T08-51-21-168Z');
const horizontal = (a, b) => a && b ? Math.hypot(a.x - b.x, a.z - b.z) : null;
const metrics = summary => ({
    runId: summary.runId,
    status: summary.result?.status,
    reason: summary.result?.reason ?? null,
    durationMs: summary.result?.durationMs,
    initialPosition: summary.initialObservation?.position,
    finalPosition: summary.finalPosition,
    initialHorizontalDistance: horizontal(summary.initialObservation?.position, summary.target),
    finalHorizontalDistance: horizontal(summary.finalPosition, summary.target),
    decisions: summary.decisions.length,
    actions: summary.actions,
    returnedInputTokens: summary.decisions.reduce((sum, item) => sum + (item.usage.inputTokens ?? 0), 0),
    returnedOutputTokens: summary.decisions.reduce((sum, item) => sum + (item.usage.outputTokens ?? 0), 0),
    accountedTotalTokens: summary.result?.totalTokens,
    accountingComplete: summary.result?.status === 'succeeded' || (summary.modelFailures?.length > 0 && summary.modelFailures.every(item => item.error?.usageKnown)),
    modelFailures: summary.modelFailures ?? [],
    maxOutputTokens: summary.maxOutputTokens ?? 8192,
    modelTimeoutMs: summary.modelTimeoutMs ?? 90000,
    contextMetrics: summary.contextMetrics ?? [],
    choices: summary.decisions.map(decision => decision.choice),
    taskStatus: summary.task?.status,
    leaseReleased: summary.task?.lease === null,
    finalRconPosition: summary.finalRconPosition,
    finalRconHealth: summary.finalRconHealth,
    finalRconFood: summary.finalRconFood,
    finalRconDimension: summary.finalRconDimension,
    setup: summary.setup ?? null,
    hostStopped: summary.hostStopped,
});
const [before, failed, after] = await Promise.all([load(baselineDirectory), load(failedDirectory), load(finalDirectory)]);
const baselineEvents = (await readFile(before.eventPath, 'utf8')).trim().split('\n').map(JSON.parse);
const network = baselineEvents.find(event => event.type === 'autonomy.tool_result' && event.payload.choice.kind === 'terrain_query').payload.result.network;
const packed = packTerrainNetwork(network);
assert.deepEqual(unpackTerrainNetwork(packed), network);
const rawCharacters = JSON.stringify(network).length;
const packedCharacters = JSON.stringify(packed).length;
const finalEvents = (await readFile(after.eventPath, 'utf8')).trim().split('\n').map(JSON.parse);
const contexts = new Map(finalEvents.filter(event => event.type === 'autonomy.context').map(event => [event.payload.intentId, event]));
const decisionLatencies = finalEvents.filter(event => event.type === 'autonomy.decision').map(event => ({ kind: event.payload.decision.choice.kind, milliseconds: event.at - contexts.get(event.payload.intentId).at }));
const actionFailures = finalEvents.filter(event => event.type === 'autonomy.tool_result' && event.payload.choice.kind === 'navigate' && event.payload.result.status === 'failed').map(event => ({ decisionId: event.payload.decisionId, reason: event.payload.result.result?.error ?? event.payload.result.reason }));
const comparison = {
    baseline: metrics(before),
    firstOptimizationAttempt: metrics(failed),
    finalOptimizationAttempt: { ...metrics(after), decisionLatencies, actionFailures },
    successfulRunChanges: { inputTokenReductionPercent: 100 * (1 - after.decisions.reduce((sum, item) => sum + item.usage.inputTokens, 0) / before.decisions.reduce((sum, item) => sum + item.usage.inputTokens, 0)), totalTokenReductionPercent: 100 * (1 - after.result.totalTokens / before.result.totalTokens), durationReductionPercent: 100 * (1 - after.result.durationMs / before.result.durationMs) },
    fixedDataReplay: { rawCharacters, packedCharacters, reductionPercent: 100 * (1 - packedCharacters / rawCharacters), cells: network.cells.length, edges: network.edges.length, roundTripExact: true },
    caveats: ['One successful run is not a reliability estimate.', 'LLM choices, weather/time, output cap and request timeout differ; live token/time differences are not attributable to encoding alone.', 'The failed attempt has one unaccounted provider failure; its 21526 tokens cover completed replies only.'],
};
await writeFile(join(finalDirectory, 'optimization-comparison.json'), JSON.stringify(comparison, null, 2), 'utf8');
await copyFile('run/ordinary-survival-1.20.1/logs/latest.log', join(finalDirectory, 'server.log'));
console.log(JSON.stringify({ ...comparison, baseline: { ...comparison.baseline, contextMetrics: undefined }, firstOptimizationAttempt: { ...comparison.firstOptimizationAttempt, contextMetrics: undefined }, finalOptimizationAttempt: { ...comparison.finalOptimizationAttempt, contextMetrics: undefined } }, null, 2));
