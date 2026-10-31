// Runs the three-agent cooperation task once, end to end, and always cleans up.
//   node tools/mct-mvp/convo-run.mjs <runId> [--minutes 14]
// Starts MindServer + MCT_A/B/C on the survival profile, waits for all three to
// spawn, resets the site and the agents (convo-task-start.mjs), waits until the
// task is done (RCON) or the time is up, scores the run (convo-score.mjs), then
// stops the whole process tree. Async run 04 showed why the last step matters:
// stopping only the launcher left its agent processes running for two hours.
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const runId = args.find(a => !a.startsWith('--'));
const minutes = Number(args[args.indexOf('--minutes') + 1]) || 14;
if (!runId) throw new Error('usage: convo-run.mjs <runId> [--minutes 14]');
const logDir = process.env.MCT_RUN_LOG_DIR || join(process.env.TEMP || '/tmp', 'claude', 'mct-llm-test');
const logPath = join(logDir, `${runId}.log`);
const launcher = process.env.MCT_AGENT_LAUNCHER || join(logDir, 'start-agents-n.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const node = (script, extra = []) => execFileSync(process.execPath, [join(root, script), ...extra], { cwd: root, encoding: 'utf8', timeout: 180000 });

// stop the launcher and everything it started (MindServer + agent processes)
function stopTree(pid) {
    if (!pid) return;
    try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
        else process.kill(-pid, 'SIGKILL');
    } catch { /* already gone */ }
}

// A forced stop leaves the MindServer no chance to close its run record, which
// then says "running" forever (async run 13). Close it here.
function closeRunRecord(dir) {
    const path = join(root, 'run/evidence', dir, 'run.json');
    try {
        const run = JSON.parse(readFileSync(path, 'utf8'));
        if (run.status !== 'running') return;
        writeFileSync(path, JSON.stringify({ ...run, status: 'stopped', endedAt: new Date().toISOString() }, null, 2));
    } catch { /* no record */ }
}

const log = createWriteStream(logPath);
const child = spawn(process.execPath, [launcher, 'MCT_A', 'MCT_B', 'MCT_C'], {
    cwd: root, env: { ...process.env, MCT_RUN_ID: runId }, stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
});
child.stdout.pipe(log); child.stderr.pipe(log);
let cleaned = false;
let telemetryDir = runId; // replaced by the folder the MindServer actually uses
const cleanup = () => { if (cleaned) return; cleaned = true; stopTree(child.pid); closeRunRecord(telemetryDir); };
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });

try {
    // all three agents in game
    const read = () => (existsSync(logPath) ? readFileSync(logPath, 'utf8') : '');
    const deadline = Date.now() + 240000;
    while ((read().match(/ spawned\./g) || []).length < 3) {
        if (Date.now() > deadline) throw new Error('agents did not spawn in 4 minutes');
        if (/exited too quickly/.test(read())) throw new Error('an agent exited too quickly');
        await sleep(2000);
    }
    // the telemetry folder (a reused label gets a suffix)
    const dir = read().match(/MCT telemetry enabled: .*[\\/](\S+)/)?.[1] || runId;
    telemetryDir = dir;
    console.log(`agents spawned; events in run/evidence/${dir}; log ${logPath}`);
    console.log(node('tools/mct-mvp/convo-task-start.mjs').split('\n').filter(l => /goal sent|task started/.test(l)).join('\n'));

    const end = Date.now() + minutes * 60000;
    let done = false;
    while (!done && Date.now() < end) {
        await sleep(30000);
        try { done = JSON.parse(node('tools/mct-mvp/convo-score.mjs', [dir, '--json'])).task_done === true; } catch { /* server busy; retry */ }
    }
    console.log(done ? 'task done' : `time up after ${minutes} minutes`);
    // The world being right is not the end of the run: the agents still vote
    // and each ends its own goal. Wait for every agent's goal to end, or up to
    // a few minutes, so the vote's outcome is in the record.
    if (done) {
        const ended = () => (read().match(/Goal done and verified/g) || []).length;
        const until = Date.now() + 4 * 60000;
        while (ended() < 3 && Date.now() < until) await sleep(5000);
        console.log(`goals ended by !endGoal: ${ended()} of 3`);
    }
    await sleep(15000); // let closing messages land
    cleanup();
    await sleep(3000);
    console.log(node('tools/mct-mvp/convo-score.mjs', [dir]));
    console.log(`deepseek calls: ${(read().match(/^Awaiting deepseek api response/gm) || []).length}`);
} finally {
    cleanup();
}
