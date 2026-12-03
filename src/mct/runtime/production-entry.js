import { readFile } from 'node:fs/promises';
import { createProductionConfig, configToLauncherOptions } from './production-config.js';
import { MctProductionLauncher } from './production-launcher.js';
import { MctProductionHost } from './production-host.js';
import { MctSocketIoHost } from '../transport/socketio-host.js';
import { createAutonomyRecorder } from './autonomy-recorder.js';
import { CoordinationAuthorityService } from '../coordination/authority-service.js';
import { createId } from '../core/ids.js';

export async function loadProductionConfigFile(configPath) {
    if (!configPath) throw new TypeError('configPath is required.');
    const raw = JSON.parse(await readFile(configPath, 'utf8'));
    return { raw, config: createProductionConfig(raw) };
}
export async function createProductionEntry({ configPath = null, config = null, authority = null, launcherOverrides = {}, agentOverrides = {}, transportOptions = {}, hostOptions = {} } = {}) {
    const loaded = configPath ? await loadProductionConfigFile(configPath) : { raw: config, config: createProductionConfig(config ?? {}) };
    const transportConfig = loaded.config.transport ?? {};
    const overrides = loaded.config.agents.map(agent => ({ ...launcherOverrides, ...(agentOverrides[agent.agentId] ?? {}) }));
    const supplied = [authority, transportOptions.authority, ...overrides.map(value => value.coordinationAuthority ?? value.bootstrapOptions?.coordinationAuthority)].filter(Boolean);
    if (supplied.some(value => value !== supplied[0])) throw new TypeError('Production entry requires one shared authority.');
    const runId = loaded.config.runId ?? supplied[0]?.runId ?? createId('run');
    const members = transportOptions.members ?? transportConfig.members ?? loaded.config.agents.map(agent => agent.agentId);
    const memberIds = members.map(member => typeof member === 'string' ? member : member.agentId ?? member.id);
    if (loaded.config.agents.some(agent => !memberIds.includes(agent.agentId))) throw new TypeError('Every configured agent must be a registered run member.');
    const shared = supplied[0] ?? new CoordinationAuthorityService({ runId, members });
    if (shared.runId !== runId || transportOptions.runId && transportOptions.runId !== runId) throw new TypeError('Production entry run identity differs from authority.');
    const resolvedConfig = Object.freeze({ ...loaded.config, runId });
    const launchers = resolvedConfig.agents.map((agent, index) => new MctProductionLauncher({ ...configToLauncherOptions(resolvedConfig, agent.agentId), ...overrides[index], runId, agentId: agent.agentId, coordinationAuthority: shared }));
    const socketHost = new MctSocketIoHost({ host: transportOptions.host ?? transportConfig.host ?? '127.0.0.1', port: transportOptions.port ?? transportConfig.port ?? 0, transportOptions: { ...transportConfig, ...transportOptions, runId, members, authority: shared } });
    const host = new MctProductionHost({ ...hostOptions, launchers, socketHost, goalOptions: { ...resolvedConfig.autonomy, ...(hostOptions.goalOptions ?? {}) } });
    return { raw: loaded.raw, config: resolvedConfig, authority: shared, launchers, launcher: launchers[0], socketHost, host };
}
export async function startProductionEntry(options = {}) {
    const entry = await createProductionEntry(options);
    let recorder = null;
    try {
        const started = await entry.host.start();
        let goalCompletion = null;
        if (entry.config.autonomy?.goal) {
            recorder = await createAutonomyRecorder({ runId: entry.config.runId, directory: options.evidenceDirectory ?? 'run/evidence', onError: () => { void entry.host.stopGoal('recorder_failed').catch(() => {}); } });
            goalCompletion = entry.host.startGoal(entry.config.autonomy.goal, { ...entry.config.autonomy, onEvent: event => recorder.record(event), onFinish: () => recorder.close() });
        }
        return { ...entry, started, goalCompletion, autonomyRecordPath: recorder?.path ?? null };
    } catch (error) { await entry.host.stop('entry_start_failed').catch(() => {}); await recorder?.close(); throw error; }
}
export default createProductionEntry;
