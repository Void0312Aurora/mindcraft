import { readFile } from 'node:fs/promises';
import { createMctProductionLauncherFromConfig } from '../../src/mct/runtime/production-launcher.js';
import { createProductionConfig } from '../../src/mct/runtime/production-config.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { openProbeTask } from './probe-task.mjs';

function configPath(argv) {
    const index = argv.indexOf('--config');
    return index >= 0 ? argv[index + 1] : process.env.MCT_RUNTIME_CONFIG;
}
const argv = process.argv.slice(2);
const executeRequested = argv.includes('--execute');
const filePath = configPath(argv);
if (!filePath) throw new Error('MCT_RUNTIME_CONFIG or --config <path> is required.');
const raw = JSON.parse(await readFile(filePath, 'utf8'));
const config = createProductionConfig(raw);

async function runPostStartCommands() {
    const commands = Array.isArray(raw.postStartCommands) ? raw.postStartCommands : [];
    if (!commands.length) return [];
    const password = process.env.MCT_RCON_PASSWORD;
    if (!password) throw new Error('MCT_RCON_PASSWORD is required when postStartCommands are configured.');
    const rcon = new RconClient({ host: raw.rcon?.host ?? config.minecraft.host, port: raw.rcon?.port ?? 25575, password });
    try {
        await rcon.connect();
        const responses = [];
        for (const command of commands) responses.push(await rcon.command(String(command)));
        return responses.map(response => response.body);
    } finally { rcon.close(); }
}
const staticDecision = raw.staticDecision ?? null;
const effectiveDecision = staticDecision ? JSON.parse(JSON.stringify(staticDecision)) : null;
if (executeRequested && !effectiveDecision) throw new Error('--execute requires an explicit staticDecision for this bounded one-shot probe.');
const staticProvider = effectiveDecision ? { async generate() { return { output: JSON.stringify(effectiveDecision) }; } } : null;
const launcher = createMctProductionLauncherFromConfig(config, { modelProvider: raw.modelProvider ?? staticProvider });
let activeProbe = null;
const shutdown = async reason => {
    try {
        try { await launcher.bootstrap?.stop(); await activeProbe?.release(); }
        finally { activeProbe = null; await launcher.stop({ reason }); }
    } finally { process.exit(0); }
};
process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });

const started = await launcher.start();
const postStartResponses = await runPostStartCommands();
if (postStartResponses.length) await new Promise(resolve => setTimeout(resolve, raw.postStartDelayMs ?? 500));
let oneShot = null;
if (raw.oneShot === true || process.env.MCT_ONE_SHOT === '1' || executeRequested) {
    // Without --execute this path only observes: raw.task/staticDecision alone
    // never creates a Task, claims a lease, or dispatches a body capability.
    let taskRuntime = null, executed = null, worldEvidence = null, verification = null;
    let failed = false;
    try {
        const observed = await launcher.bootstrap.observe({ scope: raw.observeScope ?? 'full' });
        if (executeRequested) {
            const selfPosition = observed.observations?.find(item => item.kind === 'self_state')?.value?.position ?? null;
            const choiceInput = effectiveDecision.choice?.input;
            if (choiceInput?.target === '$self_adjacent' && selfPosition) choiceInput.target = { x: Math.floor(selfPosition.x) + 1, y: Math.floor(selfPosition.y), z: Math.floor(selfPosition.z) };
            const intentId = effectiveDecision.intentId ?? 'intent:oneshot';
            const decision = await launcher.bootstrap.decide({ intentId, intents: [{ id: intentId, goal: raw.goal ?? 'run one explicit bounded primitive probe' }] });
            if (decision.status === 'accepted') {
                const task = raw.task ?? {};
                activeProbe = await openProbeTask(launcher.bootstrap, {
                    planId: task.planId ?? 'plan:oneshot-probe', taskId: task.taskId ?? 'task:oneshot-probe',
                    objective: task.description ?? task.objective ?? raw.goal ?? 'Explicit bounded one-shot primitive probe',
                    acceptance: task.acceptance ?? [{ type: 'world_state', key: 'position' }], ttlMs: task.leaseMs ?? 30000,
                });
                taskRuntime = { taskRef: activeProbe.taskRef, planId: activeProbe.taskRef.planId, taskId: activeProbe.taskRef.taskId, leaseId: activeProbe.lease.id, fence: activeProbe.lease.fence, kind: activeProbe.kind, rootGoalVerified: false };
                executed = await activeProbe.execute(decision);
                // Optional configured acceptance remains an independent world read
                // and the authority policy, not an action-success/verified flag.
                if (raw.task) {
                    worldEvidence = await launcher.bootstrap.recordWorldEvidence({ taskRef: activeProbe.taskRef, requirements: task.evidenceRequirements ?? task.acceptance ?? ['position'] });
                    verification = await launcher.bootstrap.verifyTask({ taskRef: activeProbe.taskRef, leaseId: activeProbe.lease.id, fence: activeProbe.lease.fence, evidenceIds: worldEvidence.evidence.map(item => item.id) });
                }
            } else executed = { status: decision.status, result: null };
        }
        oneShot = {
            executeRequested, rootGoalVerified: false, task: taskRuntime,
            executionSkipped: executeRequested ? null : 'explicit --execute flag not supplied',
            observed: { count: observed.observations?.length ?? 0, kinds: observed.observations?.map(item => item.kind) ?? [], position: observed.observations?.find(item => item.kind === 'self_state')?.value?.position ?? null, worldTick: observed.observations?.find(item => item.kind === 'self_state')?.worldTick ?? null },
            executed: executed ? { status: executed.status, actionCapability: executed.action?.capability ?? null, resultStatus: executed.result?.status ?? null, ok: executed.result?.ok ?? false, error: executed.result?.error ?? null } : null,
            worldEvidence: worldEvidence ? { count: worldEvidence.evidence?.length ?? 0, complete: worldEvidence.complete, missingScopes: worldEvidence.missingScopes, trust: worldEvidence.evidence?.[0]?.trust ?? null, independent: worldEvidence.evidence?.[0]?.independent ?? null, worldTick: worldEvidence.evidence?.[0]?.worldTick ?? null } : null,
            verification: verification ? { scope: 'probe_task_acceptance', rootGoalVerified: false, status: verification.result?.status ?? null, verified: verification.result?.verified ?? false, taskStatus: verification.collaboration?.status ?? null, leaseReleased: verification.collaboration?.lease === null } : null,
        };
    } catch (error) { failed = true; throw error; }
    finally {
        try { await launcher.bootstrap.stop(); await activeProbe?.release(); }
        finally { activeProbe = null; if (failed) await launcher.stop({ reason: 'one_shot_failed' }); }
    }
}
console.log(JSON.stringify({ event: 'mct.production.started', state: started.state, agentId: started.agentId, runId: started.runId, capabilityFacade: started.capabilityFacade, worldEvidence: started.runtime?.worldEvidence ?? null, postStartCommands: postStartResponses.length, oneShot }));
if (oneShot) await shutdown('one_shot_complete');
