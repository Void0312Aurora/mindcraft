// Runs the three-agent cooperation task once, end to end, and always cleans up.
//   node tools/mct-mvp/convo-run.mjs <runId> [--minutes 14]
// Starts MindServer + MCT_A/B/C on the survival profile, waits for all three to
// spawn, resets the site and the agents (convo-task-start.mjs), waits until the
// task is done (RCON) or the time is up, scores the run (convo-score.mjs), then
// stops the whole process tree. Async run 04 showed why the last step matters:
// stopping only the launcher left its agent processes running for two hours.
import { spawn, execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const args = process.argv.slice(2);
const opt = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const runId = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const minutes = Number(opt('--minutes')) || 14;
// --task travel runs the travel task (travel-task-start / travel-score);
// --to x,y,z gives it a short trial destination
const travel = opt('--task') === 'travel';
const startScript = travel ? 'tools/mct-mvp/travel-task-start.mjs' : 'tools/mct-mvp/convo-task-start.mjs';
const scoreScript = travel ? 'tools/mct-mvp/travel-score.mjs' : 'tools/mct-mvp/convo-score.mjs';
const startArgs = travel && opt('--to') ? ['--to', opt('--to')] : [];
const scoreArgs = travel && opt('--to') ? ['--to', opt('--to')] : [];
if (!runId) throw new Error('usage: convo-run.mjs <runId> [--minutes 14] [--task travel [--to x,y,z]]');
process.env.MCT_COORDINATION_VERIFIER_TOKEN ||= 'mct-local-verifier';
const logDir = process.env.MCT_RUN_LOG_DIR || join(process.env.TEMP || '/tmp', 'claude', 'mct-llm-test');
const logPath = join(logDir, `${runId}.log`);
const launcher = process.env.MCT_AGENT_LAUNCHER || join(logDir, 'start-agents-n.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const node = (script, extra = [], timeout = 300000) => execFileSync(process.execPath, [join(root, script), ...extra], { cwd: root, encoding: 'utf8', timeout,
    env: { ...process.env, MCT_TASK_MANIFEST: join(root, 'run/evidence', runId, 'task.json') } });

if (travel) {
    const world = JSON.parse(node('tools/mct-mvp/prepare-travel-world.mjs', [runId], 480000));
    console.log(`fresh travel world ready: ${world.worldName} (seed ${world.seed}); prior world ${world.previousWorld} preserved`);
}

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
        writeFileSync(path, JSON.stringify({ ...run, status: 'stopped', endedAt: childExit?.at || new Date().toISOString(), termination: stopReason, launcherExit: childExit }, null, 2));
    } catch { /* no record */ }
}

const log = createWriteStream(logPath);
const child = spawn(process.execPath, [launcher, 'MCT_A', 'MCT_B', 'MCT_C'], {
    cwd: root, env: { ...process.env, MCT_RUN_ID: runId }, stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
});
child.stdout.pipe(log); child.stderr.pipe(log);
let childExit = null;
let stopReason = 'supervisor_cleanup';
child.on('exit', (code, signal) => { childExit = { code, signal, at: new Date().toISOString() }; });
child.on('error', error => { childExit = { error: error.message, at: new Date().toISOString() }; });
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
        if (childExit) throw new Error(`launcher exited during startup: ${JSON.stringify(childExit)}`);
        if (Date.now() > deadline) throw new Error('agents did not spawn in 4 minutes');
        if (/exited too quickly/.test(read())) throw new Error('an agent exited too quickly');
        await sleep(2000);
    }
    // the telemetry folder (a reused label gets a suffix)
    const dir = read().match(/MCT telemetry enabled: .*[\\/](\S+)/)?.[1] || runId;
    telemetryDir = dir;
    console.log(`agents spawned; events in run/evidence/${dir}; log ${logPath}`);
    console.log(node(startScript, startArgs).split('\n').filter(l => /goal sent|task started|travel started/.test(l)).join('\n'));

    const end = Date.now() + minutes * 60000;
    let done = false;
    while (!done && Date.now() < end) {
        for (let i = 0; i < 6 && !childExit && Date.now() < end; i++) await sleep(5000);
        if (childExit) { stopReason = 'launcher_exit'; break; }
        try {
            const score = JSON.parse(node(scoreScript, [dir, ...scoreArgs, '--json']));
            writeFileSync(join(root, 'run/evidence', dir, 'latest-score.json'), JSON.stringify(score, null, 2));
            done = score.task_done === true;
        } catch { /* server busy; retry */ }
    }
    stopReason = childExit ? 'launcher_exit' : done ? 'task_done' : 'time_limit';
    console.log(childExit ? `launcher exited: ${JSON.stringify(childExit)}` : done ? 'task done' : `time up after ${minutes} minutes`);
    // The world being right is not the end of the run: the agents still vote
    // and each ends its own goal. Wait for every agent's goal to end, or up to
    // a few minutes, so the vote's outcome is in the record.
    if (done) {
        const ended = () => (read().match(/Goal done and verified/g) || []).length;
        const until = Date.now() + 4 * 60000;
        while (ended() < 3 && Date.now() < until && !childExit) await sleep(5000);
        console.log(`goals ended by !endGoal: ${ended()} of 3`);
    }
    if (!childExit) await sleep(15000); // let closing messages land
    try {
        const score = JSON.parse(node(scoreScript, [dir, ...scoreArgs, '--json']));
        writeFileSync(join(root, 'run/evidence', dir, 'final-score-before-stop.json'), JSON.stringify(score, null, 2));
    } catch (error) { console.error(`final live score failed: ${error.message}`); }
    cleanup();
    await sleep(3000);
    console.log(node(scoreScript, [dir, ...scoreArgs]));
    console.log(`deepseek calls: ${(read().match(/^Awaiting deepseek api response/gm) || []).length}`);
} finally {
    cleanup();
    await new Promise(resolve => log.end(resolve));
    try { copyFileSync(logPath, join(root, 'run/evidence', telemetryDir, 'agents.log')); } catch { /* startup may have failed */ }
    if (travel) {
        try { copyFileSync(join(root, 'run/ordinary-survival-1.20.1/logs/latest.log'), join(root, 'run/evidence', telemetryDir, 'minecraft-server.log')); } catch { /* server may not exist */ }
    }
}
