import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const legacy = [
    'main.js',
    'src/mindcraft/mindcraft.js',
    'src/mindcraft/mindserver.js',
    'src/mindcraft/plans.js',
    'src/mindcraft/votes.js',
    'src/mindcraft/coordination/index.js',
    'src/mindcraft/coordination/kernel.js',
    'src/mindcraft/coordination/plan_adapter.js',
    'src/process/agent_process.js',
    'src/process/init_agent.js',
    'src/agent/agent.js',
    'src/agent/action_manager.js',
    'src/agent/self_prompter.js',
    'src/agent/conversation.js',
    'src/agent/modes.js',
    'src/agent/mindserver_proxy.js',
    'src/mindcraft-py/init-mindcraft.js',
];
const batch1 = [
    'src/process/agent_process.js',
    'src/process/init_agent.js',
    'src/agent/agent.js',
    'src/agent/action_manager.js',
    'src/agent/self_prompter.js',
    'src/agent/conversation.js',
    'src/agent/modes.js',
];
const batch2 = [
    'src/mindcraft/plans.js',
    'src/mindcraft/votes.js',
    'src/mindcraft/coordination/index.js',
    'src/mindcraft/coordination/kernel.js',
    'src/mindcraft/coordination/plan_adapter.js',
];
const batch3 = [
    'main.js',
    'src/mindcraft/mindcraft.js',
    'src/mindcraft/mindserver.js',
    'src/mindcraft-py/init-mindcraft.js',
    'src/agent/mindserver_proxy.js',
];
const sourceFiles = [];
async function walk(directory) {
    for (const entry of await (await import('node:fs/promises')).readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) sourceFiles.push(path);
    }
}
await walk(join(root, 'src/mct'));
const forbidden = /(?:src\/agent|src\\agent|src\/mindcraft|src\\mindcraft|\.\.\/\.\.\/main\.js|main\.js)/;
const newRuntimeLegacyImports = [];
for (const file of sourceFiles) {
    const text = await readFile(file, 'utf8');
    const importText = text.split(/\r?\n/).filter(line => /^\s*import\b/.test(line) || /\bimport\s*\(/.test(line)).join('\n');
    if (forbidden.test(importText)) newRuntimeLegacyImports.push(relative(root, file).replaceAll('\\', '/'));
}
const legacyPresent = legacy.filter(path => existsSync(join(root, path))).map(path => path.replaceAll('\\', '/'));
const oldEntryImports = existsSync(join(root, 'main.js'))
    ? [...(await readFile(join(root, 'main.js'), 'utf8')).matchAll(/import\s+[^;]+from\s+['"]([^'"]+)['"]/g)].map(match => match[1])
    : [];
const candidateImports = [...(await readFile(join(root, 'main-mct.js'), 'utf8')).matchAll(/import\s+[^;]+from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
const packageJson = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const report = {
    ok: newRuntimeLegacyImports.length === 0,
    newRuntimeSourceFiles: sourceFiles.length,
    newRuntimeLegacyImports,
    legacyPresent,
    batch1Deleted: batch1.filter(path => !existsSync(join(root, path))),
    batch2Deleted: batch2.filter(path => !existsSync(join(root, path))),
    batch3Deleted: batch3.filter(path => !existsSync(join(root, path))),
    productionEntry: {
        path: 'main.js',
        exists: existsSync(join(root, 'main.js')),
        imports: oldEntryImports,
        usesLegacyMindcraft: oldEntryImports.includes('./src/mindcraft/mindcraft.js'),
    },
    candidateProductionEntry: {
        path: 'main-mct.js',
        imports: candidateImports,
        usesLegacyMindcraft: candidateImports.some(value => value.includes('src/mindcraft') || value === './main.js'),
    },
    cutover: {
        status: packageJson.scripts?.start === 'node main-mct.js' && batch1.every(path => !existsSync(join(root, path))) && batch2.every(path => !existsSync(join(root, path))) && batch3.every(path => !existsSync(join(root, path))) ? 'fully_switched_legacy_bootstrap_deleted' : 'entry_switched_batch3_pending',
        startScript: packageJson.scripts?.start ?? null,
        nextBoundary: 'run final full regression and documentation closeout',
    },
};
console.log(JSON.stringify(report, null, 2));
