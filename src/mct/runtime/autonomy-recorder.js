import { mkdir, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

// Infrastructure only: append the exact controller inputs/decisions/tool results.
// It never submits actions or supplies a fallback model decision.
export async function createAutonomyRecorder({ runId, directory = 'run/evidence', onError = null } = {}) {
    const safeRunId = String(runId ?? 'autonomy').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const folder = join(directory, safeRunId);
    await mkdir(folder, { recursive: true });
    const path = join(folder, `autonomy-${Date.now()}.jsonl`);
    let pending = Promise.resolve();
    let failure = null;
    let closed = false;
    return {
        path,
        record(event) {
            if (closed) throw new Error('autonomy recorder is closed');
            const line = `${JSON.stringify(event)}\n`;
            pending = pending.then(() => failure ? undefined : appendFile(path, line, 'utf8')).catch(error => {
                failure ??= error;
                onError?.(error);
            });
        },
        async close() {
            closed = true;
            await pending;
            if (failure) throw failure;
            return { path };
        },
    };
}
