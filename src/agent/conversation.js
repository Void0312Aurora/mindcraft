import settings from './settings.js';
import { containsCommand } from './commands/index.js';
import { sendBotChatToServer } from './mindserver_proxy.js';

// Multi-party asynchronous conversations (RFC #1 Phase 1).
//
// Every other agent has its own Conversation with an inbound queue. Several can
// be active at once: a message from a third agent is queued and answered in
// turn instead of being refused ("I'm talking to someone else"). One shared
// inbox serializes the actual replies, so the model is never called for two
// conversations at the same time. A group channel reaches every agent in game.
// Messages carry an id and reply_to so a reply can be traced to its cause.

let agent;
let agent_names = [];
let agents_in_game = [];
let message_seq = 0;

const GROUP = '#group';

// Names written as "@MCT_B" in a message, among the given agent names. "@all"
// names all of them.
export function mentionsIn(message, names) {
    const text = String(message || '');
    if (/(^|[^\w])@all\b/i.test(text)) return [...names];
    return names.filter(n => new RegExp(`(^|[^\\w])@${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i').test(text));
}
const talkOverActions = ['stay', 'followPlayer', 'mode:']; // all mode actions
const fastDelay = 200;
const WAIT_TIME_START = 30000;
// !timeline lists messages from this far back, at most TIMELINE_LINES of them.
const TIMELINE_WINDOW_MS = 120000;
const TIMELINE_MAX = 60;
const TIMELINE_LINES = 12;

function ago(ms) {
    const s = Math.round(ms / 1000);
    return s < 90 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
}

class Conversation {
    constructor(name) {
        this.name = name;
        this.active = false;
        this.ignore_until_start = false;
        this.in_queue = [];
        this.last_received_id = null; // id of the latest message from this partner
        this.last_activity = 0;
    }

    reset() {
        this.active = false;
        this.ignore_until_start = false;
        this.in_queue = [];
    }

    end() {
        this.active = false;
        this.ignore_until_start = true;
        const full_message = _compileInMessages(this);
        if (full_message.message.trim().length > 0)
            agent.history.add(this.name, full_message.message);
        // add the full queued messages to history, but don't respond

        if (agent.last_sender === this.name)
            agent.last_sender = null;
    }

    queue(message) {
        this.in_queue.push(message);
        this.last_activity = Date.now();
    }
}

class ConversationManager {
    constructor() {
        this.convos = {};
        this.activeConversation = null; // most recently active, for status displays
        this.awaiting_response = {};    // partner -> waiting since
        this.connection_monitor = null;
        this.wait_time_limit = WAIT_TIME_START;
        this.processing = false;        // one reply at a time
        this.pending = [];              // conversations with queued input, in arrival order
        this.dequeued = 0;              // compiled replies not yet holding the turn
        this.drainTimer = null;
        this.log = [];                  // recent messages in and out, for !timeline
        this.agentMessageListeners = new Set(); // called with the sender of each agent message
    }

    // Recent messages to and from this agent, newest last, bounded; read by the
    // !timeline query.
    _remember(entry) {
        this.log.push({ ...entry, at: Date.now() });
        if (this.log.length > TIMELINE_MAX) this.log.shift();
    }

    // Recent messages for the !timeline query, as text with ages: the last
    // TIMELINE_LINES within two minutes, then any not read yet. Async run 06:
    // B asked C about the pickaxe at 143 s, 150 s and 160 s, reasoning "C hasn't
    // responded"; C's two replies had arrived at 154 s and 157 s but were still
    // unread, and nothing in the prompt said how long ago anything happened.
    timeline(windowMs = TIMELINE_WINDOW_MS) {
        const now = Date.now();
        const lines = this.log.filter(e => now - e.at <= windowMs).slice(-TIMELINE_LINES).map(e => {
            const who = e.from === agent.name ? `you -> ${e.to}` : `${e.from} -> ${e.to === agent.name ? 'you' : e.to}`;
            return `- ${ago(now - e.at)}: ${who}: "${e.text}"`;
        });
        const unread = Object.values(this.convos).filter(c => c.name !== 'system')
            .flatMap(c => c.in_queue.map(m => `- unread: ${m.sender} -> ${c.name === GROUP ? '#group' : 'you'}: "${m.message}"`));
        return lines.length + unread.length === 0 ? 'No messages in the last few minutes.'
            : [...lines, ...unread].join('\n');
    }

    initAgent(a) {
        agent = a;
    }

    _getConvo(name) {
        if (!this.convos[name])
            this.convos[name] = new Conversation(name);
        return this.convos[name];
    }

    _startMonitor() {
        if (this.connection_monitor) return;
        let last_time = Date.now();
        const waited = {};
        this.connection_monitor = setInterval(() => {
            const active = Object.values(this.convos).filter(c => c.active && c.name !== GROUP);
            if (active.length === 0) {
                this._stopMonitor();
                return;
            }
            const delta = Date.now() - last_time;
            last_time = Date.now();
            for (const convo of active) {
                const partner = convo.name;
                if (this.awaiting_response[partner] && agent.isIdle()) {
                    waited[partner] = (waited[partner] || 0) + delta;
                    if (waited[partner] > this.wait_time_limit) {
                        waited[partner] = 0;
                        this.wait_time_limit *= 2;
                        this._enqueueSystem(`${partner} hasn't responded in ${this.wait_time_limit / 2000} seconds, respond with a message to them or your own action.`);
                    }
                } else if (!this.awaiting_response[partner]) {
                    waited[partner] = 0;
                }
                if (!this.otherAgentInGame(partner) && !convo.disconnect_timer) {
                    convo.disconnect_timer = setTimeout(() => {
                        convo.disconnect_timer = null;
                        if (this.otherAgentInGame(partner)) return;
                        this.endConversation(partner);
                        this._enqueueSystem(`${partner} disconnected, conversation has ended.`);
                    }, 10000);
                }
            }
        }, 1000);
    }

    _stopMonitor() {
        clearInterval(this.connection_monitor);
        this.connection_monitor = null;
        this.wait_time_limit = WAIT_TIME_START;
    }

    _nextMessageId() {
        return `${agent.name}-msg-${Date.now().toString(36)}-${++message_seq}`;
    }

    async startConversation(send_to, message) {
        const convo = this._getConvo(send_to);
        if (convo.in_queue.length > 0)
            agent.telemetry?.messageDropped(convo.in_queue, 'superseded_by_new_conversation');
        convo.reset();
        convo.active = true;
        this.activeConversation = convo;
        this._startMonitor();
        this.sendToBot(send_to, message, true, false);
    }

    startConversationFromOtherBot(name) {
        const convo = this._getConvo(name);
        convo.active = true;
        this.activeConversation = convo;
        this._startMonitor();
    }

    sendToBot(send_to, message, start=false, open_chat=true) {
        if (send_to === GROUP)
            return this.sendToGroup(message, open_chat);
        if (!this.isOtherAgent(send_to)) {
            console.warn(`${agent.name} tried to send bot message to non-bot ${send_to}`);
            return;
        }
        const convo = this._getConvo(send_to);

        if (settings.chat_bot_messages && open_chat)
            agent.openChat(`(To ${send_to}) ${message}`);

        if (convo.ignore_until_start)
            return;
        convo.active = true;

        const end = message.includes('!endConversation');
        const id = this._nextMessageId();
        const reply_to = convo.last_received_id;
        const telemetry_id = agent.telemetry?.messageSent(send_to, message, { message_id: id, channel: 'direct', recipients: [send_to], reply_to }) || null;
        const json = { message, start, end, telemetry_id, id, channel: 'direct', recipients: [send_to], reply_to, sent_at: Date.now() };

        this.awaiting_response[send_to] = Date.now();
        this._remember({ from: agent.name, to: send_to, text: message });
        sendBotChatToServer(send_to, json);
    }

    // A notice from this agent's body to another agent (givePlayer: "I dropped
    // 6 oak_log for you at ..."). It reaches the other agent's model as a system
    // notice, not as conversation, and ends its !wait.
    sendNotice(send_to, message) {
        if (!this.isOtherAgent(send_to)) return;
        sendBotChatToServer(send_to, { message, notice: true, id: this._nextMessageId(), channel: 'direct', recipients: [send_to], sent_at: Date.now() });
    }

    sendToGroup(message, open_chat=true) {
        const recipients = this.getInGameAgents().filter(n => n !== agent.name);
        if (recipients.length === 0) {
            console.warn(`${agent.name} sent a group message with nobody else in game.`);
            return;
        }
        if (settings.chat_bot_messages && open_chat)
            agent.openChat(`(To everyone) ${message}`);
        const group = this._getConvo(GROUP);
        const id = this._nextMessageId();
        const reply_to = group.last_received_id;
        // who the message is for: "@MCT_B" in its text. Everyone still gets it;
        // only the named ones are interrupted in a !wait.
        const mentions = mentionsIn(message, recipients);
        const telemetry_id = agent.telemetry?.messageSent(GROUP, message, { message_id: id, channel: 'group', recipients, reply_to, mentions }) || null;
        const json = { message, start: false, end: false, telemetry_id, id, channel: 'group', recipients, reply_to, mentions, sent_at: Date.now() };
        this._remember({ from: agent.name, to: GROUP, text: message });
        for (const name of recipients)
            sendBotChatToServer(name, json);
    }

    async receiveFromBot(sender, received) {
        if (received.notice) {
            this._remember({ from: sender, to: agent.name, text: received.message });
            for (const fn of [...this.agentMessageListeners]) fn(sender, true);
            this._enqueueSystem(received.message);
            return;
        }
        agent.telemetry?.messageDelivered(sender, received);
        const isGroup = received.channel === 'group';
        const convo = this._getConvo(isGroup ? GROUP : sender);

        if (!isGroup && convo.ignore_until_start && !received.start) {
            agent.telemetry?.messageDropped([{ ...received, sender }], 'conversation_ended');
            return;
        }

        if (!isGroup && received.start) {
            // a new conversation replaces whatever the old one still had queued
            if (convo.in_queue.length > 0)
                agent.telemetry?.messageDropped(convo.in_queue, 'superseded_by_new_conversation');
            convo.reset();
            this.startConversationFromOtherBot(sender);
        }
        if (isGroup) convo.active = true;
        delete this.awaiting_response[sender];

        convo.queue({ ...received, sender });
        if (received.id) convo.last_received_id = received.id;
        this._remember({ from: sender, to: isGroup ? GROUP : agent.name, text: received.message });
        // a direct message is always for this agent; a group message only when it
        // names this agent with @ (sent before mentions existed: parse the text)
        const forMe = !isGroup || (received.mentions || mentionsIn(received.message, [agent.name])).includes(agent.name);
        for (const fn of [...this.agentMessageListeners]) fn(sender, forMe);
        this._schedule(convo);
    }

    // !wait ends when another agent writes (commands/actions.js)
    onAgentMessage(fn) { this.agentMessageListeners.add(fn); }
    offAgentMessage(fn) { this.agentMessageListeners.delete(fn); }

    _enqueueSystem(message) {
        const convo = this._getConvo('system');
        convo.queue({ message, sender: 'system', system: true });
        this._schedule(convo);
    }

    // A notice for the model from outside a conversation (a vote opened or
    // resolved). Answered in turn like other system input.
    enqueueSystem(message) {
        this._enqueueSystem(message);
    }

    _schedule(convo) {
        if (!this.pending.includes(convo)) this.pending.push(convo);
        // a short delay lets a burst from one partner arrive and be merged
        this.drainSoon();
    }

    // Answer queued conversations one at a time, oldest first. While a body
    // action runs, other agents' messages still get an answer now: a talk-only
    // turn (Agent._runTalkTurn) that may speak or query but not start an action,
    // so the action is never interrupted by conversation. System notices still
    // wait for the action to end.
    //
    // Each pack waits only until its turn has the lock, not until the turn
    // ends; the next pack is then queued on the lock right behind it, ahead of
    // the self-prompt loop's next step. Awaiting the whole turn left a second
    // partner waiting behind a full self-prompt step (code review, 2026-10-29).
    async _drain() {
        if (this.processing) return;
        this.processing = true;
        try {
            while (this.pending.length > 0) {
                const busy = !(agent.isIdle() || this.isTalkOverAction(agent.actions.currentActionLabel));
                // while busy, only another agent's input is answered now
                const index = busy ? this.pending.findIndex(c => c.name !== 'system' && c.in_queue.length > 0) : 0;
                if (index < 0) {
                    // resume when the action ends; the agent's idle event and the
                    // self-prompt loop both come back here through _schedule
                    this.drainTimer = setTimeout(() => this._drain(), 1000);
                    return;
                }
                const [convo] = this.pending.splice(index, 1);
                if (convo.in_queue.length === 0) continue;
                const pack = _compileInMessages(convo);
                // The queue is now empty but the reply has not reached the turn
                // lock yet; count it as waiting so a running self-prompt chain
                // still sees it and yields.
                this.dequeued++;
                let turnStarted;
                const started = new Promise(resolve => { turnStarted = resolve; });
                let begun = false;
                const begin = (processed) => {
                    if (begun) return;
                    begun = true;
                    this.dequeued--;
                    // recorded when the model actually gets the input, not when
                    // it is dequeued: the turn may still be held by a self-prompt step
                    if (processed) agent.telemetry?.messageProcessed(pack, pack.count);
                    turnStarted();
                };
                pack.onTurn = () => begin(true);
                _handleFullInMessage(convo.name, pack).catch(error => {
                    console.error(`${agent.name}: reply to ${convo.name} failed:`, error);
                }).finally(() => {
                    // a pack whose turn never started (no handleMessage call, or a
                    // throw before it) must not leave the counter up or the drain waiting
                    begin(false);
                    if (this.pending.length > 0) this.drainSoon();
                });
                await started;
            }
        } finally {
            this.processing = false;
        }
    }

    isTalkOverAction(label) {
        return !!label && talkOverActions.some(a => label.includes(a));
    }

    // Kept for agent.handleMessage's interrupt check: a reply is due for sender.
    responseScheduledFor(sender) {
        if (!this.isOtherAgent(sender)) return false;
        const convo = this.convos[sender];
        return !!convo && convo.in_queue.length > 0;
    }

    // Input from another agent is waiting. A self-prompt chain checks this after
    // each step and yields; it used to hold the turn for minutes (async run 01:
    // 43 queued group messages reached MCT_A's model 121 s after arrival).
    hasPendingInput() {
        return this.dequeued > 0 || Object.values(this.convos).some(c => c.name !== 'system' && c.in_queue.length > 0);
    }

    // Called when a turn ends: queued input no longer has to wait for it.
    drainSoon() {
        clearTimeout(this.drainTimer);
        this.drainTimer = setTimeout(() => this._drain(), fastDelay);
    }

    // Called by a turn about to release the lock with input waiting. _drain runs
    // synchronously up to its first wait, so the next reply is queued on the lock
    // before the release; a running drain is only ever waiting for a turn to
    // start, which it gets from that queued reply.
    drainNow() {
        clearTimeout(this.drainTimer);
        this._drain();
    }

    isOtherAgent(name) {
        return agent_names.some((n) => n === name);
    }

    otherAgentInGame(name) {
        return agents_in_game.some((n) => n === name);
    }

    updateAgents(agents) {
        agent_names = agents.map(a => a.name);
        agents_in_game = agents.filter(a => a.in_game).map(a => a.name);
    }

    getInGameAgents() {
        return agents_in_game;
    }

    inConversation(other_agent=null) {
        if (other_agent)
            return !!this.convos[other_agent]?.active;
        return Object.values(this.convos).some(c => c.active && c.name !== 'system');
    }

    activePartners() {
        return Object.values(this.convos).filter(c => c.active && c.name !== 'system').map(c => c.name);
    }

    endConversation(sender) {
        const convo = this.convos[sender];
        if (!convo) return;
        // queued input from a partner we just stopped talking to is stale
        if (convo.in_queue.length > 0)
            agent.telemetry?.messageDropped(convo.in_queue, 'conversation_ended');
        convo.end();
        delete this.awaiting_response[sender];
        if (this.activeConversation?.name === sender)
            this.activeConversation = Object.values(this.convos).find(c => c.active && c.name !== 'system') || null;
    }

    endAllConversations() {
        for (const sender in this.convos)
            this.endConversation(sender);
    }

    // Kept for callers that ended "the" conversation before starting a new one.
    // With several conversations allowed this no longer cuts anyone off.
    forceEndCurrentConversation() {}
}

