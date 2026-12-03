import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { previewRoute as previewSurfaceRoute } from '../../src/mct/planning/surface-route-preview.js';

const DEFAULT_ROUTE = Object.freeze({
    start: Object.freeze({ x: 0, y: 101, z: 32 }),
    destination: Object.freeze({ x: -800, y: 101, z: 32 }),
    arrivalRadius: 12,
});

const clone = value => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
    return value;
};
const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
const targetDistance = (a, b) => Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
const payloadOf = event => event?.payload?.event?.payload ?? event?.payload ?? {};
const resultOf = event => { const payload = payloadOf(event); return payload.result ?? payload.event?.payload?.result ?? null; };
const errorOf = event => { const result = resultOf(event); const payload = payloadOf(event); return payload.error ?? result?.error ?? payload.event?.payload?.error ?? null; };
const actionOf = event => { const payload = payloadOf(event); return payload.action ?? payload.event?.payload?.action ?? null; };
const isActionFailure = event => {
    const result = resultOf(event);
    const status = payloadOf(event).resultStatus ?? result?.status ?? null;
    return event?.type === 'runtime.action.failed' || event?.type === 'action.failed' || (event?.type === 'action.result' && status && status !== 'succeeded');
};
const isActionCompletion = event => {
    const result = resultOf(event);
    const status = payloadOf(event).resultStatus ?? result?.status ?? null;
    return event?.type === 'runtime.action.completed' || event?.type === 'action.completed' || (event?.type === 'action.result' && status === 'succeeded');
};

export function createRoute({ route = DEFAULT_ROUTE, segmentLength = 40, waypointFor = null } = {}) {
    const normalized = {
        start: { ...DEFAULT_ROUTE.start, ...(route.start ?? {}) },
        destination: { ...DEFAULT_ROUTE.destination, ...(route.destination ?? {}) },
        arrivalRadius: number(route.arrivalRadius, DEFAULT_ROUTE.arrivalRadius),
        waypoints: Array.isArray(route.waypoints) ? route.waypoints.map(clone) : null,
    };
    const length = Math.max(1, number(segmentLength, 40));
    const totalSegments = normalized.waypoints?.length ?? Math.ceil(Math.abs(normalized.destination.x - normalized.start.x) / length);
    const defaultWaypoint = index => {
        const x = Math.max(normalized.destination.x, normalized.start.x - (index + 1) * length);
        return { x, y: normalized.destination.y, z: normalized.destination.z };
    };
    return {
        ...normalized,
        segmentLength: length,
        totalSegments,
        targetFor: async (index, context = {}) => clone(await (waypointFor ?? (i => normalized.waypoints?.[i] ?? defaultWaypoint(i)))(index, { ...context, route: normalized })),
    };
}

export function createRconTargetVerifier({ rcon, agentId, arrivalRadius = 12 } = {}) {
    return async ({ target, radius = arrivalRadius } = {}) => {
        if (!rcon || typeof rcon.command !== 'function') return { reached: false, reason: 'rcon_unavailable', source: 'rcon' };
        try {
            const response = await rcon.command(`data get entity ${agentId} Pos`);
            const text = String(response?.body ?? response?.output ?? response ?? '');
            const values = [...text.matchAll(/-?\d+(?:\.\d+)?/g)].map(match => Number(match[0]));
            const position = values.length >= 3 ? { x: values.at(-3), y: values.at(-2), z: values.at(-1) } : null;
            return position
                ? { reached: targetDistance(position, target) <= radius, position, source: 'rcon' }
                : { reached: false, reason: 'position_unparsed', source: 'rcon' };
        } catch (error) {
            return { reached: false, reason: error?.message ?? 'rcon_verification_failed', source: 'rcon', error: { message: error?.message ?? String(error) } };
        }
    };
}

