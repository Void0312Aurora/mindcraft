import { startProductionEntry } from './src/mct/runtime/production-entry.js';

const configPath = process.env.MCT_RUNTIME_CONFIG ?? 'config/mct-mvp/new-runtime-production.json';
const entry = await startProductionEntry({ configPath });
console.log(JSON.stringify({ event: 'mct.production.entry.started', agents: entry.started.launchers.map(item => ({ agentId: item.agentId, state: item.state })), runId: entry.config.runId, network: entry.started.network, autonomyRecordPath: entry.autonomyRecordPath }));
if (entry.goalCompletion) {
    void entry.goalCompletion.then(result => console.log(JSON.stringify({ event: 'mct.goal.finished', ...result }))).catch(error => console.error(JSON.stringify({ event: 'mct.goal.error', code: error.code ?? 'GOAL_ERROR', message: error.message })));
}
let stopping = false;
const stop = async reason => {
    if (stopping) return;
    stopping = true;
    try { await entry.host.stop(reason); }
    catch (error) { console.error(JSON.stringify({ event: 'mct.production.stop.error', message: error.message })); process.exitCode = 1; }
};
process.once('SIGINT', () => { void stop('SIGINT'); });
process.once('SIGTERM', () => { void stop('SIGTERM'); });
