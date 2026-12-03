// Scores one run of the three-agent cooperation task (docs/mct-mvp/ASYNC-CONVERSATION.md).
// Checks the world over RCON and computes the conversation metrics from the
// run's events.jsonl, so a run's result does not rest on what an agent says.
//   node tools/mct-mvp/convo-score.mjs <runId> [siteX siteY siteZ] [--json]
// Needs the survival server (RCON 25576) running for the world check; without
// it the event metrics are still reported and the world check is marked unknown.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RconClient } from './rcon-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2).filter(a => a !== '--json');
const asJson = process.argv.includes('--json');
const [runId, sx = '18', sy = '99', sz = '32'] = args;
if (!runId) throw new Error('usage: convo-score.mjs <runId> [siteX siteY siteZ] [--json]');
const site = { x: Number(sx), y: Number(sy), z: Number(sz) };

// --- world: crafting_table, furnace next to it, chest with at least 4 sticks
async function worldCheck() {
    const rcon = new RconClient({ password: 'mct-observability', port: Number(process.env.MCT_RCON_PORT || 25576) });
    try { await rcon.connect(); } catch (error) { return { checked: false, error: String(error.message || error) }; }
    const c = x => rcon.command(x).then(r => r.body);
    const found = { crafting_table: [], furnace: [], chest: [] };
    try {
        for (let dx = -6; dx <= 6; dx++) for (let dy = -3; dy <= 3; dy++) for (let dz = -6; dz <= 6; dz++) {
            const p = [site.x + dx, site.y + dy, site.z + dz];
            for (const name of Object.keys(found))
                if (/passed/.test(await c(`execute if block ${p.join(' ')} minecraft:${name}`))) found[name].push(p);
        }
        const sticks = [];
        for (const p of found.chest) {
            const items = await c(`data get block ${p.join(' ')} Items`);
            const n = [...items.matchAll(/id: "minecraft:stick"[^}]*?Count: (\d+)b|Count: (\d+)b[^}]*?id: "minecraft:stick"/g)]
                .reduce((s, m) => s + Number(m[1] || m[2]), 0);
            sticks.push(n);
        }
        const adjacent = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) === 1;
        const furnaceNextToTable = found.furnace.some(f => found.crafting_table.some(t => adjacent(f, t)));
        const maxSticks = Math.max(0, ...sticks);
        return {
            checked: true, ...found, sticks_per_chest: sticks, furnace_next_to_table: furnaceNextToTable,
            done: found.crafting_table.length > 0 && furnaceNextToTable && maxSticks >= 4
        };
    } finally { rcon.close(); }
}

async function publishCoordinationEvidence(world) {
    const token = process.env.MCT_COORDINATION_VERIFIER_TOKEN || '';
    if (!token || !world?.checked || !world.done) return { attempted: false, reason: 'world_not_done_or_token_missing' };
    const port = Number(process.env.MCT_MINDSERVER_PORT || 8082);
    const base = `http://127.0.0.1:${port}/mct/coordination`;
    try {
        const headers = { 'content-type': 'application/json', 'x-mct-coordination-token': token };
        const stateResponse = await fetch(`${base}/state`, { headers });
        if (!stateResponse.ok) return { attempted: true, published: false, reason: `state_http_${stateResponse.status}` };
        const state = await stateResponse.json();
        const candidates = (state.tasks || []).filter(task => task.metadata?.source === 'planbook'
            && task.metadata?.task_id === 'task-3' && !['verified', 'cancelled'].includes(task.state));
        const results = [];
        for (const task of candidates) {
            const response = await fetch(`${base}/evidence`, {
                method: 'POST', headers,
                body: JSON.stringify({ taskId: task.id, expectedRevision: task.revision, verify: true, evidence: [{
                    type: 'world_state', data: { task_id: task.id, verified: true, run_id: runId, source: 'convo-score', world },
                }] }),
            });
            results.push({ taskId: task.id, status: response.status, body: await response.json() });
        }
        return { attempted: true, published: results.length > 0, results };
    } catch (error) {
        return { attempted: true, published: false, reason: String(error?.message || error) };
    }
}

// --- events
const path = join(root, 'run/evidence', runId, 'events.jsonl');
if (!existsSync(path)) throw new Error(`no events at ${path}`);
const ev = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const T = e => Date.parse(e.observed_at);
const t0 = T(ev[0]), tEnd = T(ev[ev.length - 1]);
const byId = new Map();
for (const e of ev) if (!byId.has(e.id)) byId.set(e.id, e);
const of = kind => ev.filter(e => e.kind === kind);
const agents = [...new Set(ev.map(e => e.agent_id).filter(Boolean))].sort();
const sent = of('message.sent'), delivered = of('message.delivered');
const bareCommand = text => /^!\w+(\(.*\))?$/s.test(String(text || '').trim());

