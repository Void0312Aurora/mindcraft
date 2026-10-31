import { History } from './history.js';
import { Coder } from './coder.js';
import { VisionInterpreter } from './vision/vision_interpreter.js';
import { Prompter } from '../models/prompter.js';
import { initModes } from './modes.js';
import { initBot } from '../utils/mcdata.js';
import { containsCommand, commandExists, executeCommand, truncCommandMessage, isAction, blacklistCommands } from './commands/index.js';
import { ActionManager } from './action_manager.js';
import { NPCContoller } from './npc/controller.js';
import { MemoryBank } from './memory_bank.js';
import { SelfPrompter } from './self_prompter.js';
import convoManager from './conversation.js';
import { handleTranslation, handleEnglishTranslation } from '../utils/translator.js';
import { addBrowserViewer } from './vision/browser_viewer.js';
import { serverProxy, sendOutputToServer } from './mindserver_proxy.js';
import settings from './settings.js';
import { Task } from './tasks/tasks.js';
import { speak } from './speak.js';
import { log, validateNameFormat, handleDisconnection } from './connection_handler.js';
import { AgentTelemetry } from '../observability/agent_telemetry.js';
import { parseCheck } from './tasks/goal_checks.js';
import { END_GOAL_KIND, onEndGoalResolved } from './tasks/goal_vote.js';
import { describeVote } from '../mindcraft/votes.js';

// A turn that waits this long for the lock is reported (console + telemetry).
const TURN_WAIT_WARN_MS = 30000;
// How often a queued reply checks whether the turn holder has started an action.
const TURN_DIVERT_POLL_MS = 250;
// Model calls a talk-only turn may make: the reply, plus up to two queries.
const TALK_TURN_STEPS = 3;
// Commands a talk-only turn may run while an action keeps going: queries and
// conversation. Everything else moves the body or replaces the current action.
const TALK_TURN_COMMANDS = new Set(['!stop', '!startConversation', '!groupMessage', '!endConversation',
    '!rememberHere', '!lookAtPlayer', '!lookAtPosition', '!createVote', '!vote', '!closeVote', '!proposeEndGoal']);
const isTalkTurnCommand = name => !isAction(name) || TALK_TURN_COMMANDS.has(name);

