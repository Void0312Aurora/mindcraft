import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { CoordinationAuthorityService } from '../../src/mct/coordination/authority-service.js';
import { openProbeTask } from './probe-task.mjs';

// Explicit live-provider primitive probe, not a root-goal verification run.
const profile = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8')).model;
const agentId = 'MCT_RealModel', runId = 'run:real-model-production';
const authority = new CoordinationAuthorityService({ runId, members: [agentId] });
const bot = new EventEmitter();
bot.entity = { position: { x: 0, y: 64, z: 0 } };
bot.player = { username: agentId };
bot.quit = () => {};
const world = {
    snapshot() { return [{ id: 'observation:real-model', runId, agentId, kind: 'self_state', value: { position: { x: 0, y: 64, z: 0 }, dimension: 'overworld', inventory: [], health: 20, food: 20 }, observedAt: Date.now(), worldTick: 1, confidence: 1, complete: true }]; },
    subscribe() { return { unsubscribe() {} }; },
    close() {},
};
const launcher = new MctProductionLauncher({
    agentId, runId, coordinationAuthority: authority,
    bot, botFactory: async () => bot, capabilityFacadeFactory: null,
    worldAdapterFactory: () => world,
    driverFactory: () => ({ wait: async input => ({ waitedMs: input.durationMs ?? 0 }) }),
    modelProfile: profile, providerName: `configured:${profile.api ?? 'model'}`,
});
const socketHost = new MctSocketIoHost({ transportOptions: { runId, authority, members: [agentId] } });
const host = new MctProductionHost({ launcher, socketHost });
let probe;
try {
    await host.start();
    assert.equal(launcher.bootstrap.authority, socketHost.transport.authority);
    const decision = await launcher.bootstrap.decide({
        intentId: 'intent:real-model-production',
        intents: [{ id: 'intent:real-model-production', goal: 'perform one bounded wait action' }],
        observation: { position: { x: 0, y: 64, z: 0 }, worldTick: 1 },
        allowedCapabilities: ['wait'],
    });
    assert.equal(decision.status, 'accepted');
    probe = await openProbeTask(launcher.bootstrap, { objective: 'Explicit bounded wait primitive selected by the configured model; no root-goal claim.', ttlMs: 30000 });
    const executed = await probe.execute(decision);
    assert.equal(executed.result.status, 'succeeded');
    const runtimeIntent = launcher.bootstrap.runtime.state.intents['intent:real-model-production'];
    assert.equal(runtimeIntent.status, 'completed');
    console.log(JSON.stringify({
        status: decision.status, decisionIntentId: decision.decision.intentId,
        choiceType: decision.decision.choice?.type ?? null,
        action: runtimeIntent.status, probeTaskRef: probe.taskRef,
        verificationScope: 'primitive_dispatch_only', rootGoalVerified: false,
        provider: decision.usage?.provider ?? `configured:${profile.api ?? 'model'}`,
    }));
} finally {
    try { await launcher.bootstrap?.stop(); await probe?.release(); }
    finally { await host.stop(); }
}
