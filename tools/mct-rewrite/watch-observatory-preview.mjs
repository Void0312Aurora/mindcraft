import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

// Read-only QA: wait for a real preview and observed body displacement before
// capturing the live client. It never submits an intent or moves any entity.
const deadline = Date.now() + 240000;
let activeRun = null;
let previewPoints = 0;
let position = null;
while (Date.now() < deadline) {
    try {
        const response = await fetch('http://127.0.0.1:30887/snapshot', { signal: AbortSignal.timeout(2000) });
        const snapshot = await response.json();
        if (snapshot.run_id !== activeRun) { activeRun = snapshot.run_id; previewPoints = 0; position = null; }
        for (const root of snapshot.events ?? []) {
            let event = root;
            for (let depth = 0; depth < 8 && event.payload?.event && typeof event.payload.event === 'object'; depth++) event = event.payload.event;
            const type = String(event.type ?? event.kind ?? '').replace(/^runtime\./, '');
            if (type === 'autonomy.preview' && event.payload?.result?.status === 'reachable') previewPoints = Math.max(previewPoints, event.payload.result.preview?.path?.length ?? 0);
            if (type === 'observation.recorded') position = event.payload?.observation?.value?.position ?? event.payload?.observation?.payload?.position ?? position;
        }
        if (previewPoints > 16 && position && Math.hypot(position.x + 5.5, position.z - 35.5) > 5) {
            console.log(JSON.stringify({ runId: activeRun, previewPoints, observedPosition: position, event: 'qa.movement_seen' }));
            const child = spawn('pwsh', ['-NoProfile', '-File', resolve('tools/mct-mvp/mct.ps1'), 'screenshot', '--client', 'fabric-mct-observatory-1.20.1', '--output', '.mct/screenshots/llm-optimized-live-moving.png'], { stdio: 'inherit' });
            const code = await new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
            if (code !== 0) throw new Error(`screenshot exit ${code}`);
            process.exit(0);
        }
    } catch (error) {
        if (error.message?.startsWith('screenshot exit')) throw error;
    }
    await pause(700);
}
console.log(JSON.stringify({ event: 'qa.no_movement_window', runId: activeRun, previewPoints, observedPosition: position }));