const ids = ev.map(e => e.id);
const duplicateIds = ids.length - new Set(ids).size;
const danglingParents = ev.flatMap(e => (e.parent_ids || []).filter(p => !byId.has(p))).length;

const groups = sent.filter(e => e.payload.channel === 'group');
let groupWanted = 0, groupGot = 0;
for (const g of groups) for (const r of g.payload.recipients || []) {
    groupWanted++;
    if (delivered.some(d => d.agent_id === r && d.payload.message_id === g.payload.message_id)) groupGot++;
}

// what happened to each delivered message: reached a model, dropped, or neither
const decisions = of('decision.requested');
const processedIds = new Map(), droppedIds = new Set();
for (const p of of('message.processed')) for (const id of p.payload.message_ids || []) processedIds.set(`${p.agent_id}|${id}`, p);
for (const d of of('message.dropped')) for (const id of d.payload.message_ids || []) droppedIds.add(`${d.agent_id}|${id}`);
const latency = {};
let unaccounted = 0, unaccountedLate = 0;
for (const d of delivered) {
    const key = `${d.agent_id}|${d.payload.message_id}`;
    const p = processedIds.get(key);
    if (p) (latency[d.agent_id] = latency[d.agent_id] || []).push((T(p) - T(d)) / 1000);
    else if (!droppedIds.has(key)) { unaccounted++; if (tEnd - T(d) < 60000) unaccountedLate++; }
}
const pct = (xs, q) => xs.length ? +[...xs].sort((a, b) => a - b)[Math.floor(q * (xs.length - 1))].toFixed(1) : null;

// longest gap between action starts, per agent
const gaps = {};
for (const a of agents) {
    const starts = [t0, ...ev.filter(e => e.agent_id === a && e.kind === 'action.started').map(T), tEnd];
    let max = 0, over60 = 0;
    for (let i = 1; i < starts.length; i++) { const g = starts[i] - starts[i - 1]; max = Math.max(max, g); if (g > 60000) over60++; }
    gaps[a] = { max_s: Math.round(max / 1000), over_60s: over60 };
}

const world = await worldCheck();
const coordinationEvidence = await publishCoordinationEvidence(world);
// process kills and restarts. agent.killed is recorded since 2026-10-31; for
// older runs a restart shows as a new id prefix in an agent's decision ids
// (async run 13: MCT_A two, MCT_B one, none reported then).
const killed = of('agent.killed').map(e => ({ agent: e.agent_id, at_s: Math.round((T(e) - t0) / 1000), reason: e.payload.reason }));
const prefixes = {};
for (const e of ev) {
    const m = String(e.payload?.decision_id || '').match(/^(.+)-([a-z0-9]+)-decision-\d+$/);
    if (m && m[1] === e.agent_id) (prefixes[e.agent_id] ??= new Set()).add(m[2]);
}
const restarts = Object.fromEntries(Object.entries(prefixes).map(([a, s]) => [a, s.size - 1]).filter(([, n]) => n > 0));
// model tokens and cost, from model.usage (recorded since run 14). deepseek-flash
// per 1M tokens, off-peak / peak (UTC 01-04 and 06-10, Mon-Fri):
// input cache hit 0.003 / 0.006, cache miss 0.15 / 0.3, output 0.6 / 1.2 USD.
const usageEvents = of('model.usage');
const peak = e => { const d = new Date(e.observed_at), h = d.getUTCHours(), wd = d.getUTCDay();
    return wd >= 1 && wd <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10)); };
