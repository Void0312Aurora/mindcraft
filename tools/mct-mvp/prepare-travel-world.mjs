// Allocate one never-before-used seeded world for a travel run. Existing world
// directories are deliberately preserved; changing level-name selects a new
// directory rather than resetting or copying over a prior test world.
//   node tools/mct-mvp/prepare-travel-world.mjs <runId> [--dry-run]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConnection } from 'node:net';
import { RconClient } from './rcon-client.mjs';
import { runtimeEnvironment } from './runtime-config.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const runId = process.argv[2];
const dryRun = process.argv.includes('--dry-run');
if (!runId || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(runId)) {
    throw new Error('runId must be 1–64 letters, digits, hyphens or underscores');
}

const runtime = runtimeEnvironment('survival');
const serverDir = join(root, 'run', runtime.minecraft.server);
const propertiesPath = join(serverDir, 'server.properties');
const runDir = join(root, 'run/evidence', runId);
const manifestPath = join(runDir, 'world.json');
if (existsSync(runDir)) throw new Error(`Evidence directory already exists for ${runId}; choose a new run id`);

const originalProperties = readFileSync(propertiesPath, 'utf8');
const readProperty = (text, key) => {
    const matches = [...text.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))];
    if (matches.length !== 1) throw new Error(`Expected one ${key} entry in ${propertiesPath}`);
    return matches[0][1].trim();
};
const currentWorld = readProperty(originalProperties, 'level-name');
const seed = readProperty(originalProperties, 'level-seed');
const suffix = createHash('sha256').update(runId).digest('hex').slice(0, 10);
const worldName = `mct-${runId.slice(0, 38)}-${suffix}`;
const worldPath = join(serverDir, worldName);
if (existsSync(worldPath)) throw new Error(`Fresh-world target already exists: ${worldPath}; choose a new run id`);

const plan = {
    runId,
    profile: runtime.name,
    server: runtime.minecraft.server,
    serverPort: runtime.minecraft.port,
    previousWorld: currentWorld,
    worldName,
    seed,
    freshWorld: true,
    worldPath,
};
if (dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    process.exit(0);
}