export class Agent {
    async start(load_mem=false, init_message=null, count_id=0) {
        this.last_sender = null;
        this.count_id = count_id;
        this._disconnectHandled = false;

        // Initialize components
        this.actions = new ActionManager(this);
        this.prompter = new Prompter(this, settings.profile);
        this.name = (this.prompter.getName() || '').trim();
        console.log(`Initializing agent ${this.name}...`);
        
        // Validate Name Format
        // connection_handler now ensures the message has [LoginGuard] prefix
        const nameCheck = validateNameFormat(this.name);
        if (!nameCheck.success) {
            log(this.name, nameCheck.msg);
            process.exit(1);
            return;
        }
        
        this.history = new History(this);
        this.coder = new Coder(this);
        this.npc = new NPCContoller(this);
        this.memory_bank = new MemoryBank();
        this.self_prompter = new SelfPrompter(this);
        convoManager.initAgent(this);
        await this.prompter.initExamples();

        // load mem first before doing task
        let save_data = null;
        if (load_mem) {
            save_data = this.history.load();
        }
        let taskStart = null;
        if (save_data) {
            taskStart = save_data.taskStart;
        } else {
            taskStart = Date.now();
        }
        this.task = new Task(this, settings.task, taskStart);
        this.blocked_actions = settings.blocked_actions.concat(this.task.blocked_actions || []);
        blacklistCommands(this.blocked_actions);

        console.log(this.name, 'logging into minecraft...');
        this.bot = initBot(this.name);
        this.telemetry = new AgentTelemetry(this);
        this.telemetry.attach();
        
        // Connection Handler
        const onDisconnect = (event, reason) => {
            if (this._disconnectHandled) return;
            this._disconnectHandled = true;

            // Log and Analyze
            // handleDisconnection handles logging to console and server
            const { type } = handleDisconnection(this.name, reason);
     
            process.exit(1);
        };
        
        // Bind events
        this.bot.once('kicked', (reason) => onDisconnect('Kicked', reason));
        this.bot.once('end', (reason) => onDisconnect('Disconnected', reason));
        this.bot.on('error', (err) => {
            if (String(err).includes('Duplicate') || String(err).includes('ECONNREFUSED')) {
                 onDisconnect('Error', err);
            } else {
                 log(this.name, `[LoginGuard] Connection Error: ${String(err)}`);
            }
        });

        initModes(this);

        this.bot.on('login', () => {
            console.log(this.name, 'logged in!');
            serverProxy.login();
            
            // Set skin for profile, requires Fabric Tailor. (https://modrinth.com/mod/fabrictailor)
            if (this.prompter.profile.skin)
                this.bot.chat(`/skin set URL ${this.prompter.profile.skin.model} ${this.prompter.profile.skin.path}`);
            else
                this.bot.chat(`/skin clear`);
        });
		const spawnTimeoutDuration = settings.spawn_timeout;
        const spawnTimeout = setTimeout(() => {
            const msg = `Bot has not spawned after ${spawnTimeoutDuration} seconds. Exiting.`;
            log(this.name, msg);
            process.exit(1);
        }, spawnTimeoutDuration * 1000);
        this.bot.once('spawn', async () => {
            try {
                clearTimeout(spawnTimeout);
                // givePlayer tells the receiver where it dropped the items
                this.bot.notifyGive = (to, text) => convoManager.sendNotice(to, text);
                addBrowserViewer(this.bot, count_id);
                console.log('Initializing vision intepreter...');
                this.vision_interpreter = new VisionInterpreter(this, settings.allow_vision);

                // wait for a bit so stats are not undefined
                await new Promise((resolve) => setTimeout(resolve, 1000));
                
                console.log(`${this.name} spawned.`);
                this.clearBotLogs();
              
                this._setupEventHandlers(save_data, init_message);
                this.startEvents();
              
                if (!load_mem) {
                    if (settings.task) {
                        this.task.initBotTask();
                        this.task.setAgentGoal();
                    }
                } else {
                    // set the goal without initializing the rest of the task
                    if (settings.task) {
                        this.task.setAgentGoal();
                    }
                }

                await new Promise((resolve) => setTimeout(resolve, 10000));
                this.checkAllPlayersPresent();

            } catch (error) {
                console.error('Error in spawn event:', error);
                process.exit(0);
            }
        });
    }

    async _setupEventHandlers(save_data, init_message) {
        const ignore_messages = [
            "Set own game mode to",
            "Set the time to",
            "Set the difficulty to",
            "Teleported ",
            "Set the weather to",
            "Gamerule "
        ];
        
        const respondFunc = async (username, message) => {
            if (message === "") return;
            if (username === this.name) return;
            if (settings.only_chat_with.length > 0 && !settings.only_chat_with.includes(username)) return;
            try {
                if (ignore_messages.some((m) => message.startsWith(m))) return;

                this.shut_up = false;

                console.log(this.name, 'received message from', username, ':', message);

                if (convoManager.isOtherAgent(username)) {
                    console.warn('received whisper from other bot??')
                }
                else {
                    let translation = await handleEnglishTranslation(message);
                    this.handleMessage(username, translation);
                }
            } catch (error) {
                console.error('Error handling message:', error);
            }
        }

		this.respondFunc = respondFunc;

        this.bot.on('whisper', respondFunc);
        
        this.bot.on('chat', (username, message) => {
            if (serverProxy.getNumOtherAgents() > 0) return;
            // only respond to open chat messages when there are no other agents
            respondFunc(username, message);
        });

        // Set up auto-eat
        this.bot.autoEat.options = {
            priority: 'foodPoints',
            startAt: 14,
            bannedFood: ["rotten_flesh", "spider_eye", "poisonous_potato", "pufferfish", "chicken"]
        };

        if (save_data?.self_prompt) {
            if (init_message) {
                this.history.add('system', init_message);
            }
            await this.self_prompter.handleLoad(save_data.self_prompt, save_data.self_prompting_state, parseCheck(save_data.self_prompt_check), save_data.self_prompt_started_at);
        }
        if (save_data?.last_sender) {
            this.last_sender = save_data.last_sender;
            if (convoManager.otherAgentInGame(this.last_sender)) {
                const msg_package = {
                    message: `You have restarted and this message is auto-generated. Continue the conversation with me.`,
                    start: true,
                    // an id keeps this turn traceable like any delivered message
                    id: `${this.name}-restart-${Date.now().toString(36)}`
                };
                convoManager.receiveFromBot(this.last_sender, msg_package);
            }
        }
        else if (init_message) {
            await this.handleMessage('system', init_message, 2);
        }
        else {
            this.openChat("Hello world! I am "+this.name);
        }
    }

