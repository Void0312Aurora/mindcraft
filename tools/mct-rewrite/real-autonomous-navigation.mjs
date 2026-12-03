import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { createAutonomyRecorder } from '../../src/mct/runtime/autonomy-recorder.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';

// Only these three known scalar/vector SNBT schemas are accepted. Match the
// entire response value, preserve raw evidence, reject suffix/truncated data.
function serverScalar(raw,agentId){if(typeof raw!=='string'||Buffer.byteLength(raw,'utf8')>4096)throw new Error('RCON scalar is missing or oversized');const prefix=agentId+' has the following entity data:';if(!raw.startsWith(prefix))throw new Error('RCON scalar subject/prefix mismatch');return raw.slice(prefix.length).trim();}
function serverNumber(text){if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[bBsSlLfFdD]?$/.test(text))throw new Error('Unknown scalar SNBT number');const value=Number(text.replace(/[bBsSlLfFdD]$/,''));if(!Number.isFinite(value))throw new Error('Non-finite SNBT number');return value;}
function crossCheckDestination({position,health,dimension,agentId,target,radius=4}){try{const pos=serverScalar(position,agentId);if(!pos.startsWith('[')||!pos.endsWith(']'))throw new Error('Pos is not a complete SNBT vector');const values=pos.slice(1,-1).split(',').map(value=>serverNumber(value.trim()));if(values.length!==3)throw new Error('Pos requires exactly three entries');const quoted=serverScalar(dimension,agentId);if(!/^"(?:minecraft:)?[a-z0-9_./-]+"$/.test(quoted))throw new Error('Dimension is not a complete quoted identifier');const dim=JSON.parse(quoted).replace(/^minecraft:/,'');const alive=serverNumber(serverScalar(health,agentId))>0,distance=Math.hypot(values[0]-target.x,values[1]-target.y,values[2]-target.z);return{verified:alive&&dim==='overworld'&&distance<=radius,status:'known',position:{x:values[0],y:values[1],z:values[2]},alive,dimension:dim,distance};}catch(error){return{verified:false,status:'unknown',reason:error.message};}}