const mctScript = join(root, 'tools/mct-mvp/mct.ps1');
function mct(...args) {
    const command = [
        '-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', mctScript, ...args,
    ];
    // The detached game server inherits PowerShell's redirected output handle.
    // Capture pipes therefore stay open even after the MCT CLI prints success;
    // ignore output for this one command and read the launched PID via status.
    if (args.includes('start') && args.includes('--no-wait')) {
        execFileSync('powershell.exe', command, {
            cwd: root,
            stdio: 'ignore',
            timeout: 60_000,
        });
        return { launched: true };
    }
    const stdout = execFileSync('powershell.exe', command, {
        cwd: root,
        encoding: 'utf8',
        timeout: args.includes('reconnect') || args.includes('wait-ready') ? 120_000 : args.includes('stop') ? 60_000 : 15_000,
    });
    const response = JSON.parse(stdout);
    if (!response.success) throw new Error(response.error || `mct ${args.join(' ')} failed`);
    return response.data;
}
function canConnect(port) {
    return new Promise(resolve => {
        const socket = createConnection({ host: runtime.minecraft.host, port: Number(port) });
        const finish = value => { socket.destroy(); resolve(value); };
        socket.setTimeout(1000, () => finish(false));
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

// Verify the observer before switching worlds or issuing any agent goals.
// This value is a JVM property: reconnecting cannot repair a stale endpoint.
const clientsBefore = mct('client', 'list').clients || [];
const observerBefore = clientsBefore.find(client => client.name === runtime.minecraft.client && client.running);
if (!observerBefore) throw new Error(`Observation client ${runtime.minecraft.client} must be running before preparing a travel test`);
const expectedObserverEndpoint = `${runtime.mindserver.url}/mct/observability/snapshot`;
const observerEndpoint = (observerBefore.env?.JAVA_TOOL_OPTIONS || '')
    .match(/(?:^|\s)-Dmct\.observatory\.url=(?:"([^"]+)"|'([^']+)'|(\S+))/)?.slice(1).find(Boolean);
if (observerEndpoint !== expectedObserverEndpoint) {
    throw new Error(`Observer endpoint mismatch: expected ${expectedObserverEndpoint}, configured ${observerEndpoint || '(default)'}. Update its JAVA_TOOL_OPTIONS and restart the client before testing.`);
}

const status = mct('server', 'status', runtime.minecraft.server);
if (status.running) {
    const observerName = observerBefore?.account || 'MCT_Observer';
    const properties = Object.fromEntries(originalProperties.split(/\r?\n/)
        .filter(line => line && !line.startsWith('#') && line.includes('='))
        .map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    const rcon = new RconClient({
        host: runtime.minecraft.host,
        port: Number(properties['rcon.port']),
        password: properties['rcon.password'],
    });
    await rcon.connect();
    const online = (await rcon.command('list')).body;
    rcon.close();
    const players = online.slice(online.lastIndexOf(':') + 1).split(',').map(name => name.trim()).filter(Boolean);
    const activeAgents = ['MCT_A', 'MCT_B', 'MCT_C'].filter(name => players.includes(name));
    if (activeAgents.length) throw new Error(`Refusing to restart survival server while agents are online: ${activeAgents.join(', ')}`);
    const otherPlayers = players.filter(name => name !== observerName);
    if (otherPlayers.length) throw new Error(`Refusing to restart survival server while other players are online: ${otherPlayers.join(', ')}`);
    mct('server', 'stop', runtime.minecraft.server);
}

const changedProperties = originalProperties.replace(/^level-name=.*$/m, `level-name=${worldName}`);
if (changedProperties === originalProperties) throw new Error('Failed to select a fresh world in server.properties');
const temporaryPropertiesPath = `${propertiesPath}.travel-${suffix}.tmp`;
mkdirSync(runDir, { recursive: true });
writeFileSync(temporaryPropertiesPath, changedProperties, 'ascii');
renameSync(temporaryPropertiesPath, propertiesPath);

const manifest = {
    ...plan,
    observerEndpoint,
    status: 'starting',
    preparedAt: new Date().toISOString(),
    priorServerPid: status.running ? status.pid : null,
};
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
let serverLaunchAttempted = false;
try {
    // Start detached: the blocking CLI wait can inherit the child process's
    // output handle through PowerShell and stall the whole test launcher.
    // Poll the server's own runtime and console log instead, and require the
    // same "Done (…)!" marker that MCT's blocking start uses for readiness.
    serverLaunchAttempted = true;
    const started = mct('server', 'start', runtime.minecraft.server, '--eula', '--no-wait');
    manifest.startedAt = new Date().toISOString();
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const consoleLogPath = join(serverDir, '.mct-console.log');
    const deadline = Date.now() + 240_000;
    let lastStatusCheck = 0;
    let ready = false;
    while (Date.now() < deadline) {
        const portOpen = await canConnect(runtime.minecraft.port);
        const console = existsSync(consoleLogPath) ? readFileSync(consoleLogPath, 'utf8') : '';
        const readyMarkerSeen = /Done \(.+?\)!/.test(console);
        if (portOpen && readyMarkerSeen) {
            ready = true;
            break;
        }
        if (Date.now() - lastStatusCheck >= 15_000) {
            const current = mct('server', 'status', runtime.minecraft.server);
            lastStatusCheck = Date.now();
            manifest.startupCheck = {
                at: new Date().toISOString(),
                running: current.running,
                reachable: current.reachable ?? portOpen,
                readyMarkerSeen,
            };
            manifest.serverPid = current.pid ?? manifest.serverPid;
            writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
            if (!current.running && current.crashed) {
                throw new Error(`Server exited during startup: ${(current.recentLines || []).join('\n').slice(-1200)}`);
            }
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if (!ready) throw new Error('Server did not become ready within 240 seconds');
    manifest.status = 'ready';
    manifest.readyAt = new Date().toISOString();
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const clients = mct('client', 'list').clients || [];
    const observer = clients.find(client => client.name === runtime.minecraft.client && client.running);
    if (observer) {
        try {
            mct('--client', observer.name, 'client', 'reconnect', '--address', `${runtime.minecraft.host}:${runtime.minecraft.port}`);
            mct('--client', observer.name, 'client', 'wait-ready', '--timeout', '90');
            manifest.observerReconnected = true;
            const properties = Object.fromEntries(originalProperties.split(/\r?\n/)
                .filter(line => line && !line.startsWith('#') && line.includes('='))
                .map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
            const observerRcon = new RconClient({
                host: runtime.minecraft.host,
                port: Number(properties['rcon.port']),
                password: properties['rcon.password'],
            });
            try {
                await observerRcon.connect();
                manifest.observerGamemodeReply = (await observerRcon.command('gamemode spectator MCT_Observer')).body;
            } finally {
                observerRcon.close();
            }
            manifest.observerGamemode = 'spectator';
        } catch (error) {
            manifest.observerReconnected = false;
            manifest.observerReconnectError = String(error.message || error).slice(0, 500);
            manifest.status = 'failed-observer-not-ready';
            writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
            throw new Error(`Observation client could not be readied as spectator: ${manifest.observerReconnectError}`);
        }
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    } else {
        manifest.status = 'failed-observer-not-running';
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
        throw new Error(`Observation client ${runtime.minecraft.client} is not running`);
    }
} catch (error) {
    manifest.status = 'failed';
    manifest.error = String(error.message || error).slice(0, 500);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    // Restore the old selector only if launch never began. Once the fresh
    // world is running, keep its selector aligned with the active server.
    if (!serverLaunchAttempted) {
        try {
            const now = readFileSync(propertiesPath, 'utf8');
            const restored = now.replace(/^level-name=.*$/m, `level-name=${currentWorld}`);
            writeFileSync(temporaryPropertiesPath, restored, 'ascii');
            renameSync(temporaryPropertiesPath, propertiesPath);
        } catch { /* retain the manifest and startup error if restoration also fails */ }
    }
    throw error;
}

console.log(JSON.stringify(manifest, null, 2));