    checkAllPlayersPresent() {
        if (!this.task || !this.task.agent_names) {
          return;
        }

        const missingPlayers = this.task.agent_names.filter(name => !this.bot.players[name]);
        if (missingPlayers.length > 0) {
            console.log(`Missing players/bots: ${missingPlayers.join(', ')}`);
            this.cleanKill('Not all required players/bots are present in the world. Exiting.', 4);
        }
    }

    requestInterrupt(force = false) {
        this.bot.interrupt_code = true;
        this.bot.stopDigging();
        this.bot.collectBlock.cancelTask();
        this.bot.pathfinder.stop();
        if (force) this.bot.pathfinder.setGoal(null); // immediate, unlike stop()
        this.bot.pvp.stop();
    }

    clearBotLogs() {
        this.bot.output = '';
        this.bot.interrupt_code = false;
    }

    // Vote notices from the MindServer reach the model through the system inbox,
    // like other notices, so they wait while a body action runs. Every voter is
    // told how a vote ended; the login resend may repeat one, so each is handled once.
    onVoteCreated(vote) {
        convoManager.enqueueSystem(`${vote.creator} opened ${describeVote(vote, this.name)}\nVote once with !vote("${vote.id}", "<choice>", "<reason>"); use "abstain" if you cannot judge from where you are.`);
    }

    onVoteResolved(vote) {
        this._votesSeen ??= new Set();
        if (this._votesSeen.has(vote.id)) return;
        this._votesSeen.add(vote.id);
        const note = vote.kind === END_GOAL_KIND ? onEndGoalResolved(this, vote) : null;
        convoManager.enqueueSystem(note || `Vote resolved: ${describeVote(vote, this.name)}`);
    }

    shutUp() {
        this.shut_up = true;
        if (this.self_prompter.isActive()) {
            this.self_prompter.stop(false);
        }
        convoManager.endAllConversations();
    }