export function createSegmentedRunner({
    entry,
    route = DEFAULT_ROUTE,
    segmentLength = 40,
    waypointFor = null,
    previewRoute = null,
    replanRoute = null,
    verifyTarget = async () => ({ reached: false, reason: 'verifier_not_supplied' }),
    logger = () => {},
    stopHost = true,
    planId = 'plan:mct-800',
    taskId = 'task:mct-800',
    leaseTtlMs = 600000,
} = {}) {
    if (!entry?.host || !entry?.launcher) throw new TypeError('entry.host and entry.launcher are required');
    const routePlan = createRoute({ route, segmentLength, waypointFor });
    let bootstrap = entry.launcher.bootstrap;
    const agentId = entry.config?.agentId ?? entry.launcher?.agentId ?? 'agent:1';
    let unsubscribe = null;
    let timer = null;
    let stopped = false;
    let settled = false;
    let advancing = false;
    let replanning = false;    let lease = null;
    let segmentIndex = 0;
    let observationCount = 0;
    let lastPosition = null;
    let currentTarget = null;
    let finalResult = null;
    let resolveRun = null;
    const completedActionIds = new Set();
    const failedActionIds = new Set();
    const events = [];

    const log = value => {
        const record = { at: Date.now(), ...clone(value) };
        events.push(record);
        try { logger(record); } catch { /* observer logging must not change run outcome */ }
    };
    const clear = () => {
        if (timer) clearInterval(timer);
        timer = null;
        unsubscribe?.();
        unsubscribe = null;
    };
    const releaseLease = async ({ verificationPerformed = false } = {}) => {
        if (!lease?.id) return null;
        const current = lease;
        lease = null;
        if (typeof bootstrap.releaseTaskLease !== 'function') {
            log({ type: 'task_lease.release_skipped', reason: 'releaseTaskLease_unavailable', leaseId: current.id });
            return null;
        }
        try {
            const released = await bootstrap.releaseTaskLease({ planId, taskId, owner: agentId, leaseId: current.id });
            log({ type: 'task_lease.released', leaseId: current.id, value: released });
            return released;
        } catch (error) {
            if (error?.code === 'LEASE_NOT_FOUND' && verificationPerformed === true) {
                log({ type: 'task_lease.released', leaseId: current.id, value: { alreadyReleased: true, by: 'verification' } });
                return { alreadyReleased: true };
            }
            log({ type: 'task_lease.release_failed', leaseId: current.id, error: { message: error?.message ?? String(error), code: error?.code ?? null } });
            return null;
        }
    };
    const stop = async reason => {
        if (stopped) return;
        stopped = true;
        clear();
        log({ type: 'runner.stopping', reason });
        if (stopHost && typeof entry.host.stop === 'function') {
            try { await entry.host.stop(reason); } catch (error) { log({ type: 'runner.stop_failed', error: { message: error?.message ?? String(error) } }); }
        }
    };
    const finish = async summary => {
        if (settled) return finalResult;
        settled = true;
        const baseResult = { ...summary, runId: entry.config?.runId ?? entry.launcher?.runId ?? null, agentId, segmentIndex, observationCount, lastPosition: clone(lastPosition) };
        await releaseLease(summary);
        await stop(summary.status);
        finalResult = { ...baseResult, events: clone(events) };
        resolveRun?.(finalResult);
        resolveRun = null;
        return finalResult;
    };
    const verifySuccess = async () => {
        const check = await verifyTarget({ target: routePlan.destination, radius: routePlan.arrivalRadius, position: clone(lastPosition), agentId, runId: entry.config?.runId ?? null });
        log({ type: 'target.verified', check });
        if (!check?.reached) return finish({ status: 'failed', reason: check?.reason ?? 'target_not_reached', verification: check, verificationPerformed: false });
        if (typeof bootstrap.recordWorldEvidence !== 'function' || typeof bootstrap.verifyTask !== 'function') {
            return finish({ status: 'failed', reason: 'verification_api_unavailable', verification: check, verificationPerformed: false });
        }
        const evidence = await bootstrap.recordWorldEvidence({
            planId,
            taskId,
            evidence: {
                id: `evidence:world:${taskId}:${Date.now()}`,
                type: 'world_state',
                kind: 'world_state',
                source: check.source ?? 'external_verifier',
                provenance: 'external_verifier',
                independent: true,
                confidence: 1,
                observedAt: Date.now(),
                payload: { taskId, position: check.position, target: routePlan.destination, reached: true },
                metadata: { taskId, agentId },
            },
        });
        log({ type: 'world_evidence', evidenceIds: evidence.evidence?.map(item => item.id) ?? [], position: check.position });
        const verification = bootstrap.verifyTask({ planId, taskId, claim: { type: 'world_state', value: { target: routePlan.destination } }, evidenceIds: evidence.evidence?.map(item => item.id) ?? [], context: { actor: agentId, leaseId: lease?.id ?? null } });
        log({ type: 'verification.completed', status: verification.verification?.status, result: verification.result });
        return finish({ status: 'succeeded', verification: verification.verification, evidence: evidence.evidence ?? [], verificationPerformed: true });
    };
    const admit = async () => {
        if (settled || stopped || advancing || segmentIndex >= routePlan.totalSegments) return;
        currentTarget = await routePlan.targetFor(segmentIndex, { position: lastPosition, segmentIndex });
        if (previewRoute) {
            const preview = await previewRoute({ position: clone(lastPosition), target: clone(currentTarget), waypoints: clone(routePlan.waypoints ?? [currentTarget]), segmentIndex, route: clone(routePlan) });
            log({ type: 'route.preview', segmentIndex, target: clone(currentTarget), preview: clone(preview) });
            if (preview?.status !== 'reachable' && preview?.status !== 'partial') {
                if (replanRoute && !replanning) {
                    replanning = true;
                    const replanned = await replanRoute({ position: clone(lastPosition), target: clone(currentTarget), segmentIndex, preview: clone(preview), route: clone(routePlan) });
                    replanning = false;
                    if (replanned?.waypoints?.length) {
                        routePlan.waypoints = replanned.waypoints.map(clone);
                        routePlan.totalSegments = routePlan.waypoints.length;
                        segmentIndex = Math.min(segmentIndex, routePlan.totalSegments - 1);
                        log({ type: 'route.replanned', segmentIndex, reason: preview?.reason ?? 'preview_blocked', waypoints: clone(routePlan.waypoints) });
                        return admit();
                    }
                }
                return finish({ status: 'failed', reason: preview?.reason ?? 'route_preview_blocked', failedSegment: segmentIndex, preview: clone(preview), verificationPerformed: false });
            }
            const resolved = preview?.legs?.find(leg => leg.index === segmentIndex && leg.preview?.status === 'reachable')?.resolved
                ?? preview?.segments?.find(segment => segment.index === segmentIndex && segment.status === 'reachable')?.resolved;
            if (resolved) currentTarget = { x: resolved.x + 0.5, y: resolved.y + 1, z: resolved.z + 0.5 };
        }
        const admitted = bootstrap.admitIntent({
            id: `intent:mct-800-segment-${segmentIndex + 1}`,
            goal: `segment ${segmentIndex + 1}/${routePlan.totalSegments}: navigate to (${currentTarget.x},${currentTarget.y},${currentTarget.z})`,
            choice: { capability: 'navigate', timeoutMs: 180000, input: { target: currentTarget, range: routePlan.arrivalRadius, timeoutMs: 180000 }, taskId, segmentIndex },
        });
        log({ type: 'intent_admitted', segmentIndex, target: currentTarget, admitted: { accepted: admitted.accepted, intentId: admitted.intentId } });
        advancing = false;
    };
    const handleEvent = event => {
        if (settled) return;
        const observation = event?.payload?.event?.payload?.observation;
        if (event?.type === 'observation.recorded') {
            observationCount++;
            lastPosition = observation?.payload?.position ?? observation?.value?.position ?? lastPosition;
        }
        const action = actionOf(event);
        log({ type: 'runtime_event', eventType: event?.type, eventId: event?.id, segmentIndex, position: clone(lastPosition), action: action ? { capability: action.capability, taskId: action.taskId ?? null } : null, taskId: payloadOf(event).taskId ?? action?.taskId ?? null, result: resultOf(event), error: errorOf(event), resultStatus: payloadOf(event).resultStatus ?? resultOf(event)?.status ?? null, observationCount });
        if (isActionFailure(event)) {
            const actionId = resultOf(event)?.actionId ?? action?.actionId ?? payloadOf(event).actionId ?? event?.id;
            if (failedActionIds.has(actionId)) return;
            failedActionIds.add(actionId);
            if (replanRoute && !replanning) {
                void (async () => {
                    replanning = true;
                    const replanned = await replanRoute({ position: clone(lastPosition), target: clone(currentTarget), segmentIndex, failure: { result: resultOf(event), error: errorOf(event) }, route: clone(routePlan) });
                    replanning = false;
                    if (replanned?.waypoints?.length && !settled) {
                        routePlan.waypoints = replanned.waypoints.map(clone);
                        routePlan.totalSegments = routePlan.waypoints.length;
                        segmentIndex = Math.min(segmentIndex, routePlan.totalSegments - 1);
                        log({ type: 'route.replanned', segmentIndex, reason: 'action_failed', waypoints: clone(routePlan.waypoints) });
                        await admit();
                    } else if (!settled) await finish({ status: 'failed', reason: errorOf(event)?.message ?? 'segment_action_failed', failedSegment: segmentIndex, failure: { result: resultOf(event), error: errorOf(event) }, verificationPerformed: false });
                })();
            } else {
                void finish({ status: 'failed', reason: errorOf(event)?.message ?? 'segment_action_failed', failedSegment: segmentIndex, failure: { result: resultOf(event), error: errorOf(event) }, verificationPerformed: false });
            }
            return;
        }
        if (isActionCompletion(event)) {
            const actionId = resultOf(event)?.actionId ?? action?.actionId ?? payloadOf(event).actionId ?? event?.id;
            if (completedActionIds.has(actionId)) return;
            completedActionIds.add(actionId);
            segmentIndex++;
            if (segmentIndex >= routePlan.totalSegments) void verifySuccess();
            else void admit();
        }
    };
    const start = async () => {
        const completion = new Promise(resolve => { resolveRun = resolve; });
        await entry.host.start();
        bootstrap = entry.launcher.bootstrap;
        if (!bootstrap) throw new Error('ProductionBootstrap was not composed after host.start()');
        unsubscribe = bootstrap.subscribe(handleEvent);
        if (!lastPosition && typeof bootstrap.observe === 'function') {
            try {
                const initial = bootstrap.observe({ scope: 'self' });
                const observation = initial?.observations?.at?.(-1) ?? (Array.isArray(initial) ? initial.at(-1) : initial);
                lastPosition = observation?.payload?.position ?? observation?.value?.position ?? lastPosition;
                if (lastPosition) log({ type: 'initial_position', position: clone(lastPosition) });
            } catch (error) {
                log({ type: 'initial_position_failed', error: { message: error?.message ?? String(error) } });
            }
        }
        timer = setInterval(() => log({ type: 'progress', segmentIndex, totalSegments: routePlan.totalSegments, position: clone(lastPosition), observationCount }), 30000);
        const plan = bootstrap.createPlan({ id: planId, objective: `segmented route to (${routePlan.destination.x},${routePlan.destination.y},${routePlan.destination.z})`, tasks: [{ id: taskId, objective: `navigate from (${routePlan.start.x},${routePlan.start.y},${routePlan.start.z}) to (${routePlan.destination.x},${routePlan.destination.y},${routePlan.destination.z})`, acceptance: [{ type: 'world_state' }] }], members: [agentId] });
        log({ type: 'plan_created', planId: plan.plan?.id, taskIds: plan.plan?.taskIds });
        bootstrap.commitPlan({ planId });
        bootstrap.commitTask({ planId, taskId, actor: agentId });
        lease = bootstrap.acquireTaskLease({ planId, taskId, owner: agentId, ttlMs: leaseTtlMs });
        log({ type: 'task_lease.acquired', lease });
        await admit();
        return await completion;
    };
    const stopRunner = reason => finish({ status: 'failed', reason: reason ?? 'stopped', verificationPerformed: false });
    return { start, stop: stopRunner, route: routePlan, getState: () => ({ settled, stopped, segmentIndex, observationCount, currentTarget, lastPosition: clone(lastPosition), lease: clone(lease) }) };
}

