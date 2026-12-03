// Scores one run of the three-agent travel task (config/mct-mvp/scenario.json).
// Arrival is judged over RCON from the agents' real positions, so a result does
// not rest on what an agent says; the rest comes from the run's events.jsonl.
//   node tools/mct-mvp/travel-score.mjs <runId> [--to x,y,z] [--json]
// Needs the survival server (RCON 25576) for the arrival check; without it the
// event metrics are still reported and arrival is marked unknown.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RconClient } from './rcon-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const toArg = args.includes('--to') ? args[args.indexOf('--to') + 1] : null;
const runId = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--to');
if (!runId) throw new Error('usage: travel-score.mjs <runId> [--to x,y,z] [--json]');
const scenario = JSON.parse(readFileSync(join(root, 'config/mct-mvp/scenario.json'), 'utf8'));
const AGENTS = scenario.agents;
const START = scenario.route.start;
const DEST = toArg ? Object.fromEntries(toArg.split(',').map(Number).map((v, i) => [['x', 'y', 'z'][i], v])) : scenario.route.destination;
const RADIUS = scenario.route.arrivalRadius;
// a short trial (--to) checks the route and the arrival vote only: no night is
// required, since it ends long before sunset
const REQUIRED_NIGHTS = toArg ? 0 : scenario.requiredNights;
const flat = (p, q) => Math.hypot(p.x - q.x, p.z - q.z);

// --- world: where each agent is now
async function arrival() {
    const rcon = new RconClient({ password: 'mct-observability', port: Number(process.env.MCT_RCON_PORT || 25576) });
    try { await rcon.connect(); } catch (error) { return { checked: false, error: String(error.message || error) }; }
    try {
        const at = {};
        for (const a of AGENTS) {
            const body = (await rcon.command(`data get entity ${a} Pos`)).body;
            const m = body.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
            at[a] = m ? { x: +m[1], y: +m[2], z: +m[3] } : null;
        }
        const dist = Object.fromEntries(AGENTS.map(a => [a, at[a] ? +flat(at[a], DEST).toFixed(1) : null]));
        const arrived = AGENTS.filter(a => dist[a] !== null && dist[a] <= RADIUS);
        return { checked: true, positions: at, distance_to_destination: dist, arrived, all_arrived: arrived.length === AGENTS.length };
    } finally { rcon.close(); }
}

// --- events
const path = join(root, 'run/evidence', runId, 'events.jsonl');
if (!existsSync(path)) throw new Error(`no events at ${path}`);
const ev = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const T = e => Date.parse(e.observed_at);
const t0 = T(ev[0]), tEnd = T(ev[ev.length - 1]);
const sec = e => Math.round((T(e) - t0) / 1000);
const of = kind => ev.filter(e => e.kind === kind);