    async handleMessage(source, message, max_responses=null, context={}) {
        // One reply at a time: the self-prompt loop, conversations and system
        // events used to call the model concurrently and interleave history.
        // Two kinds of input skip the queue, as they did before the lock:
        // a player's forced command (so "!stop" always gets through), and any
        // turn while the holder is only waiting on a talk-over action (stay,
        // followPlayer, modes) that is meant to run while the agent talks.
        if (this._isForcedUserCommand(source, message) || this._turnHeldByTalkOver())
            return this._runTurn(source, message, max_responses, context);
        // Another agent's message during a body action gets a talk-only turn
        // right away: the agent answers, or queries its state, while the action
        // keeps running (async run 03: MCT_A was in an action 74% of the time,
        // and 42 messages waited a median 24 s for it to end).
        const fromAgent = !!context.fromAgent;
        if (fromAgent && this._inBodyAction())
            return this._runTalkTurn(source, message, context);
        context = { ...context, talkOnly: false };
        const previous = this._turn || Promise.resolve();
        let release;
        this._turn = new Promise(resolve => { release = resolve; });
        this._turnsWaiting = (this._turnsWaiting || 0) + 1;
        const waitStarted = Date.now();
        const watchdog = setInterval(() => {
            const waited = Math.round((Date.now() - waitStarted) / 1000);
            console.warn(`${this.name}: turn for ${source} has waited ${waited}s; held by "${this._turnHolder?.source}" (action "${this.actions.currentActionLabel}")`);
            this.telemetry?.turnWaiting(source, waited, this._turnHolder, this.actions.currentActionLabel);
        }, TURN_WAIT_WARN_MS);
        watchdog.unref?.();
        // An agent's message queued while the holder was still deciding must not
        // wait out the action the holder then starts (async run 04: MCT_A's reply
        // queued 2.7 s before collectBlocks began waited 37 s, and held up the
        // inbox behind it). It switches to a talk-only turn, or to a normal one
        // beside a talk-over action, and gives up its place in the queue.
        const outcome = await this._waitForTurn(previous, fromAgent);
        clearInterval(watchdog);
        this._turnsWaiting--;
        if (outcome !== 'lock') {
            previous.then(release); // the queue behind keeps its order
            return outcome === 'talk'
                ? this._runTalkTurn(source, message, context)
                : this._runTurn(source, message, max_responses, context);
        }
        this._turnHolder = { source, since: Date.now() };
        try {
            return await this._runTurn(source, message, max_responses, context);
        } finally {
            this._turnHolder = null;
            // Queued input gets the turn before the next self-prompt step: start
            // the drain now, so its reply is queued on the lock before this turn
            // releases. A drain retrying on its 1 s timer would come too late.
            if (convoManager.hasPendingInput()) convoManager.drainNow();
            release();
        }
    }

    async _runTurn(source, message, max_responses, context) {
        context.onTurn?.();
        return await this._handleMessage(source, message, max_responses, context);
    }

    _isForcedUserCommand(source, message) {
        const from_agent = source === 'system' || source === this.name || source === '#group' || convoManager.isOtherAgent(source);
        return !from_agent && !!message && containsCommand(message) !== null;
    }

    // The turn holder is blocked on an action the agent may talk over.
    _turnHeldByTalkOver() {
        return !!this._turnHolder && this.actions.executing && convoManager.isTalkOverAction(this.actions.currentActionLabel);
    }

    // An action that moves the body or must not be replaced is running.
    _inBodyAction() {
        return this.actions.executing && !convoManager.isTalkOverAction(this.actions.currentActionLabel);
    }

    // Wait for the turn lock. A divertable turn (another agent's message) stops
    // waiting as soon as the holder is blocked on an action: 'talk' for a body
    // action, 'talkover' for one the agent may talk over. Otherwise 'lock'.
    async _waitForTurn(previous, divertable) {
        if (!divertable) { await previous; return 'lock'; }
        let free = false;
        previous.then(() => { free = true; });
        while (!free) {
            if (this._turnHolder && this.actions.executing)
                return convoManager.isTalkOverAction(this.actions.currentActionLabel) ? 'talkover' : 'talk';
            await Promise.race([previous, new Promise(r => setTimeout(r, TURN_DIVERT_POLL_MS))]);
        }
        return 'lock';
    }

    // A talk-only turn while an action runs: one model call, then at most two
    // queries. It may speak, look things up, or use !stop to drop the action; a
    // body action it picks is not run, the model is told why, and asked again.
    // Talk-only turns run one at a time beside the turn lock, chained the same
    // way, so their model calls and history stay in order.
    async _runTalkTurn(source, message, context) {
        const previous = this._talkTurn || Promise.resolve();
        let release;
        this._talkTurn = new Promise(resolve => { release = resolve; });
        await previous;
        try {
            context.onTurn?.();
            return await this._handleMessage(source, message, TALK_TURN_STEPS, { ...context, talkOnly: true });
        } finally {
            release();
            if (convoManager.hasPendingInput()) convoManager.drainNow();
        }
    }

