// One scripted agent for async-convo-smoke: the real ConversationManager, the
// real Agent.handleMessage (turn lock, self-prompt yield, reply routing) and a
// real MindServer connection, but no Minecraft and no model. Model replies come
// from a script keyed on the input; commands are stubbed. Every handled turn and
// every telemetry event is reported to the parent over IPC.
//   node async-convo-agent.mjs <name> <port>
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../../', import.meta.url));
process.chdir(root);
const imp = p => import(pathToFileURL(join(root, p)).href);
const [name, port] = process.argv.slice(2);
const settings = (await imp('src/agent/settings.js')).default;
// connect() replaces settings with the server's copy, which for a scripted
// registration holds only the profile; apply these again after connecting
const testSettings = { chat_bot_messages: false, show_command_syntax: 'full', max_commands: -1, language: 'en' };
Object.assign(settings, testSettings);
const convoManager = (await imp('src/agent/conversation.js')).default;
const { serverProxy } = await imp('src/agent/mindserver_proxy.js');
const { Agent } = await imp('src/agent/agent.js');
const { AgentTelemetry } = await imp('src/observability/agent_telemetry.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const send = m => process.send(m);
// a failure inside a turn must fail the smoke test, not vanish
process.on('unhandledRejection', e => { console.error(`${name} unhandled:`, e?.stack || e); process.exit(1); });
// the script: what the "model" answers to the latest input. Like a model that
// follows the group-message note, it answers the team with !groupMessage and a
// direct partner in plain text; 'muse on the group' answers a group message in
// plain text anyway, which must stay monologue.
const groupMsg = input => /\(Group message\. Plain text replies are not sent/.test(input);
function reply(input) {
    // command results first: their text quotes earlier messages
    if (/^\s*TIMELINE/.test(input)) return '\t';
    if (/self-prompting with the goal/.test(input)) return '!stats';
    if (/^Step done/.test(input)) return '!stats';
    if (/stay quiet/.test(input)) return '\t';
    if (/muse on the group/.test(input)) return 'Hmm, nice weather for chopping.';
    if (/please announce/.test(input)) return 'Heads up team. !groupMessage("announced by ' + name + '")';
    // !timeline: ask the team, then look at the timeline before speaking again
    if (/ask the team then look/.test(input)) return '!groupMessage("is the pickaxe ready?")';
    if (/look before you speak/.test(input)) return '!timeline';
    if (/please hold position/.test(input)) return 'Holding here. !stay(-1)';
    if (/close the other one/.test(input)) return 'Done with B. !endConversation("MCT_B")';
    if (/start a long job/.test(input)) return 'On it. !stats';
    if (/go chop wood/.test(input)) return 'Chopping. !moveAway(30)'; // the long body action, see below
    if (/slowly start chopping/.test(input)) return 'Starting now. !moveAway(30)';
    if (/how is the wood/.test(input)) return 'Still chopping, about halfway.';
    if (/finish before command/.test(input)) return 'Moving after finish. !moveAway(30)';
    if (/check your bag/.test(input)) return '!inventory';
    if (/^\nINVENTORY/.test(input)) return 'I have 3 oak_log so far.';
    if (/come here now/.test(input)) return 'Coming. !goToPlayer("MCT_B", 2)';
    if (/was not run: you are still doing/.test(input)) return 'I will come once I finish chopping.';
    if (/ping/.test(input)) return groupMsg(input) ? `!groupMessage("pong from ${name}")` : `pong from ${name}`;
    return '\t';
}

const agent = Object.create(Agent.prototype);
// what the scripted model answers: the latest message from someone else, or
// the latest system line when it is a command result or a held-command note
// (the talk-turn reminder that follows a message is not a new question)
let lastInput = '';
const isReminder = s => /^You are still doing /.test(s);
Object.assign(agent, {
    name,
    last_sender: null,
    shut_up: false,
    actions: { currentActionLabel: '', executing: false },
    bot: { modes: { flushBehaviorLog: () => '' } },
    history: {
        add: async (source, content) => { if (source !== name && !isReminder(content)) lastInput = content; },
        getHistory: () => [],
        save: async () => {},
    },
    prompter: {
        promptConvo: async () => {
            const input = lastInput;
            send({ type: 'model', name, input });
            // Reproduce the race from the real run: the talk-only model call
            // starts while a body action is active, but that action ends before
            // the command response is processed by Agent._handleMessage.
            if (/finish before command/.test(input)) workRelease?.('finished');
            await sleep(agent.slowModel ? 1500 : 60); // model latency
            return reply(input);
        },
    },
    checkTaskDone: async () => {},
    openChat: async message => send({ type: 'openChat', name, message }),
});
agent.isIdle = () => !agent.actions.executing;
agent.self_prompter = {
    active: false,
    isActive() { return this.active; },
    isPaused: () => false,
    // like SelfPrompter.stop(): a stopped loop ends the chain at its next step
    shouldInterrupt(is_self_prompt) { return is_self_prompt && !this.active; },
    handleUserPromptedCmd() {},
};
// !stats stands in for a work step, so a self-prompt chain keeps going without
// Minecraft: it "acts" for 250 ms and returns output like a real action.
const { getCommand } = await imp('src/agent/commands/index.js');
getCommand('!stats').perform = async () => {
    agent.actions.executing = true;
    await sleep(250);
    agent.actions.executing = false;
    agent.steps = (agent.steps || 0) + 1;
    return `Step done (${agent.steps}).`;
};
// !stay stands in for a talk-over action: labelled like the real one, it runs
// until !stop clears it, as stay(-1) does
let stayRelease = null;
getCommand('!stay').perform = async () => {
    agent.actions.executing = true;
    agent.actions.currentActionLabel = 'action:stay';
    await new Promise(r => { stayRelease = r; });
    agent.actions.executing = false;
    agent.actions.currentActionLabel = '';
    return 'Stayed.';
};
// !inventory stands in for a query: it reads state and moves nothing
getCommand('!inventory').perform = async () => '\nINVENTORY\n- oak_log: 3\n';
// !moveAway stands in for a long body action such as chopping wood
// (!collectBlocks itself needs minecraft-data to check its block argument). It
// runs until !stop or until 'finishWork' from the test, and reports whether it
// was cut short, so the test can tell a talk turn left it alone.
let workRelease = null;
getCommand('!moveAway').perform = async () => {
    agent.actions.executing = true;
    agent.actions.currentActionLabel = 'action:moveAway';
    const how = await new Promise(r => { workRelease = r; });
    workRelease = null;
    agent.actions.executing = false;
    agent.actions.currentActionLabel = '';
    send({ type: 'workEnded', name, how });
    return how === 'stopped' ? 'Collection stopped.' : 'Collected 6 oak_log.';
};
getCommand('!stop').perform = async () => {
    stayRelease?.();
    stayRelease = null;
    workRelease?.('stopped');
    return 'Agent stopped.';
};

// telemetry on, events forwarded to the parent instead of the server
process.env.MCT_TELEMETRY = '1';
process.env.MCT_TELEMETRY_TEXT = '1';
agent.telemetry = new AgentTelemetry(agent);
agent.telemetry.emit = (kind, payload = {}, fields = {}) => send({ type: 'event', name, event: { kind, id: fields.id || null, parent_ids: fields.parent_ids || [], payload } });

convoManager.initAgent(agent);
await serverProxy.connect(name, Number(port));
Object.assign(settings, testSettings);
serverProxy.agent = agent;
serverProxy.getSocket().emit('login-agent', name);

const origHandle = agent.handleMessage.bind(agent);
agent.handleMessage = async (source, message, max, context = {}) => {
    send({ type: 'handled', name, source, message, trigger_ids: context.trigger_ids || [] });
    return origHandle(source, message, max, context);
};

async function selfPromptLoop() {
    agent.self_prompter.active = true;
    while (agent.self_prompter.active) {
        await agent.handleMessage('system', `You are self-prompting with the goal: 'work'. Respond:`, -1);
        await sleep(50);
    }
}

process.on('message', async cmd => {
    if (cmd.type === 'direct') convoManager.startConversation(cmd.to, cmd.text);
    if (cmd.type === 'send') convoManager.sendToBot(cmd.to, cmd.text, false, false);
    if (cmd.type === 'group') convoManager.sendToGroup(cmd.text, false);
    if (cmd.type === 'end') convoManager.endConversation(cmd.with);
    if (cmd.type === 'busy') agent.actions.executing = cmd.value;
    // hold: the inbox does not drain, so input piles up as it would behind a
    // slow turn; release drains it in one go
    if (cmd.type === 'hold') { convoManager.processing = cmd.value; if (!cmd.value) convoManager.drainSoon(); }
    if (cmd.type === 'finishWork') workRelease?.('finished');
    if (cmd.type === 'slowModel') agent.slowModel = cmd.value;
    if (cmd.type === 'timeline') send({ type: 'timeline', name, text: convoManager.timeline() });
    if (cmd.type === 'player') agent.handleMessage(cmd.from, cmd.text); // a human player's chat line
    if (cmd.type === 'selfprompt') { if (cmd.value) selfPromptLoop(); else agent.self_prompter.active = false; }
    if (cmd.type === 'state') send({ type: 'state', name, partners: convoManager.activePartners(), ingame: convoManager.getInGameAgents(), steps: agent.steps || 0,
        dequeued: convoManager.dequeued, processing: convoManager.processing, last_sender: agent.last_sender, action: agent.actions.currentActionLabel });
    if (cmd.type === 'exit') process.exit(0);
});
send({ type: 'ready', name });
