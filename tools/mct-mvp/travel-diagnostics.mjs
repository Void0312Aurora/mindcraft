// Offline audit only. Usage: node tools/mct-mvp/travel-diagnostics.mjs <run-dir> [central-log]
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';

const dir = resolve(process.argv[2] || 'run/evidence/travel-20261101-08-1793465713473-dfb55a8f');
const events = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
const start = Date.parse(events[0].observed_at);
const end = Date.parse(events.at(-1).observed_at);
const log = process.argv[3] ? readFileSync(resolve(process.argv[3]), 'utf8') : '';
const counts = values => Object.fromEntries([...values.reduce((map, value) => map.set(String(value), (map.get(String(value)) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1]));
const clock = time => new Date(time + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
const names = ['MCT_A', 'MCT_B', 'MCT_C'];
const result = {
    run: events[0].run_id, timezone: 'Asia/Shanghai', start: clock(start), end: clock(end),
    rows: events.length, duration_seconds: (end - start) / 1000,
    nav_statuses: counts(events.filter(e => e.kind === 'navigation.path_update').map(e => e.payload.status)),
    goal_reached_events: events.filter(e => e.kind === 'navigation.goal_reached').length,
    path_reset_reasons: counts(events.filter(e => e.kind === 'navigation.path_reset').map(e => e.payload.reason)),
    stop_slow_steps: counts(events.filter(e => e.kind === 'action.stop_slow').map(e => `${e.agent_id}: ${e.payload.step}`)),
    deaths: events.filter(e => e.kind === 'world.death').map(e => ({ agent: e.agent_id, at: clock(Date.parse(e.observed_at)), sequence: e.sequence })),
    kills: events.filter(e => e.kind === 'agent.killed').map(e => ({ agent: e.agent_id, at: clock(Date.parse(e.observed_at)), reason: e.payload.reason, sequence: e.sequence })),
    surface_false_successes: [], agents: {},
    central_log_markers: log ? Object.fromEntries(['Compacting history', 'Storing memories', 'Context length exceeded', 'MaxListenersExceededWarning'].map(s => [s, log.split(s).length - 1])) : null,
    runtime_memory_samples: events.filter(e => e.kind === 'runtime.memory').length,
};
const actions = new Map(events.filter(e => e.kind === 'action.started').map(e => [e.action_id, e]));
for (const e of events) {
    const action = actions.get(e.action_id);
    if (e.kind === 'action.completed' && action?.payload.label === 'action:goToSurface' && /Pathfinding stopped:/.test(e.payload.message || ''))
        result.surface_false_successes.push({ sequence: e.sequence, agent: e.agent_id, at: clock(Date.parse(e.observed_at)), duration_seconds: (Date.parse(e.observed_at) - Date.parse(action.observed_at)) / 1000, message: e.payload.message });
}
for (const name of names) {
    const mine = events.filter(e => e.agent_id === name);
    const starts = mine.filter(e => e.kind === 'action.started');
    const usages = mine.filter(e => e.kind === 'model.usage');
    const decisions = mine.filter(e => e.kind === 'decision.requested');
    const processTimes = [...new Set(decisions.map(e => e.payload.decision_id?.match(/-([0-9a-z]+)-decision-/)?.[1]).filter(Boolean))].map(s => parseInt(s, 36));
    const promptFiles = readdirSync(join('bots', name, 'logs')).flatMap(file => {
        const stamp = file.match(/(2026-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d\d\d)Z/);
        if (!stamp) return [];
        const at = Date.parse(`${stamp[1]}:${stamp[2]}:${stamp[3]}.${stamp[4]}Z`);
        return at >= start && at <= end ? [{ file, bytes: statSync(join('bots', name, 'logs', file)).size }] : [];
    });
    const largest = promptFiles.sort((a,b) => b.bytes - a.bytes)[0];
    let largestConversationChars = null;
    if (largest) {
        const contents = readFileSync(join('bots', name, 'logs', largest.file), 'utf8');
        const from = contents.indexOf('\n\nConversation:\n') + '\n\nConversation:\n'.length;
        const to = contents.lastIndexOf('\n\nResponse:\n');
        try { largestConversationChars = JSON.parse(contents.slice(from, to)).reduce((sum, turn) => sum + turn.content.length, 0); } catch {}
    }
    result.agents[name] = {
        action_starts: starts.length,
        action_labels: counts(starts.map(e => e.payload.label)),
        action_failures: mine.filter(e => e.kind === 'action.failed').length,
        action_interruptions: mine.filter(e => e.kind === 'action.interrupted').length,
        last_action: starts.at(-1) ? { label: starts.at(-1).payload.label, at: clock(Date.parse(starts.at(-1).observed_at)), sequence: starts.at(-1).sequence } : null,
        last_model_usage: usages.at(-1) ? { ...usages.at(-1).payload, at: clock(Date.parse(usages.at(-1).observed_at)) } : null,
        decisions: decisions.length,
        model_calls: usages.length,
        prompt_tokens: usages.reduce((sum, e) => sum + e.payload.prompt_tokens, 0),
        max_prompt_tokens: Math.max(0, ...usages.map(e => e.payload.prompt_tokens)),
        telemetry_process_creation_times: processTimes.map(clock),
        prompt_log_count: promptFiles.length,
        prompt_log_bytes: promptFiles.reduce((sum, file) => sum + file.bytes, 0),
        largest_prompt_log: largest || null,
        largest_logged_conversation_chars: largestConversationChars,
    };
}
writeFileSync(join(dir, 'diagnostics-summary.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