    // At a step boundary with other input waiting, end this turn's chain so that
    // input gets the turn. Every chain yields, not only self-prompting: in async
    // run 02 a group reply that began before MCT_C's goal ran 9 steps (32 s)
    // while two more inputs waited. A self-prompt chain resumes from its loop; a
    // reply chain hands over after the command it just ran.
    _shouldYieldTurn() {
        return this._turnsWaiting > 0 || convoManager.hasPendingInput();
    }

    async _handleMessage(source, message, max_responses=null, context={}) {
        await this.checkTaskDone();
        if (!source || !message) {
            console.warn('Received empty message from', source);
            return false;
        }

        let used_command = false;
        if (max_responses === null) {
            max_responses = settings.max_commands === -1 ? Infinity : settings.max_commands;
        }
        if (max_responses === -1) {
            max_responses = Infinity;
        }

        const self_prompt = source === 'system' || source === this.name;
        const from_other_bot = convoManager.isOtherAgent(source) || source === '#group';

        if (!self_prompt && !from_other_bot) { // from user, check for forced commands
            const user_command_name = containsCommand(message);
            if (user_command_name) {
                if (!commandExists(user_command_name)) {
                    this.routeResponse(source, `Command '${user_command_name}' does not exist.`);
                    return false;
                }
                this.routeResponse(source, `*${source} used ${user_command_name.substring(1)}*`);
                if (user_command_name === '!newAction') {
                    // all user-initiated commands are ignored by the bot except for this one
                    // add the preceding message to the history to give context for newAction
                    this.history.add(source, message);
                }
                let execute_res = await executeCommand(this, message);
                if (execute_res) 
                    this.routeResponse(source, execute_res);
                return true;
            }
        }

        if (from_other_bot)
            this.last_sender = source;

        // Now translate the message
        message = await handleEnglishTranslation(message);
        console.log('received message from', source, ':', message);

        const checkInterrupt = () => this.self_prompter.shouldInterrupt(self_prompt) || this.shut_up || convoManager.responseScheduledFor(source);
        // A chain can run for minutes. Between steps it hands the turn to waiting
        // input; a self-prompt chain is resumed by its loop afterwards.
        const yieldTurn = () => this._shouldYieldTurn();
        
        let behavior_log = this.bot.modes.flushBehaviorLog().trim();
        if (behavior_log.length > 0) {
            const MAX_LOG = 500;
            if (behavior_log.length > MAX_LOG) {
                behavior_log = '...' + behavior_log.substring(behavior_log.length - MAX_LOG);
            }
            behavior_log = 'Recent behaviors log: \n' + behavior_log;
            await this.history.add('system', behavior_log);
        }

        // Handle other user messages
        await this.history.add(source, message);
        this.history.save();

        const talk_only = !!context.talkOnly;
        const runningAction = () => this.actions.currentActionLabel.replace(/^action:/, '') || 'your current work';
        if (talk_only && this.actions.executing) {
            const where = this._speaksAloud(source)
                ? `Plain text goes to ${source} only.`
                : `Plain text is not sent to anyone; use !groupMessage to tell the team.`;
            await this.history.add('system', `You are still doing ${runningAction()}; it keeps running. If this needs no answer, respond with just a tab. ${where} You may use a query such as !inventory, but do not start another action now. To drop ${runningAction()} for something else, use !stop.`);
        }

        if (!self_prompt && this.self_prompter.isActive()) // message is from user during self-prompting
            max_responses = 1; // force only respond to this message, then let self-prompting take over
        if (talk_only) max_responses = TALK_TURN_STEPS;
        let trigger = message; // what the next model call is reacting to
        for (let i=0; i<max_responses; i++) {
            if (checkInterrupt()) break;
            // only after a command ran: a yielded chain that never used one would
            // count toward the self-prompter's three-strikes stop
            if (i > 0 && used_command && !talk_only && yieldTurn()) break;
            let history = this.history.getHistory();
            const actionEnd = i > 0 ? this.telemetry?.takeLastActionEnd() : null;
            // the first decision answering another agent is caused by the message(s) delivered
            const causes = i > 0 ? (actionEnd ? [actionEnd] : [])
                : this.telemetry ? (context.trigger_ids || []).map(id => this.telemetry.deliveredEventId(id)) : [];
            const decisionId = this.telemetry?.decisionRequested(i > 0 ? 'system' : source, trigger, {
                self_prompt,
                from_other_bot,
                follow_up: i > 0,
                ...(talk_only ? { talk_only: true } : {})
            }, causes);
            // a talk-only call runs beside the main turn's and must not cancel it
            let res = await this.prompter.promptConvo(history, { independent: talk_only });

            console.log(`${this.name} full response to ${source}: ""${res}""`);

            if (res.trim().length === 0) {
                if (decisionId) this.telemetry?.decisionCompleted(decisionId, res, null);
                console.warn('no response')
                break; // empty response ends loop
            }

            let command_name = containsCommand(res);

            if (decisionId) {
                this.telemetry?.decisionCompleted(decisionId, res, command_name || null);
                this._currentDecisionId = decisionId;
            }

            if (command_name) { // contains query or command
                res = truncCommandMessage(res); // everything after the command is ignored
                this.history.add(this.name, res);
                
                if (!commandExists(command_name)) {
                    this.history.add('system', `Command ${command_name} does not exist.`);
                    console.warn('Agent hallucinated command:', command_name)
                    trigger = `Command ${command_name} does not exist.`;
                    continue;
                }

                // A talk-only turn must not replace the running action:
                // ActionManager would stop it to start this one. Words before the
                // command still go out; the model hears why the command was held.
                // This holds even if the action has just ended, since the main
                // turn may already be running its next step.
                if (talk_only && !isTalkTurnCommand(command_name)) {
                    const pre = res.substring(0, res.indexOf(command_name)).trim();
                    if (pre.length > 0 && this._speaksAloud(source)) this.routeResponse(source, pre);
                    const note = this.actions.executing
                        ? `${command_name} was not run: you are still doing ${runningAction()}. To tell the others something, use !groupMessage or !startConversation; to switch, use !stop first.`
                        : `${command_name} was not run now; your next step comes after this reply.`;
                    this.history.add('system', note);
                    this.telemetry?.talkTurnHeld(decisionId, command_name, this.actions.currentActionLabel);
                    this._currentDecisionId = null;
                    trigger = note;
                    if (!this.actions.executing) break;
                    continue;
                }

                if (checkInterrupt()) break;
                this.self_prompter.handleUserPromptedCmd(self_prompt, isAction(command_name));

                // Toward other agents there is no command echo (async run 01: 186
                // of 252 messages were bare commands such as "!inventory"). The
                // words before the command are speech only where _speaksAloud
                // says so; otherwise they are monologue.
                const pre_message = res.substring(0, res.indexOf(command_name)).trim();
                if (this._repliesToAgents(source)) {
                    if (pre_message.length > 0) {
                        if (this._speaksAloud(source)) this.routeResponse(source, pre_message);
                        else this.telemetry?.monologue(decisionId, pre_message, this._replyTarget(source));
                    }
                }
                else if (settings.show_command_syntax === "full") {
                    this.routeResponse(source, res);
                }
                else if (settings.show_command_syntax === "shortened") {
                    // show only "used !commandname"
                    let chat_message = `*used ${command_name.substring(1)}*`;
                    if (pre_message.length > 0)
                        chat_message = `${pre_message}  ${chat_message}`;
                    this.routeResponse(source, chat_message);
                }
                else {
                    // no command at all
                    if (pre_message.trim().length > 0)
                        this.routeResponse(source, pre_message);
                }

                let execute_res = await executeCommand(this, res);
                // The decision-to-action link is only valid for this command;
                // avoid attaching a later action to an unrelated decision.
                this._currentDecisionId = null;

                console.log('Agent executed:', command_name, 'and got:', execute_res);
                used_command = true;

                if (execute_res) {
                    this.history.add('system', execute_res);
                    trigger = execute_res;
                }
                else
                    break;
            }
            else { // conversation response
                this.history.add(this.name, res);
                // to a player this is speech; to other agents it is monologue
                if (this._speaksAloud(source))
                    this.routeResponse(source, res);
                else
                    this.telemetry?.monologue(decisionId, res, this._replyTarget(source));
                this._currentDecisionId = null;
                break;
            }
            
            this.history.save();
        }

        return used_command;
    }

