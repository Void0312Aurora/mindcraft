// One agent for goal-vote-smoke: real MindServer connection, real SelfPrompter
// (its loop replaced by test steps), real !endGoal / !vote / !createVote /
// !listVotes / !checkGoal, and the real goal check over a world the parent lays
// out. The parent drives it over IPC; each command's result comes back.
//   node goal-vote-agent.mjs <name> <port>
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import Vec3 from 'vec3';
const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const [name, port] = process.argv.slice(2);
const send = m => process.send(m);
process.on('unhandledRejection', e => { console.error(`${name} unhandled:`, e?.stack || e); process.exit(1); });
const settings = (await imp('src/agent/settings.js')).default;
const testSettings = { chat_bot_messages: false, language: 'en', minecraft_version: '1.20.1' };
Object.assign(settings, testSettings);
const convoManager = (await imp('src/agent/conversation.js')).default;
const { serverProxy } = await imp('src/agent/mindserver_proxy.js');
const { Agent } = await imp('src/agent/agent.js');
const { SelfPrompter } = await imp('src/agent/self_prompter.js');
const { getCommand } = await imp('src/agent/commands/index.js');

// the world, as the parent last laid it out; world.loaded === false: the site is
// not loaded for this agent; world.position: where it stands ([x, y, z])
let world = { blocks: {}, sticks: {} };
const key = p => `${p.x},${p.y},${p.z}`;
const bot = {
    _goalCheckBlocks: (b, types) => Object.entries(world.blocks)
        .filter(([, n]) => types.includes(n))
        .map(([k, n]) => { const [x, y, z] = k.split(',').map(Number); return { name: n, position: new Vec3(x, y, z) }; }),
    blockAt: pos => world.loaded === false ? null : ({ name: world.blocks[key(pos)] || 'air', position: pos }),
    openContainer: async block => ({ containerItems: () => [{ name: 'stick', count: world.sticks[key(block.position)] || 0 }], close() {} }),
    modes: { flushBehaviorLog: () => '' },
};
const placeBot = () => { if (world.position) bot.entity = { position: new Vec3(...world.position) }; else delete bot.entity; };

const agent = Object.create(Agent.prototype);
Object.assign(agent, {
    name, bot, last_sender: null, shut_up: false,
    actions: { currentActionLabel: '', executing: false, stop: async () => {} },
    history: { add: async () => {}, getHistory: () => [], save: async () => {} },
    checkTaskDone: async () => {},
    openChat: async () => {},
});
agent.isIdle = () => true;
agent.self_prompter = new SelfPrompter(agent);
agent.self_prompter.startLoop = () => {}; // goal state only; steps come from the test
// system notices (vote opened / resolved) are what the model would read next
agent.handleMessage = async (source, message) => { send({ type: 'notice', name, source, message }); return false; };
convoManager.initAgent(agent);

await serverProxy.connect(name, Number(port));
Object.assign(settings, testSettings);
serverProxy.agent = agent;
serverProxy.getSocket().emit('login-agent', name);

process.on('message', async cmd => {
    if (cmd.type === 'world') { world = cmd.world; placeBot(); }
    if (cmd.type === 'goal') await getCommand('!goal').perform(agent, cmd.prompt);
    if (cmd.type === 'run') {
        const out = await getCommand(cmd.command).perform(agent, ...(cmd.args || []));
        send({ type: 'result', name, command: cmd.command, out: out ?? null, ref: cmd.ref });
    }
    if (cmd.type === 'state') send({ type: 'state', name, prompt: agent.self_prompter.prompt, check: agent.self_prompter.check?.spec || null, active: agent.self_prompter.isActive(), ref: cmd.ref });
});
send({ type: 'ready', name });
