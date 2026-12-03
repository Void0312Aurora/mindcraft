// Explicit test-client deployment. Call only while the named client is stopped.
// Preserves original instance/JAR bytes in this run's evidence directory.
import { readFile, writeFile, copyFile, mkdir, access } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
const args = process.argv.slice(2), at = name => args.indexOf(name);
const get = name => at(name) >= 0 ? args[at(name) + 1] : null;
const descriptorPath = get('--descriptor'), instancePath = get('--instance'), jarPath = get('--jar');
if (!descriptorPath || !instancePath || !jarPath || !args.includes('--client-is-stopped')) throw new Error('Usage: --descriptor JSON --instance INSTANCE_JSON --jar BUILT_JAR --client-is-stopped');
const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8')), endpoint = new URL(descriptor.endpoint);
if (endpoint.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(endpoint.hostname) || endpoint.pathname !== '/snapshot' || endpoint.username || endpoint.password || endpoint.search) throw new Error('Only the actual loopback /snapshot endpoint is accepted.');
if (!descriptor.runId || !descriptor.directory || !descriptor.agentIds?.length) throw new Error('Run descriptor incomplete.');
const original = await readFile(instancePath, 'utf8'), instance = JSON.parse(original);
if (instance.name !== 'fabric-mindcraft-mvp-1.20.1' || instance.mcVersion !== '1.20.1') throw new Error('Explicit dedicated client identity mismatch.');
const destination = resolve(instance.env.MCT_CLIENT_MOD_JAR, '..', 'mct-observatory-client-0.1.0.jar');
const backup = join(resolve(descriptor.directory), 'observer-client-backup'); await mkdir(backup, { recursive: true });
const backupConfig = join(backup, 'instance.json');
try { await access(backupConfig); throw new Error('This run already configured the client; inspect before replacing again.'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
await writeFile(backupConfig, original);
await copyFile(destination, join(backup, 'mct-observatory-client-0.1.0.jar'));
const beforeOptions = instance.env.JAVA_TOOL_OPTIONS ?? '';
instance.env.JAVA_TOOL_OPTIONS = `${beforeOptions.replace(/(?:^|\s)-Dmct\.observatory\.url=\S+/g, '').trim()} -Dmct.observatory.url=${endpoint.href}`.trim();
await copyFile(resolve(jarPath), destination);
await writeFile(instancePath, JSON.stringify(instance, null, 2) + '\n');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { configuredAt: new Date().toISOString(), runId: descriptor.runId, instanceName: instance.name, actualEndpoint: endpoint.href,
    expectedAgentIds: descriptor.agentIds, originalConfig: backupConfig, originalJar: join(backup, 'mct-observatory-client-0.1.0.jar'),
    deployedJar: destination, deployedSha256: sha256(await readFile(destination)), beforeEndpoint: beforeOptions.match(/-Dmct\.observatory\.url=(\S+)/)?.[1] ?? 'default',
    userModelConfigurationChanged: false, requiresClientRestart: true };
await writeFile(join(resolve(descriptor.directory), 'observer-deployment.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