    // routeResponse sends a system or self-prompt reply to the last sender, but
    // only while that conversation is open; an ended one falls back to open chat
    _replyTarget(to_player) {
        const self_prompt = to_player === 'system' || to_player === this.name;
        if (!self_prompt || !this.last_sender) return to_player;
        const open = this.last_sender === '#group' || convoManager.inConversation(this.last_sender);
        return open ? this.last_sender : to_player;
    }

    _repliesToAgents(to_player) {
        const target = this._replyTarget(to_player);
        return target === '#group' || convoManager.isOtherAgent(target);
    }

    // Speech and monologue. Text the model writes is speech when it answers a
    // player (who has no commands) or answers another agent's direct message in
    // an open conversation (the upstream protocol: !startConversation opens it
    // and replies in text go to that partner). Anywhere else toward agents it is
    // monologue and stays in the model's own history: a reply to a group
    // message, or text from a goal step or system notice that would have gone to
    // the last sender. Speaking to the group takes !groupMessage. In async run
    // 05, 97 of 146 agent messages were group-routed text of this kind, and they
    // woke the others for 157 of 369 model calls.
    _speaksAloud(source) {
        if (source === '#group') return false;
        if (convoManager.isOtherAgent(source)) return convoManager.inConversation(source);
        return !this._repliesToAgents(source);
    }