// progress: the farthest each agent got toward the destination, from position samples
const total = flat(START, DEST);
const progress = {};
for (const a of AGENTS) {
    let best = null;
    for (const e of ev) {
        if (e.agent_id !== a || e.kind !== 'agent.position_sample') continue;
        const d = flat(e.payload.position, DEST);
        if (best === null || d < best) best = d;
    }
    progress[a] = best === null ? null : +Math.max(0, Math.min(100, 100 * (1 - best / total))).toFixed(0);
}
// nights: one MCT agent's sunset/sunrise boundaries (all three see the same clock)
const bounds = of('world.time_boundary').filter(e => e.agent_id === AGENTS[0]);
const sunsets = bounds.filter(e => e.payload.event === 'sunset').length;
const sunrises = bounds.filter(e => e.payload.event === 'sunrise').length;
// a sunrise less than 4 minutes after the sunset means the night was skipped by sleeping
let nightsSkipped = 0;
for (const s of bounds.filter(e => e.payload.event === 'sunset')) {
    const r = bounds.find(e => e.payload.event === 'sunrise' && T(e) > T(s));
    if (r && T(r) - T(s) < 4 * 60000) nightsSkipped++;
}
const sleepCommands = of('decision.completed').filter(e => e.payload.command === '!goToBed' || e.payload.command === '!sleep');
const deaths = of('world.death').map(e => `${e.agent_id}@${sec(e)}s`);
const killed = of('agent.killed').map(e => `${e.agent_id}@${sec(e)}s ${e.payload.reason}`);
const prefixes = {};
for (const e of ev) {
    const m = String(e.payload?.decision_id || '').match(/^(.+)-([a-z0-9]+)-decision-\d+$/);
    if (m && m[1] === e.agent_id) (prefixes[e.agent_id] ??= new Set()).add(m[2]);
}
const restarts = Object.fromEntries(Object.entries(prefixes).map(([a, s]) => [a, s.size - 1]).filter(([, n]) => n > 0));
const sent = of('message.sent');
const waits = of('agent.wait').filter(e => e.payload.phase === 'end');
const votes = of('vote.resolved').map(e => `${e.payload.id} ${e.payload.status} @${sec(e)}s`);
// spread: largest distance between two agents, sampled each minute
let maxSpread = 0;
for (let t = t0; t <= tEnd; t += 60000) {
    const last = AGENTS.map(a => [...ev].reverse().find(e => e.agent_id === a && e.kind === 'agent.position_sample' && T(e) <= t)?.payload.position).filter(Boolean);
    for (const p of last) for (const q of last) maxSpread = Math.max(maxSpread, flat(p, q));
}
// arrival from the record: the first moment all three position samples were
// within the radius. After the goal ends the agents move on, so their position
// at scoring time can be elsewhere.
let arrivedAt = null;
{
    const last = {};
    for (const e of ev) {
        if (e.kind !== 'agent.position_sample' || !AGENTS.includes(e.agent_id)) continue;
        last[e.agent_id] = e.payload.position;
        if (AGENTS.every(a => last[a] && flat(last[a], DEST) <= RADIUS)) { arrivedAt = sec(e); break; }
    }
}
const usageEvents = of('model.usage');
const peak = e => { const d = new Date(e.observed_at), h = d.getUTCHours(), wd = d.getUTCDay(); return wd >= 1 && wd <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10)); };
const usage = { calls: usageEvents.length, prompt_tokens: 0, cache_hit_tokens: 0, usd: 0 };
for (const e of usageEvents) {
    const u = e.payload, k = peak(e) ? 2 : 1;
    usage.prompt_tokens += u.prompt_tokens || 0; usage.cache_hit_tokens += u.cache_hit_tokens || 0;
    usage.usd += k * ((u.cache_hit_tokens || 0) * 0.003 + (u.cache_miss_tokens || 0) * 0.15 + (u.completion_tokens || 0) * 0.6) / 1e6;
}
usage.hit_rate = usage.prompt_tokens ? +(usage.cache_hit_tokens / usage.prompt_tokens).toFixed(3) : null;
usage.usd = +usage.usd.toFixed(4);

const world = await arrival();
const arrived = arrivedAt !== null || (world.checked && world.all_arrived);
const result = {
    run: runId, destination: DEST, radius: RADIUS,
    minutes: +((tEnd - t0) / 60000).toFixed(1),
    task_done: arrivedAt !== null || world.checked ? arrived && sunsets >= REQUIRED_NIGHTS : 'unknown',
    arrived_at_s: arrivedAt,
    world, progress_percent: progress,
    nights: { sunsets, sunrises, skipped_by_sleep: nightsSkipped, required: REQUIRED_NIGHTS, sleep_commands: sleepCommands.length },
    deaths, killed, restarts,
    messages: sent.length, waits: waits.length, votes,
    max_spread_blocks: +maxSpread.toFixed(0),
    model_usage: usage,
};
if (asJson) { console.log(JSON.stringify(result, null, 2)); process.exit(0); }
const rows = [
    ['task done (all arrived and nights >= required)', result.task_done],
    ['all three within the radius first at (s)', arrivedAt ?? '-'],
    ['destination / radius', `(${DEST.x}, ${DEST.y}, ${DEST.z}) / ${RADIUS}`],
    ['distance to destination now (RCON)', world.checked ? AGENTS.map(a => `${a} ${world.distance_to_destination[a] ?? '?'}`).join('  ') : world.error],
    ['farthest progress toward it (%)', AGENTS.map(a => `${a} ${progress[a] ?? '?'}`).join('  ')],
    ['minutes', result.minutes],
    ['nights: sunsets / sunrises / skipped by sleep', `${sunsets} / ${sunrises} / ${nightsSkipped} (required ${REQUIRED_NIGHTS}; sleep commands ${sleepCommands.length})`],
    ['deaths (respawn allowed)', deaths.join(' ') || '-'],
    ['process restarts', Object.entries(restarts).map(([a, n]) => `${a} ${n}`).join('  ') || '0'],
    ['largest spread between agents (blocks)', result.max_spread_blocks],
    ['messages / waits / votes', `${sent.length} / ${waits.length} / ${votes.join(', ') || '-'}`],
    ['model calls / cache hit rate / cost (USD)', `${usage.calls} / ${usage.hit_rate === null ? '-' : (100 * usage.hit_rate).toFixed(1) + '%'} / ${usage.usd}`],
];
for (const [k, v] of rows) console.log(k.padEnd(48), v);