const usage = { calls: usageEvents.length, prompt_tokens: 0, cache_hit_tokens: 0, cache_miss_tokens: 0, completion_tokens: 0, usd: 0, by_tag: {} };
for (const e of usageEvents) {
    const u = e.payload, k = peak(e) ? 2 : 1;
    usage.prompt_tokens += u.prompt_tokens || 0; usage.cache_hit_tokens += u.cache_hit_tokens || 0;
    usage.cache_miss_tokens += u.cache_miss_tokens || 0; usage.completion_tokens += u.completion_tokens || 0;
    usage.usd += k * ((u.cache_hit_tokens || 0) * 0.003 + (u.cache_miss_tokens || 0) * 0.15 + (u.completion_tokens || 0) * 0.6) / 1e6;
    usage.by_tag[u.tag] = (usage.by_tag[u.tag] || 0) + 1;
}
usage.hit_rate = usage.prompt_tokens ? +(usage.cache_hit_tokens / usage.prompt_tokens).toFixed(3) : null;
usage.usd = +usage.usd.toFixed(4);
const result = {
    run: runId,
    minutes: +((tEnd - t0) / 60000).toFixed(1),
    task_done: world.checked ? world.done : 'unknown',
    world,
    coordination_evidence: coordinationEvidence,
    messages: {
        sent: sent.length, bare_command_echoes: sent.filter(e => bareCommand(e.payload.text)).length,
        group_sent: groups.length, group_delivery: `${groupGot}/${groupWanted}`,
        with_reply_to: sent.filter(e => e.payload.reply_to).length,
        refusals: sent.filter(e => /talking to someone else/i.test(e.payload.text || '')).length,
        processed: of('message.processed').length, dropped: of('message.dropped').length,
        mixed_sender_turns: of('message.processed').filter(e => (e.payload.senders || []).length > 1).length,
        unaccounted: unaccounted, unaccounted_in_last_60s: unaccountedLate,
    },
    reply_latency_s: Object.fromEntries(Object.entries(latency).map(([a, xs]) => [a, { p50: pct(xs, 0.5), p90: pct(xs, 0.9), max: pct(xs, 1) }])),
    decisions: decisions.length,
    decisions_from_messages: decisions.filter(d => (d.parent_ids || []).some(p => p.includes(':delivered'))).length,
    actions: of('action.started').length, interrupted: of('action.interrupted').length,
    deaths: of('world.death').map(e => `${e.agent_id}@${Math.round((T(e) - t0) / 1000)}s`),
    action_gaps: gaps,
    telemetry: { events: ev.length, duplicate_ids: duplicateIds, dangling_parents: danglingParents },
    killed, restarts,
    model_usage: usage,
};

if (asJson) { console.log(JSON.stringify(result, null, 2)); process.exit(0); }
const w = result.world;
const rows = [
    ['task done (RCON)', result.task_done],
    ['  crafting_table', w.checked ? w.crafting_table.map(p => p.join(',')).join('  ') || '-' : w.error],
    ['  furnace (next to a table)', w.checked ? `${w.furnace.map(p => p.join(',')).join('  ') || '-'} (${w.furnace_next_to_table})` : ''],
    ['  chest (sticks)', w.checked ? w.chest.map((p, i) => `${p.join(',')} (${w.sticks_per_chest[i]})`).join('  ') || '-' : ''],
    ['minutes', result.minutes],
    ['messages sent / bare command echoes', `${result.messages.sent} / ${result.messages.bare_command_echoes}`],
    ['group messages / delivery', `${result.messages.group_sent} / ${result.messages.group_delivery}`],
    ['sent with reply_to', `${result.messages.with_reply_to}/${result.messages.sent}`],
    ['refusals "talking to someone else"', result.messages.refusals],
    ['turns processed / dropped / mixed-sender', `${result.messages.processed} / ${result.messages.dropped} / ${result.messages.mixed_sender_turns}`],
    ['delivered but unaccounted (last 60 s)', `${result.messages.unaccounted} (${result.messages.unaccounted_in_last_60s})`],
    ['reply latency p50/p90/max (s)', Object.entries(result.reply_latency_s).map(([a, l]) => `${a} ${l.p50}/${l.p90}/${l.max}`).join('  ')],
    ['decisions / from messages', `${result.decisions} / ${result.decisions_from_messages}`],
    ['actions / interrupted', `${result.actions} / ${result.interrupted}`],
    ['deaths', result.deaths.join(' ') || '-'],
    ['process restarts (kill reasons)', `${Object.entries(restarts).map(([a, n]) => `${a} ${n}`).join('  ') || '0'}${killed.length ? '  | ' + killed.map(k => `${k.agent}@${k.at_s}s ${k.reason}`).join('; ') : ''}`],
    ['longest action gap (s), gaps >60 s', Object.entries(gaps).map(([a, g]) => `${a} ${g.max_s} (${g.over_60s})`).join('  ')],
    ['telemetry events / duplicate ids / dangling parents', `${ev.length} / ${duplicateIds} / ${danglingParents}`],
    ['model calls (by kind) / cache hit rate', usage.calls ? `${usage.calls} (${Object.entries(usage.by_tag).map(([k, n]) => `${k} ${n}`).join(', ')}) / ${(100 * usage.hit_rate).toFixed(1)}%` : 'not recorded'],
    ['tokens prompt (hit / miss) / output', usage.calls ? `${usage.prompt_tokens} (${usage.cache_hit_tokens} / ${usage.cache_miss_tokens}) / ${usage.completion_tokens}` : '-'],
    ['model cost (USD, deepseek-flash list price)', usage.calls ? usage.usd : '-'],
];
for (const [k, v] of rows) console.log(k.padEnd(52), v);