    async routeResponse(to_player, message) {
        if (this.shut_up) return;
        // '\t' is the documented "nothing to say": stay silent rather than send it
        if (message.trim() === '') return;
        to_player = this._replyTarget(to_player);

        if (to_player === '#group') {
            convoManager.sendToGroup(message);
        }
        else if (convoManager.isOtherAgent(to_player) && convoManager.inConversation(to_player)) {
            // if we're in an ongoing conversation with the other bot, send the response to it
            convoManager.sendToBot(to_player, message);
        }
        else {
            // otherwise, use open chat
            this.openChat(message);
            // note that to_player could be another bot, but if we get here the conversation has ended
        }
    }

    async openChat(message) {
        let to_translate = message;
        let remaining = '';
        let command_name = containsCommand(message);
        let translate_up_to = command_name ? message.indexOf(command_name) : -1;
        if (translate_up_to != -1) { // don't translate the command
            to_translate = to_translate.substring(0, translate_up_to);
            remaining = message.substring(translate_up_to);
        }
        message = (await handleTranslation(to_translate)).trim() + " " + remaining;
        // newlines are interpreted as separate chats, which triggers spam filters. replace them with spaces
        message = message.replaceAll('\n', ' ');
        // Minecraft kicks a player for control characters in chat ("Illegal
        // characters in chat"); a model reply starting with the '\t' no-op did that.
        message = message.replace(/[\u0000-\u001f\u007f§]/g, ' ').replace(/ {2,}/g, ' ').trim();
        if (!message) return;

        if (settings.only_chat_with.length > 0) {
            for (let username of settings.only_chat_with) {
                this.bot.whisper(username, message);
            }
        }
        else {
            if (settings.speak) {
                speak(to_translate, this.prompter.profile.speak_model);
            }
            if (settings.chat_ingame) {this.bot.chat(message);}
            sendOutputToServer(this.name, message);
        }
    }