// Live harness: real Mineflayer + configured model + the single goal controller.
// It supplies only a frozen destination contract and budgets, never a task/route.
export async function runLiveNavigation({ maxDurationMs = 360000, maxDecisions = 24, target = { x: -64, y: 98, z: 32 }, agentId = 'MCT_LiveLLM', observerWaitMs = 0, startPosition = null, maxOutputTokens = 8192, modelTimeoutMs = 90000 } = {}) {
    if (!target || !['x','y','z'].every(key=>typeof target[key]==='number'&&Number.isFinite(target[key]))) throw new TypeError('typed root target requires explicit finite x/y/z');
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 256 || maxOutputTokens > 65536) throw new TypeError('maxOutputTokens must be an integer in [256,65536]');
    if (!/^[A-Za-z0-9_]{1,16}$/.test(agentId)) throw new TypeError('agentId must be a Minecraft username');
    if (startPosition && !['x', 'y', 'z'].every(key => typeof startPosition[key] === 'number' && Number.isFinite(startPosition[key]))) throw new TypeError('startPosition requires finite x/y/z');
    const runId = `run:llm-navigation-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const directory = resolve('run/evidence', runId.replace(/[^a-zA-Z0-9._-]/g, '_'));
    await mkdir(directory, { recursive: true });
    const profile = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8')).model;
    const properties = await readFile('run/ordinary-survival-1.20.1/server.properties', 'utf8');
    const password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
    if (!password) throw new Error('configured local RCON password is required');
    const rcon = new RconClient({ port: 25576, password });
    const command = async text => {
        let timer;
        try { return (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RCON_TIMEOUT')), 5000); })])).body; }
        finally { clearTimeout(timer); }
    };
    const summary = { runId, agentId, realLlmInvoked: false, realMinecraft: true, provider: profile.api, model: profile.model, target, maxDurationMs, maxDecisions, maxOutputTokens, modelTimeoutMs, startedAt: new Date().toISOString(), decisions: [], toolResults: [], runtimeFailures: [], serverFacts: {}, directory };
    let entry;
    let recorder;
    let timer;
    let unsubscribe;
    let actionCount = 0;
    let latestPosition = null;
    const persist = async () => writeFile(join(directory, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
    try {
        await rcon.connect();
        summary.serverFacts.playersBefore = await command('list');
        summary.serverFacts.difficulty = await command('difficulty');
        summary.serverFacts.mobSpawning = await command('gamerule doMobSpawning');
        summary.serverFacts.daytime = await command('time query daytime');
        entry = await createProductionEntry({
            config: {
                agentId, runId,
                minecraft: { host: '127.0.0.1', port: 25587, auth: 'offline', version: '1.20.1', username: agentId, plugins: true },
                model: { providerName: `configured:${profile.api}`, profile: { ...profile, params: { ...(profile.params ?? {}), max_tokens: maxOutputTokens } } },
                runtime: { autoObserveWorld: true, requiredCapabilities: ['navigate', 'observe', 'wait', 'stop'] },
            },
            transportOptions: { host: '127.0.0.1', port: 30887, members: [agentId] },
        });
        await entry.host.start();
        if (startPosition) {
            // Explicit pre-goal placement for a controlled comparison. No route,
            // model answer, or later movement is supplied by this harness.
            summary.setup = { source: 'pre-goal RCON placement', position: startPosition, response: await command(`tp ${agentId} ${startPosition.x} ${startPosition.y} ${startPosition.z}`) };
            const bot = entry.launcher.bot;
            await new Promise((resolve, reject) => {
                const check = () => {
                    const p = bot.entity?.position;
                    if (p && Math.hypot(p.x - startPosition.x, p.y - startPosition.y, p.z - startPosition.z) < 0.25) { cleanup(); resolve(); }
                };
                const cleanup = () => { clearTimeout(deadline); bot.removeListener('move', check); };
                const deadline = setTimeout(() => { cleanup(); reject(new Error('initial position not observed')); }, 5000);
                bot.on('move', check);
                check();
            });
        }
        const start = await entry.launcher.bootstrap.observe({ scope: 'self' });
        summary.initialObservation = start.observations?.find(item => item.kind === 'self_state')?.value ?? null;
        latestPosition = summary.initialObservation?.position ?? null;
        summary.initialRconPosition = await command(`data get entity ${agentId} Pos`);
        recorder = await createAutonomyRecorder({ runId, onError: () => { void entry.host.stopGoal('recorder_failed').catch(() => {}); } });
        summary.eventPath = recorder.path;
        unsubscribe = entry.launcher.bootstrap.runtime.shell.subscribe(event => {
            if (event.type === 'action.started') actionCount++;
            if (event.type === 'action.failed') summary.runtimeFailures.push({ type: event.type, payload: event.payload, at: Date.now() });
        });
        timer = setInterval(() => {
            const state = entry.launcher.bootstrap.runtime.state;
            latestPosition = entry.launcher.bot?.entity?.position ?? latestPosition;
            console.log(JSON.stringify({ event: 'live.progress', status: entry.host.controllers.get(agentId)?.status, decisions: summary.decisions.length, actions: actionCount, position: latestPosition, runtime: state.status }));
        }, 10000);
        console.log(JSON.stringify({ event: 'live.started', runId, agentId, directory, initialPosition: latestPosition, model: profile.model, budgets: { maxDurationMs, maxDecisions, maxTotalTokens: 120000 } }));
        if (observerWaitMs > 0) await new Promise(resolve => setTimeout(resolve, Math.min(observerWaitMs, 15000)));
        summary.rootContract={id:'goal:live-navigation',objective:'自主选择任务与路线抵达明确三维目标。根据真实观察与工具反馈决定查询、Task DAG、claim、路线、失败后的调整；完成后请求独立根验收。',participants:[agentId],acceptance:[{id:'destination',type:'position',subject:agentId,target:{...target},radius:4,dimension:'overworld'},{id:'alive',type:'health',subject:agentId,min:Number.MIN_VALUE,dimension:'overworld'}],constraints:[],maxAgeMs:5000};
        summary.result = await entry.host.startGoal(summary.rootContract, {
            maxDurationMs, maxDecisions, maxTotalTokens: 120000, modelTimeoutMs, actionTimeoutMs: 45000, toolTimeoutMs: 15000, maxTerrainCells: 256,
            onEvent(event) {
                recorder.record(event);
                if (event.type === 'autonomy.goal.model_failed') {
                    summary.modelFailures ??= [];
                    summary.modelFailures.push(event.payload);
                    console.log(JSON.stringify({ event: 'live.model_failed', ...event.payload }));
                }
                if (event.type === 'autonomy.goal.context') {
                    summary.contextMetrics ??= [];
                    summary.contextMetrics.push({ intentId: event.payload.intentId, ...event.payload.metrics });
                }
                if (event.type === 'autonomy.goal.decision') {
                    summary.realLlmInvoked = true;
                    const item = { id: event.payload.decision.id, choice: event.payload.decision.choice, rationale: event.payload.decision.rationale, usage: event.payload.usage, at: event.at };
                    summary.decisions.push(item);
                    console.log(JSON.stringify({ event: 'live.decision', index: summary.decisions.length, ...item }));
                }
                if (event.type === 'autonomy.goal.tool_result') {
                    const value = event.payload.result;
                    const item = { decisionId: event.payload.decisionId, kind: event.payload.choice?.kind, status: value.status, reason: value.reason ?? null, position: value.position ?? null, target: value.target ?? null, at: event.at };
                    summary.toolResults.push(item);
                    console.log(JSON.stringify({ event: 'live.tool_result', ...item }));
                }
            },
            onFinish: () => recorder.close(),
        });
        await writeFile(join(directory, 'projection-snapshot.json'), JSON.stringify(entry.socketHost.transport.snapshot({}), null, 2), 'utf8');
        summary.projectionSnapshotPath = join(directory, 'projection-snapshot.json');
        summary.finalRconPosition = await command(`data get entity ${agentId} Pos`);
        summary.finalRconHealth = await command(`data get entity ${agentId} Health`);
        summary.finalRconFood = await command(`data get entity ${agentId} foodLevel`);
        summary.finalRconDimension = await command(`data get entity ${agentId} Dimension`);
        summary.finalPosition = entry.launcher.bot?.entity?.position ?? null;
        summary.independentCrossCheck=crossCheckDestination({position:summary.finalRconPosition,health:summary.finalRconHealth,dimension:summary.finalRconDimension,agentId,target,radius:4});
        summary.verified=summary.result.status==='succeeded'&&summary.result.verification?.verified===true&&summary.independentCrossCheck.verified;
        summary.controllers=entry.host.snapshot().controllers;
        const coordination=entry.launcher.bootstrap.runtime.coordination.snapshot();
        summary.tasks=coordination.tasks;summary.plans=coordination.plans;
        summary.verifications=coordination.verifications;
        summary.root=entry.launcher.authority.getGoal(summary.rootContract.id);
        summary.actions = actionCount;
    } catch (error) {
        summary.error = { code: error.code ?? 'LIVE_TEST_ERROR', message: error.message };
        console.error(JSON.stringify({ event: 'live.error', ...summary.error }));
    } finally {
        if (timer) clearInterval(timer);
        unsubscribe?.();
        try { await entry?.host.stop('live_test_complete'); summary.hostStopped = Boolean(entry); }
        catch (error) { summary.cleanupError = { code: error.code ?? 'CLEANUP_ERROR', message: error.message }; }
        rcon.close();
        summary.finishedAt = new Date().toISOString();
        await persist();
    }
    console.log(JSON.stringify({ event: 'live.finished', runId, status: summary.result?.status ?? 'failed', verified: summary.verified??false, decisions: summary.decisions.length, actions: summary.actions ?? 0, totalTokens: summary.result?.budget?.totalTokens, finalPosition: summary.finalPosition, finalRconPosition: summary.finalRconPosition, summaryPath: join(directory, 'summary.json'), error: summary.error ?? null }));
    return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    await runLiveNavigation({ maxDurationMs: Number(process.env.MCT_LIVE_DURATION_MS ?? 360000), maxDecisions: Number(process.env.MCT_LIVE_DECISIONS ?? 24), agentId: process.env.MCT_LIVE_AGENT ?? 'MCT_LiveLLM', observerWaitMs: Number(process.env.MCT_LIVE_OBSERVER_WAIT_MS ?? 0), startPosition: process.env.MCT_LIVE_START_JSON ? JSON.parse(process.env.MCT_LIVE_START_JSON) : null, maxOutputTokens: Number(process.env.MCT_LIVE_MAX_OUTPUT_TOKENS ?? 8192), modelTimeoutMs: Number(process.env.MCT_LIVE_MODEL_TIMEOUT_MS ?? 90000) });
}
