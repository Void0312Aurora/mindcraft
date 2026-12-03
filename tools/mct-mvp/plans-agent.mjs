// A real agent-side command/proxy/prompt stack without Minecraft or an LLM.
// The parent drives only coordination commands and reads captured model input.
import { serverProxy } from '../../src/agent/mindserver_proxy.js';
import { getCommand, executeCommand } from '../../src/agent/commands/index.js';
import { Agent } from '../../src/agent/agent.js';
import { Prompter } from '../../src/models/prompter.js';
import convoManager from '../../src/agent/conversation.js';
import settings from '../../src/agent/settings.js';

const [name, port] = process.argv.slice(2);
const agent = Object.create(Agent.prototype);
let stopped = 0;
let bodyStarts = 0;
let worldRequests = 0;
Object.assign(agent, {
    name, actions: { currentActionLabel: 'goToCoordinates', executing: true, stop: async () => { stopped++; },
        runAction: async () => { bodyStarts++; return { message: 'stub body scheduled' }; } },
    history: { memory: '', add: async () => {}, getHistory: () => [], save: async () => {} },
    isIdle: () => false,
    handleMessage: async (source, message) => { process.send({ type: 'notice', source, message }); return false; },
    cleanKill: () => process.exit(0),
});
convoManager.initAgent(agent);
await serverProxy.connect(name, Number(port));
serverProxy.setAgent(agent);
serverProxy.getSocket().on('get-full-state', () => { worldRequests++; });
const synced = new Promise(resolve => serverProxy.getSocket().once('plans-sync', resolve));
serverProxy.login();
await synced;
process.on('message', async cmd => {
    try {
        let out;
        if (cmd.type === 'run') out = await getCommand(cmd.command).perform(agent, ...(cmd.args || []));
        if (cmd.type === 'parse') out = await executeCommand(agent, cmd.message);
        if (cmd.type === 'raw') out = await new Promise(resolve => serverProxy.getSocket().emit(cmd.event, cmd.payload, resolve));
        if (cmd.type === 'state') out = { board: serverProxy.planContext(name), planning: serverProxy.planningState(name), plans: [...serverProxy.plans.values()], stopped, bodyStarts, worldRequests, action: agent.actions.currentActionLabel };
        if (cmd.type === 'prompt') {
            // Real promptConvo and cacheFriendlyConvo; replace only the model,
            // world-dependent placeholder rendering, and disk logging.
            settings.cache_friendly_prompt = cmd.cached;
            const prompter = Object.create(Prompter.prototype);
            Object.assign(prompter, {
                agent, profile: { conversing: 'You are $NAME. $STATS\nConversation Begin:' },
                replaceStrings: async s => s, checkCooldown: async () => {}, _saveLog: async () => {},
                chat_model: { sendRequest: async (messages, prompt) => { out = { messages, prompt }; return '\t'; } },
            });
            await prompter.promptConvo([{ role: 'user', content: 'Continue your task.' }]);
        }
        process.send({ ref: cmd.ref, out });
    } catch (error) {
        process.send({ ref: cmd.ref, error: error.stack });
    }
});
process.send({ type: 'ready' });