    startEvents() {
        // Custom events
        this.bot.on('time', () => {
            if (this.bot.time.timeOfDay == 0)
            this.bot.emit('sunrise');
            else if (this.bot.time.timeOfDay == 6000)
            this.bot.emit('noon');
            else if (this.bot.time.timeOfDay == 12000)
            this.bot.emit('sunset');
            else if (this.bot.time.timeOfDay == 18000)
            this.bot.emit('midnight');
        });

        let prev_health = this.bot.health;
        this.bot.lastDamageTime = 0;
        this.bot.lastDamageTaken = 0;
        this.bot.on('health', () => {
            if (this.bot.health < prev_health) {
                this.bot.lastDamageTime = Date.now();
                this.bot.lastDamageTaken = prev_health - this.bot.health;
            }
            prev_health = this.bot.health;
        });
        // Logging callbacks
        this.bot.on('error' , (err) => {
            console.error('Error event!', err);
        });
        // Use connection handler for runtime disconnects
        this.bot.on('end', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('death', () => {
            this.actions.cancelResume();
            this.actions.stop();
        });
        this.bot.on('kicked', (reason) => {
            if (!this._disconnectHandled) {
                const { msg } = handleDisconnection(this.name, reason);
                this.cleanKill(msg);
            }
        });
        this.bot.on('messagestr', async (message, _, jsonMsg) => {
            if (jsonMsg.translate && jsonMsg.translate.startsWith('death') && message.startsWith(this.name)) {
                console.log('Agent died: ', message);
                let death_pos = this.bot.entity.position;
                this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
                let death_pos_text = null;
                if (death_pos) {
                    death_pos_text = `x: ${death_pos.x.toFixed(2)}, y: ${death_pos.y.toFixed(2)}, z: ${death_pos.z.toFixed(2)}`;
                }
                let dimention = this.bot.game.dimension;
                this.handleMessage('system', `You died at position ${death_pos_text || "unknown"} in the ${dimention} dimension with the final message: '${message}'. Your place of death is saved as 'last_death_position' if you want to return. Previous actions were stopped and you have respawned.`);
            }
        });
        this.bot.on('idle', () => {
            this.bot.clearControlStates();
            this.bot.pathfinder.stop(); // clear any lingering pathfinder
            this.bot.modes.unPauseAll();
            setTimeout(() => {
                if (this.isIdle()) {
                    this.actions.resumeAction();
                }
            }, 1000);
        });

        // Init NPC controller
        this.npc.init();

        // This update loop ensures that each update() is called one at a time, even if it takes longer than the interval
        const INTERVAL = 300;
        let last = Date.now();
        setTimeout(async () => {
            while (true) {
                let start = Date.now();
                await this.update(start - last);
                let remaining = INTERVAL - (Date.now() - start);
                if (remaining > 0) {
                    await new Promise((resolve) => setTimeout(resolve, remaining));
                }
                last = start;
            }
        }, INTERVAL);

        this.bot.emit('idle');
    }

    async update(delta) {
        await this.bot.modes.update();
        this.self_prompter.update(delta);
        await this.checkTaskDone();
    }

    isIdle() {
        return !this.actions.executing;
    }
    

    cleanKill(msg='Killing agent process...', code=1) {
        if (this._killing) return; // already exiting (two timers can fire in the wait below)
        this._killing = true;
        this.history.add('system', msg);
        // the reason was only in the bot's history file; async run 13 lost three
        // kills from the record. The socket write is queued before exit and
        // flushed by the short wait.
        this.telemetry?.emit('agent.killed', { reason: msg, code });
        this.bot.chat(code > 1 ? 'Restarting.': 'Exiting.');
        this.history.save();
        setTimeout(() => process.exit(code), 300);
    }
    async checkTaskDone() {
        if (this.task.data) {
            let res = this.task.isDone();
            if (res) {
                await this.history.add('system', `Task ended with score : ${res.score}`);
                await this.history.save();
                // await new Promise(resolve => setTimeout(resolve, 3000)); // Wait 3 second for save to complete
                console.log('Task finished:', res.message);
                this.killAll();
            }
        }
    }

    killAll() {
        serverProxy.shutdown();
    }
}
