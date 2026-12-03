// Three processes, the actual MindServer, command parser, votes, plan board and
// both prompt layouts. No Minecraft, no model calls, no physical actions.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { io } from 'socket.io-client';

process.env.MCT_TELEMETRY = '0';
const { createMindServer, registerAgent, getVoteBook, getPlanBook, getIO } = await import('../../src/mindcraft/mindserver.js');
const server = createMindServer(false, 0);
await new Promise(resolve => server.once('listening', resolve));
const port = server.address().port;
const names = ['Plan_A', 'Plan_B', 'Plan_C'];
for (const name of names) registerAgent({ profile: { name } }, 0).full_state = { position: 'HIDDEN_WORLD_SENTINEL' };
const kids = new Map();
const waiters = new Map();
let ref = 0;
let checks = 0;
let outsider;
const start = async name => {
    const kid = fork(fileURLToPath(new URL('./plans-agent.mjs', import.meta.url)), [name, String(port)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    kids.set(name, kid);
    kid.on('message', m => {
        if (m.ref === undefined) return;
        const w = waiters.get(m.ref);
        if (!w) return;
        clearTimeout(w.timer); waiters.delete(m.ref);
        if (m.error) w.reject(new Error(m.error)); else w.resolve(m.out);
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${name} not ready`)), 15000);
        kid.on('message', m => { if (m.type === 'ready') { clearTimeout(timer); resolve(); } });
        kid.once('exit', code => { clearTimeout(timer); reject(new Error(`${name} exited: ${code}`)); });
    });
};
const ask = (name, msg) => new Promise((resolve, reject) => {
    const id = ++ref;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`${name}: ${msg.type} timed out`)); }, 10000);
    waiters.set(id, { resolve, reject, timer });
    kids.get(name).send({ ...msg, ref: id });
});
const run = (name, command, ...args) => ask(name, { type: 'run', command, args });
const rpc = (name, event, payload) => ask(name, { type: 'raw', event, payload });
const check = async (label, fn) => { await fn(); checks++; console.log('PASS', label); };
const plans = getPlanBook();
const votes = getVoteBook();
let id;
const current = () => plans.get(id);
const act = (name, op, task = '', note = 'my report') => run(name, '!plan', id, current().revision, op, task, note);
try {
    for (const name of names) await start(name);
    await check('initial empty board is explicit in queries and both prompt layouts before any plan command', async () => {
        assert.equal(plans.find().length, 0);
        for (const n of names) {
            assert.match(await run(n, '!plans'), /PLANNING STATE \[unassessed\].*plan: null/);
            for (const cached of [false, true]) {
                const p = await ask(n, { type: 'prompt', cached });
                assert.match(p.messages.at(-1).content, /Planning decision REQUIRED NOW/);
                assert.match(p.messages.at(-1).content, /!createPlan/);
                assert.doesNotMatch(JSON.stringify(p), /HIDDEN_WORLD_SENTINEL/);
            }
        }
    });
    await check('an unassessed model turn still has the state in context while body work and communication remain agent choices', async () => {
        const out = await ask(names[0], { type: 'parse', message: '!goToCoordinates(10, 64, 10, 1)' });
        assert.equal(out, 'stub body scheduled');
        assert.match(await ask(names[0], { type: 'parse', message: '!plans' }), /unassessed/);
        assert.match(await ask(names[0], { type: 'parse', message: '!groupMessage("I am assessing our planning decision.")' }), /Sent to/);
        const s = await ask(names[0], { type: 'state' });
        assert.equal(s.bodyStarts, 1);
        assert.equal(s.stopped, 0);
    });
    await check('explicit null goes through real parsing, all-member voting, expiry sync, keep and revision', async () => {
        const out = await ask(names[0], { type: 'parse', message: '!createPlan("Assess the new task before shared work", "", "", 60)' });
        const nullId = out.match(/plan-\d+/)[0];
        const nullAct = (op, note = 'I reassessed the task') => run(names[0], '!plan', nullId, plans.get(nullId).revision, op, '', note);
        assert.equal(plans.get(nullId).kind, 'no_plan');
        assert.equal(plans.get(nullId).status, 'draft');
        // A recorded draft is enough for autonomous body choices; this guard
        // never waits for approval or selects the agent's physical action.
        assert.equal(await ask(names[0], { type: 'parse', message: '!goToCoordinates(10, 64, 10, 1)' }), 'stub body scheduled');
        await nullAct('submit');
        let v = votes.get(plans.get(nullId).vote_id);
        assert.deepEqual(v.ballots, {});
        for (const n of names) await run(n, '!vote', v.id, 'yes', 'I accept this temporary null and review time');
        assert.equal(plans.get(nullId).status, 'approved');
        const due = plans.get(nullId).meeting_due_at;
        const previousNow = plans.now;
        try {
            plans.now = () => due;
            plans.tick();
            // The server pushes the deadline transition; the prompt consumes
            // the current local mirror without adding an RPC to every turn.
            for (const cached of [false, true]) {
                const p = await ask(names[1], { type: 'prompt', cached });
                assert.match(p.messages.at(-1).content, /\[review\]/);
                assert.match(p.messages.at(-1).content, /plan: null/);
            }
            assert.match(await run(names[2], '!plans'), /Review choice required/);
            await nullAct('keep');
            v = votes.get(plans.get(nullId).vote_id);
            for (const n of names) await run(n, '!vote', v.id, 'yes', 'I renew the null explicitly');
            assert.equal(plans.get(nullId).meeting_due_at, due + 60000);
            await nullAct('expire');
            await nullAct('revision');
            v = votes.get(plans.get(nullId).vote_id);
            for (const n of names) await run(n, '!vote', v.id, 'yes', 'I agree to a work draft');
            await run(names[0], '!revisePlan', nullId, plans.get(nullId).revision, 'Travel', 'Travel together', 'destination', 600, 'We now know the shared task');
            assert.equal(plans.get(nullId).kind, 'work');
            assert.deepEqual(plans.get(nullId).tasks[0].claims, []);
        } finally { plans.now = previousNow; }
        await nullAct('cancel', 'Test proposal finished');
        for (const n of names) {
            assert.match(await run(n, '!plans'), /PLANNING STATE \[unassessed\]/);
            assert.match((await ask(n, { type: 'prompt', cached: true })).messages.at(-1).content, /Planning decision REQUIRED NOW/);
        }
        assert.equal(await ask(names[0], { type: 'parse', message: '!goToCoordinates(10, 64, 10, 1)' }), 'stub body scheduled');
        assert.equal((await ask(names[0], { type: 'state' })).bodyStarts, 3);
        assert.equal((await ask(names[0], { type: 'state' })).stopped, 0);
    });
    await check('real parsed command creates unassigned plan shared with every participant', async () => {
        const out = await ask(names[0], { type: 'parse', message: '!createPlan("Prepare travel", "Scout route|Collect food", "area(1,3,6)", 600)' });
        id = out.match(/plan-\d+/)[0];
        assert.deepEqual(current().tasks.map(t => t.claims), [[], []]);
        assert.equal(current().members.length, 3);
        assert.equal(current().vote_id, null);
        assert.deepEqual(current().meeting_target, { mode: 'area', x: 1, y: null, z: 3, radius: 6 });
        for (const n of names) {
            const board = await run(n, '!plans');
            assert.match(board, /Scout route.*NOBODY/);
            assert.match(board, /Horizontal area x=1, z=3, radius=6; height unconstrained/);
        }
    });
    await check('uncovered work blocks voting through the actual command', async () => {
        assert.match(await act(names[0], 'submit'), /Cannot submit: uncovered required tasks task-1, task-2/);
        assert.equal(votes.find({ kind: 'plan_approval' }).filter(v => v.subject.startsWith(`${id}@`)).length, 0);
    });
    await check('concurrent claims reject a stale turn and preserve the accepted commitment', async () => {
        const revision = current().revision;
        const out = await Promise.all(names.slice(0, 2).map(n => run(n, '!plan', id, revision, 'claim', 'task-1', 'I can scout')));
        assert.equal(out.filter(s => s.includes('Stale revision')).length, 1);
        assert.equal(current().tasks[0].claims.length, 1);
        for (const n of names.slice(0, 2)) await act(n, 'claim', 'task-1');
        await act(names[2], 'claim', 'task-2');
        assert.equal(current().tasks[0].claims.length, 2);
    });
    await check('all participants explicitly agree through the existing !vote', async () => {
        await act(names[0], 'submit');
        const v = votes.get(current().vote_id);
        assert.deepEqual(v.ballots, {});
        for (const n of names) assert.match(await run(n, '!vote', v.id, 'yes', 'I accept my commitment and meeting'), /Voted yes/);
        assert.equal(current().status, 'approved');
        assert.equal(current().meeting_due_at - current().approved_at, 600000);
    });
    await check('both prompt layouts receive the current board, without collecting hidden world state or stopping actions', async () => {
        for (const cached of [false, true]) {
            const p = await ask(names[1], { type: 'prompt', cached });
            assert.match(p.messages.at(-1).content, /SHARED PLANS/);
            assert.match(p.messages.at(-1).content, /\[approved\]/);
            assert.match(p.messages.at(-1).content, /Horizontal area x=1, z=3, radius=6; height unconstrained/);
            assert.doesNotMatch(JSON.stringify(p), /HIDDEN_WORLD_SENTINEL/);
        }
        for (const name of names) {
            const s = await ask(name, { type: 'state' });
            assert.equal(s.stopped, 0);
            assert.equal(s.worldRequests, 0);
            assert.equal(s.action, 'goToCoordinates');
        }
    });
    await check('expiry review uses the existing vote transport and keep preserves the approved version', async () => {
        const oldRevision = current().revision;
        await act(names[1], 'expire', '', 'The route changed; review the commitment before continuing');
        assert.equal(current().status, 'review');
        assert.match(await run(names[2], '!plans'), /Review choice required/);
        const opened = await act(names[2], 'keep');
        assert.equal(opened.includes('review_voting'), true);
        const reviewVote = votes.get(current().vote_id);
        assert.equal(reviewVote.kind, 'plan_review');
        for (const n of names) assert.match(await run(n, '!vote', reviewVote.id, 'yes', 'I renew this commitment'), /Voted yes/);
        assert.equal(current().status, 'approved');
        assert.equal(current().revision, oldRevision);
        assert.equal(current().renewal_count, 1);
        assert.equal(current().meeting_due_at - current().approved_at, 600000);
        await act(names[0], 'expire', '', 'The approved route needs a major change');
        const revisionChoice = await act(names[1], 'revision');
        const revisionVote = votes.get(current().vote_id);
        assert.equal(revisionVote.kind, 'plan_review');
        for (const n of names) assert.match(await run(n, '!vote', revisionVote.id, 'yes', 'I agree to redraft'), /Voted yes/);
        assert.equal(current().status, 'draft');
        assert.equal(current().revision, oldRevision + 1);
        assert.match(revisionChoice, /review_voting/);
        assert.deepEqual(current().tasks.map(t => t.claims), [[], []]);
        await act(names[0], 'claim', 'task-1', 'I will scout again');
        await act(names[1], 'claim', 'task-1', 'I will cross-check again');
        await act(names[2], 'claim', 'task-2', 'I will gather again');
        await act(names[0], 'submit', '', 'All tasks are covered after the redraft');
        const approval = votes.get(current().vote_id);
        for (const n of names) await run(n, '!vote', approval.id, 'yes', 'I accept the revised plan');
        assert.equal(current().status, 'approved');
    });
    await check('authenticated death expires approval and respawn still requires unanimous review', async () => {
        const revision = current().revision;
        const before = current().tasks;
        const out = await rpc(names[1], 'agent-incident', { type: 'death', actor: names[0], position: 'HIDDEN_WORLD_SENTINEL' });
        assert.equal(out.ok, true);
        assert.equal(current().status, 'review');
        assert.equal(current().revision, revision);
        assert.equal(current().disruptions.at(-1).member, names[1]);
        assert.doesNotMatch(JSON.stringify(current()), /HIDDEN_WORLD_SENTINEL/);
        assert.match(await act(names[0], 'keep'), /not respawned/);
        await rpc(names[1], 'agent-incident', { type: 'recovered' });
        assert.equal(current().status, 'review');
        await act(names[0], 'keep');
        const v = votes.get(current().vote_id);
        for (const n of names) await run(n, '!vote', v.id, 'yes', 'I reassessed the meeting and my task after recovery');
        assert.equal(current().status, 'approved');
        assert.deepEqual(current().tasks, before);
        assert.equal((await ask(names[1], { type: 'state' })).stopped, 0);
    });
    await check('reported completion is limited to own assignments and distinguishes reports from observation', async () => {
        assert.match(await act(names[0], 'done', 'task-2'), /you claimed/);
        await act(names[0], 'done', 'task-1', 'I scouted the route');
        await act(names[1], 'done', 'task-1', 'I checked the return route');
        await act(names[2], 'done', 'task-2', 'I gathered food');
        assert.match(await act(names[0], 'complete'), /missing meeting reports/);
        assert.match(await run(names[1], '!plans'), /Self-reported work/);
    });
    await check('identity comes from the agent socket, not a supplied actor or claims', async () => {
        const p = await rpc(names[0], 'create-plan', { objective: 'test', tasks: [{ description: 'Only voluntary claims', claims: [names[1]] }], meeting: 'camp', meet_after_seconds: 60, creator: names[1] });
        assert.equal(p.plan.creator, names[0]);
        assert.deepEqual(p.plan.tasks[0].claims, []);
        const out = await rpc(names[0], 'plan-action', { id: p.plan.id, revision: p.plan.revision, operation: 'claim', task_id: 'task-1', actor: names[1] });
        assert.deepEqual(out.plan.tasks[0].claims, [names[0]]);
    });
    await check('anonymous tools cannot forge plan approval, claims, or approval votes', async () => {
        outsider = io(`http://127.0.0.1:${port}`);
        await new Promise(resolve => outsider.once('connect', resolve));
        const send = (event, payload) => new Promise(resolve => outsider.timeout(5000).emit(event, payload, (err, out) => { assert.ifError(err); resolve(out); }));
        assert.match((await send('plan-action', { id, revision: current().revision, actor: names[0], operation: 'arrived' })).error, /Log in/);
        assert.match((await send('create-vote', { kind: 'plan_approval', creator: names[0], subject: `${id}@1` })).error, /cannot be created directly/);
        assert.match((await send('create-vote', { kind: 'plan_review', creator: names[0], subject: `${id}@1:review:keep` })).error, /cannot be created directly/);
        const planVoteId = votes.find({ kind: 'plan_review' })[0]?.id || current().vote_id;
        assert.match((await send('cast-vote', { id: planVoteId, voter: names[0], choice: 'yes' })).error, /Log in/);
        assert.match((await send('close-vote', { id: planVoteId, by: names[0] })).error, /Log in/);
        assert.match((await send('list-plans', { member: names[0] })).error, /Log in/);
        assert.match((await send('agent-incident', { type: 'death', actor: names[0] })).error, /Log in/);
    });
    await check('withdrawing after approval invalidates agreement and reports without changing body actions', async () => {
        const old = current();
        await act(names[2], 'release', 'task-2', 'I can no longer collect food');
        assert.equal(current().revision, old.revision + 1);
        assert.equal(current().status, 'needs_revision');
        assert.deepEqual(current().reports, {});
        assert.match(await act(names[0], 'submit'), /uncovered required tasks task-2/);
        assert.equal((await ask(names[2], { type: 'state' })).stopped, 0);
    });
    await check('revision resets all claims and remains visible after an agent process restart', async () => {
        await run(names[0], '!revisePlan', id, current().revision, 'Travel together', 'Route and pacing|Food and safety', 'new camp', 900, 'Changed route');
        assert.deepEqual(current().tasks.map(t => t.claims), [[], []]);
        const kid = kids.get(names[1]);
        const exited = new Promise(resolve => kid.once('exit', resolve));
        kid.kill(); await exited;
        await start(names[1]);
        const s = await ask(names[1], { type: 'state' });
        assert.match(s.board, /Changed route/);
        assert.match(s.board, /new camp/);
        assert.equal(s.plans.find(p => p.id === id).revision, current().revision);
    });
    await check('grace-expired departure invalidates rather than silently approving with fewer voters', async () => {
        await act(names[0], 'claim', 'task-1');
        await act(names[2], 'claim', 'task-2');
        await act(names[0], 'submit');
        const v = current().vote_id;
        await run(names[0], '!vote', v, 'yes', 'ready');
        await run(names[1], '!vote', v, 'yes', 'ready');
        // Invoke the grace-expiry path without waiting 45 real seconds.
        plans.memberUnavailable(names[2]); votes.dropVoter(names[2]);
        assert.equal(current().status, 'needs_revision');
        assert.equal(current().members.length, 3);
        assert.deepEqual(current().tasks[1].claims, []);
        assert.match(await act(names[0], 'submit'), /unavailable participants Plan_C/);
    });
    console.log(JSON.stringify({ ok: true, checks, minecraft: false, modelCalls: false }));
} finally {
    outsider?.disconnect();
    for (const kid of kids.values()) kid.kill();
    for (const w of waiters.values()) clearTimeout(w.timer);
    plans.stop(); votes.stop();
    getIO().close(); server.close();
}
