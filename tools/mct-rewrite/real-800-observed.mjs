import { appendFile } from 'node:fs/promises';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';

const routeDistance = Number(process.env.MCT_ROUTE_X ?? -800);
const runId = process.env.MCT_ROUTE_RUN_ID ?? `run:mct-route-${Math.abs(routeDistance)}`;
const route = { start: { x: 0, y: 101, z: 32 }, destination: { x: routeDistance, y: 101, z: 32 }, arrivalRadius: 12 };
const config = {
    agentId: process.env.MCT_AGENT_ID ?? 'MCT_800A',
    runId,
    minecraft: { host: '127.0.0.1', port: 25587, auth: 'offline', version: '1.20.1', username: process.env.MCT_AGENT_ID ?? 'MCT_800A', plugins: true },
    model: { profile: null, providerName: 'static-800-route' },
    runtime: { spawnTimeoutMs: 60000, autoObserveWorld: process.env.MCT_AUTO_OBSERVE !== '0', requiredCapabilities: ['navigate', 'observe', 'wait', 'stop'] },
};
const agentId = config.agentId;
const entry = await createProductionEntry({
    config,
    launcherOverrides: { capabilityFacadeOptions: { defaultTimeoutMs: 1800000 }, executorOptions: { defaultTimeoutMs: 1800000 } },
    transportOptions: { host: '127.0.0.1', port: 30887, members: [agentId] },
});
const logPath = 'run/evidence/mct-800-observed-20261107.jsonl';
let logQueue = Promise.resolve();
const write = value => {
    const line = `${JSON.stringify(value)}\n`;
    logQueue = logQueue.then(() => appendFile(logPath, line));
    console.log(JSON.stringify(value));
    return logQueue;
};
const started = await entry.host.start();
let observationCount = 0;
const originalSubscribe = entry.launcher.bootstrap.subscribe.bind(entry.launcher.bootstrap);
originalSubscribe((event, state) => {
    const observation = event.payload?.event?.payload?.observation;
    if (event.type === 'observation.recorded') {
        observationCount++;
        if (observationCount % 20 !== 0) return;
    }
    const payload = event.payload?.event?.payload ?? event.payload ?? {};
    const resultValue = payload.result ?? payload.event?.payload?.result ?? null;
    const errorValue = payload.error ?? resultValue?.error ?? payload.event?.payload?.error ?? null;
    const action = payload.action ?? payload.event?.payload?.action ?? null;
    void write({
        type: 'runtime_event',
        at: Date.now(),
        eventType: event.type,
        eventId: event.id,
        agentId: entry.config.agentId,
        position: observation?.value?.position ?? observation?.payload?.position ?? null,
        action: action ? { capability: action.capability, taskId: action.taskId ?? null } : null,
        taskId: payload.taskId ?? action?.taskId ?? null,
        result: resultValue,
        error: errorValue,
        resultStatus: payload.resultStatus ?? resultValue?.status ?? null,
        stateStatus: state?.runtime?.runtime?.status ?? state?.runtime?.status ?? null,
    });
});
const bot = entry.launcher.bot;
for (const type of ['error', 'end', 'kicked', 'death']) bot?.on?.(type, value => void write({ type: `bot.${type}`, at: Date.now(), value: value?.message ?? String(value ?? '') }));

if (process.env.MCT_SKIP_PREP !== '1') {
    const prep = new RconClient({ password: 'mct-observability', port: 25576 });
    await prep.connect();
    for (const command of ['difficulty normal', 'gamerule doMobSpawning false', 'kill @e[type=zombie]', 'kill @e[type=skeleton]', 'kill @e[type=creeper]', 'kill @e[type=spider]', 'time set day']) await prep.command(command);
    prep.close();
    await write({ type: 'world_prepared', at: Date.now(), policy: 'normal difficulty, hostile spawn disabled, existing hostile mobs cleared' });
} else {
    await write({ type: 'world_prepared', at: Date.now(), policy: 'preflight prepared before Agent connect' });
}
try {
    const plan = entry.launcher.bootstrap.createPlan({
        id: 'plan:mct-800',
        objective: 'three-agent route replacement: bounded observed 800-block route',
        tasks: [{ id: 'task:mct-800', objective: `navigate from (0,101,32) to (${route.destination.x},101,32)`, acceptance: [{ type: 'world_state' }] }],
        members: [agentId],
    });
    await write({ type: 'plan_created', at: Date.now(), planId: plan.plan?.id, taskIds: plan.plan?.taskIds });
    try { await write({ type: 'plan_committed', at: Date.now(), value: entry.launcher.bootstrap.commitPlan({ planId: 'plan:mct-800' }) }); } catch (error) { await write({ type: 'plan_commit_error', at: Date.now(), error: { message: error.message, code: error.code } }); }
    try { await write({ type: 'task_committed', at: Date.now(), value: entry.launcher.bootstrap.commitTask({ planId: 'plan:mct-800', taskId: 'task:mct-800', agent: agentId }) }); } catch (error) { await write({ type: 'task_commit_error', at: Date.now(), error: { message: error.message, code: error.code } }); }
    try { await write({ type: 'task_lease', at: Date.now(), value: entry.launcher.bootstrap.acquireTaskLease({ planId: 'plan:mct-800', taskId: 'task:mct-800', owner: agentId, ttlMs: 600000 }) }); } catch (error) { await write({ type: 'task_lease_error', at: Date.now(), error: { message: error.message, code: error.code } }); }
} catch (error) { await write({ type: 'plan_error', at: Date.now(), error: { message: error.message, code: error.code } }); }
const admitted = entry.launcher.bootstrap.admitIntent({
    id: 'intent:mct-800-route',
    goal: `navigate ${Math.abs(route.destination.x)} blocks west to (${route.destination.x},101,32)`,
    choice: { capability: 'navigate', timeoutMs: 1800000, input: { target: route.destination, range: route.arrivalRadius, timeoutMs: 1800000 }, taskId: 'task:mct-800' },
});
await write({ type: 'intent_admitted', at: Date.now(), admitted });
const poll = setInterval(() => {
    const snapshot = entry.launcher.bootstrap.snapshot();
    void write({
        type: 'progress',
        at: Date.now(),
        lifecycle: snapshot.lifecycle,
        runtime: {
            status: snapshot.runtime?.runtime?.status ?? null,
            activeAction: snapshot.runtime?.runtime?.activeAction?.capability ?? null,
            position: snapshot.runtime?.observations?.at?.(-1)?.value?.position ?? null,
        },
        eventCount: snapshot.events?.length ?? 0,
    });
}, 30000);
const stop = async reason => { clearInterval(poll); await write({ type: 'stopping', at: Date.now(), reason }); await entry.host.stop(reason); process.exit(0); };
process.once('SIGINT', () => { void stop('SIGINT'); });
process.once('SIGTERM', () => { void stop('SIGTERM'); });
