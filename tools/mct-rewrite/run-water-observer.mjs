// Starts only the explicit model-free diagnostic and its native observer.
// This supervisor selects no autonomous actions, routes or game strategy.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const before = Date.now();
const cli = resolve('tools/mct-mvp/mct.ps1');
function start(command, args) {
    const child = spawn(command, args, { stdio: 'inherit' });
    const done = new Promise((resolveDone, reject) => { child.once('error', reject); child.once('exit', code => resolveDone(code)); });
    done.catch(() => {}); return { child, done };
}
async function checked(command, args) { const code = await start(command, args).done; if (code !== 0) throw new Error(`${command} exited ${code}`); }
const fixture = start(process.execPath, ['tools/mct-rewrite/real-water-observer.mjs', '--execute']);
let finished = false;
fixture.done.finally(() => { finished = true; }).catch(() => {});
try {
    const descriptor = await new Promise((resolveDescriptor, reject) => {
        const timer = setTimeout(() => { clearInterval(poll); reject(new Error('Fresh diagnostic descriptor absent.')); }, 90000);
        const poll = setInterval(async () => {
            if (finished) { clearTimeout(timer); clearInterval(poll); reject(new Error('Diagnostic finished before native setup.')); return; }
            try {
                const value = JSON.parse(await readFile('run/evidence/observer-fix-active.json', 'utf8'));
                const stamp = value.runId.replace('run:water-observer-', '').replace(/T(\d\d)-(\d\d)-(\d\d)-(\d\d\d)Z$/, 'T$1:$2:$3.$4Z');
                if (Date.parse(stamp) >= before - 1000 && value.phase === 'waiting_native_observer_no_model') { clearTimeout(timer); clearInterval(poll); resolveDescriptor(value); }
            } catch { /* Condition wait for the new descriptor, not a fixed sleep. */ }
        }, 200);
    });
    console.log(JSON.stringify({ event: 'observer.supervisor_configuring', runId: descriptor.runId, modelRequests: 0 }));
    await checked(process.execPath, ['tools/mct-rewrite/configure-observer-for-run.mjs', '--descriptor', 'run/evidence/observer-fix-active.json', '--instance', resolve(process.env.USERPROFILE, '.mct/clients/fabric-mindcraft-mvp-1.20.1/instance.json'), '--jar', 'client/observatory/build/libs/mct-observatory-client-0.1.0.jar', '--client-is-stopped']);
    await checked('pwsh', ['-NoProfile', '-File', cli, 'client', 'launch', 'fabric-mindcraft-mvp-1.20.1', '--server', '127.0.0.1:25589', '--account', 'MCT_TravelView', '--width', '1024', '--height', '640']);
    process.exitCode = await fixture.done;
} catch (error) { console.error(error); fixture.child.kill(); await fixture.done.catch(() => {}); process.exitCode = 1; }
finally { await checked('pwsh', ['-NoProfile', '-File', cli, 'client', 'stop', 'fabric-mindcraft-mvp-1.20.1']); }