async function main() {
    const routeDistance = number(process.env.MCT_ROUTE_X, -800);
    const runId = process.env.MCT_ROUTE_RUN_ID ?? `run:mct-route-${Math.abs(routeDistance)}-segmented`;
    const agentId = process.env.MCT_AGENT_ID ?? 'MCT_800S';
    const route = { start: { x: 0, y: 101, z: 32 }, destination: { x: routeDistance, y: 101, z: 32 }, arrivalRadius: 12 };
    let suppliedWaypoints = null;
    try { suppliedWaypoints = process.env.MCT_WAYPOINTS ? JSON.parse(process.env.MCT_WAYPOINTS) : null; } catch (error) { throw new Error(`MCT_WAYPOINTS must be JSON: ${error.message}`); }
    if (Array.isArray(suppliedWaypoints) && suppliedWaypoints.length) route.waypoints = suppliedWaypoints;
    const entry = await createProductionEntry({
        config: { agentId, runId, minecraft: { host: '127.0.0.1', port: 25587, auth: 'offline', version: '1.20.1', username: agentId, plugins: true }, model: { profile: null, providerName: 'static-segmented-route' }, runtime: { spawnTimeoutMs: 60000, autoObserveWorld: process.env.MCT_AUTO_OBSERVE !== '0', requiredCapabilities: ['navigate', 'observe', 'wait', 'stop'] } },
        launcherOverrides: { capabilityFacadeOptions: { defaultTimeoutMs: 180000 }, executorOptions: { defaultTimeoutMs: 180000 } },
        transportOptions: { host: '127.0.0.1', port: 30887, members: [agentId] },
    });
    const logPath = 'run/evidence/mct-800-segmented-20261107.jsonl';
    const fileLogger = value => { void appendFile(logPath, `${JSON.stringify(value)}\n`); console.log(JSON.stringify(value)); };
    let rcon = null;
    try { rcon = new RconClient({ password: 'mct-observability', port: 25576 }); await rcon.connect(); } catch { rcon = null; }
    const verifier = createRconTargetVerifier({ rcon, agentId, arrivalRadius: route.arrivalRadius });
    let terrainPlan = null;
    let routePlanRef = null;
    const terrainAware = process.env.MCT_TERRAIN_AWARE === '1';
    const waypointFor = terrainAware ? async (index, context) => {
        if (!terrainPlan) terrainPlan = entry.launcher.bootstrap.planTerrainRoute({
            start: route.start,
            target: route.destination,
            corridorWidth: number(process.env.MCT_CORRIDOR_WIDTH, 32),
            sampleStep: number(process.env.MCT_TERRAIN_SAMPLE_STEP, 8),
            scanStep: number(process.env.MCT_TERRAIN_SCAN_STEP, 8),
            scanRadius: number(process.env.MCT_TERRAIN_SCAN_RADIUS, Math.max(64, Math.abs(route.destination.x - route.start.x) / 2 + 32)),
        });
        const rawWaypoints = terrainPlan.selected?.waypoints ?? [];
        const waypoints = rawWaypoints.filter((point, pointIndex) => pointIndex === rawWaypoints.length - 1 || Math.hypot(point.x - route.start.x, point.z - route.start.z) > route.arrivalRadius);
        if (terrainPlan.selected) terrainPlan.selected.waypoints = waypoints;
        if (routePlanRef && waypoints.length) {
            routePlanRef.waypoints = waypoints;
            routePlanRef.totalSegments = waypoints.length;
        }
        const target = waypoints[index] ?? route.destination;
        fileLogger({ type: 'terrain_route_selected', index, target, selected: terrainPlan.selected, candidateCount: terrainPlan.candidates?.length ?? 0 });
        return target;
    } : null;
    const previewEnabled = process.env.MCT_ROUTE_PREVIEW === '1';
    const previewRoute = previewEnabled ? async ({ position, target, waypoints, segmentIndex }) => {
        const chain = Array.isArray(waypoints) && waypoints.length ? waypoints : [target];
        const legs = [];
        let from = position;
        for (let index = Math.max(0, segmentIndex); index < chain.length; index += 1) {
            const requested = chain[index];
            const center = from ?? position ?? route.start;
            const network = entry.launcher.worldAdapter.surfaceQuery({ center: { x: center.x, z: center.z }, radius: number(process.env.MCT_PREVIEW_RADIUS, 64), resolution: number(process.env.MCT_PREVIEW_RESOLUTION, 8), scanStep: number(process.env.MCT_PREVIEW_SCAN_STEP, 8), maxCells: number(process.env.MCT_PREVIEW_MAX_CELLS, 1024) });
            const surface = previewSurfaceRoute(network, { position: center, waypoints: [requested], defaultTolerance: requested?.tolerance ?? route.arrivalRadius });
            const resolved = surface.segments?.[0]?.resolved;
            if (!resolved) return { kind: 'route_preview', status: 'blocked', legs, failedLeg: index, reason: 'surface_target_unresolved', surface };
            const resolvedTarget = { x: resolved.x + 0.5, y: resolved.y + 1, z: resolved.z + 0.5 };
            const preview = await entry.launcher.worldAdapter.previewNavigation({ target: resolvedTarget, range: route.arrivalRadius, timeoutMs: number(process.env.MCT_PATH_PREVIEW_TIMEOUT, 5000), tickTimeoutMs: number(process.env.MCT_PATH_PREVIEW_TICK, 50) });
            legs.push({ index, from: clone(from), requested: clone(requested), resolved: clone(resolvedTarget), surface: clone(surface), preview: clone(preview) });
            if (preview.status !== 'reachable') return { kind: 'route_preview', status: preview.status === 'unknown' ? 'unknown' : 'blocked', legs, failedLeg: index, reason: preview.reason ?? 'pathfinder_preview_failed' };
            from = preview.target;
            if (index === segmentIndex) break;
        }
        return { kind: 'route_preview', status: 'reachable', legs, finalPosition: clone(from) };
    } : null;
    let suppliedReplan = null;
    try { suppliedReplan = process.env.MCT_REPLAN_WAYPOINTS ? JSON.parse(process.env.MCT_REPLAN_WAYPOINTS) : null; } catch (error) { throw new Error(`MCT_REPLAN_WAYPOINTS must be JSON: ${error.message}`); }
    const replanRoute = Array.isArray(suppliedReplan) && suppliedReplan.length ? async ({ segmentIndex, failure, preview }) => ({ waypoints: suppliedReplan, source: 'supplied_route_edit', segmentIndex, failure, preview }) : null;
    const runner = createSegmentedRunner({ entry, route, segmentLength: number(process.env.MCT_SEGMENT_LENGTH, 40), waypointFor, previewRoute, replanRoute, verifyTarget: verifier, logger: fileLogger });
    routePlanRef = runner.route;
    process.once('SIGINT', () => { void runner.stop('SIGINT'); });
    process.once('SIGTERM', () => { void runner.stop('SIGTERM'); });
    try { await runner.start(); } finally { rcon?.close?.(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();

export { main };