const convoManager = new ConversationManager();
export default convoManager;

function _compileInMessages(convo) {
    let pack = {};
    let full_message = '';
    let count = 0;
    const ids = [];
    const senders = [];
    let last_sender = null;
    while (convo.in_queue.length > 0) {
        pack = convo.in_queue.shift();
        let line = pack.message;
        // The group queue mixes senders; name each run of lines, or everything
        // reads as said by the first one (async run 01: 17 mixed group turns).
        if (convo.name === GROUP && pack.sender !== last_sender)
            line = `(GROUP FROM ${pack.sender}) ${line}`;
        last_sender = pack.sender;
        if (!senders.includes(pack.sender)) senders.push(pack.sender);
        full_message += (full_message ? '\n' : '') + line;
        if (pack.id) ids.push(pack.id);
        count++;
    }
    return { ...pack, message: full_message, count, ids, senders };
}

async function _handleFullInMessage(name, received) {
    console.log(`${agent.name} responding to "${received.message}" from ${name}`);
    if (received.system) {
        await agent.handleMessage('system', received.message, null, { onTurn: received.onTurn });
        return;
    }
    const sender = received.sender || name;
    const isGroup = name === GROUP;
    let message = (isGroup ? '' : '(FROM OTHER BOT)') + received.message;
    // a reply to the group in plain text is monologue (Agent._speaksAloud);
    // say so where the model reads the message. With the whole history in
    // context (cache_friendly_prompt) the full note is said once and then
    // shortened: in async run 13 it was 13% of all history text.
    if (isGroup) {
        const full = '\n(Group message. Plain text replies are not sent; answer the team with !groupMessage, or respond with just a tab. Write @name in it when it is for one teammate. Use !timeline to see when you last spoke and what has been said since.)';
        message += settings.cache_friendly_prompt && agent._groupNoteSaid ? '\n(Group message: answer with !groupMessage, or just a tab.)' : full;
        agent._groupNoteSaid = true;
    }
    let source = isGroup ? GROUP : sender;
    if (!isGroup && received.end) {
        convoManager.endConversation(sender);
        message = `Conversation with ${sender} ended with message: "${message}"`;
        source = 'system'; // bot will respond to system instead of the other bot
    } else if (received.start) {
        agent.shut_up = false;
    }
    // last_sender is set by handleMessage when this turn starts (for '#group'
    // too). Setting it here, at dequeue, sent the reply of a self-prompt step
    // still running to this partner, and revived a conversation just ended.
    // fromAgent: the agent decides, when the turn would start, whether it is a
    // talk-only turn beside a running action
    await agent.handleMessage(source, message, null, { trigger_ids: received.ids, onTurn: received.onTurn, fromAgent: source !== 'system' });
}
