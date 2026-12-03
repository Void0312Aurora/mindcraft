import { sendTelemetry, startCoordinationAction, heartbeatCoordinationAction, finishCoordinationAction } from '../agent/mindserver_proxy.js';
import { getHeapStatistics } from 'node:v8';

const telemetryEnabled = () => globalThis.process?.env?.MCT_TELEMETRY === '1';
const textEnabled = () => globalThis.process?.env?.MCT_TELEMETRY_TEXT === '1';
const SAMPLE_INTERVAL_MS = 1000;
const MEMORY_INTERVAL_MS = 10000;
const MAX_PATH_POINTS = 256;

function positionOf(value) {
    if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y) || !Number.isFinite(value.z))
        return null;
    return { x: Number(value.x.toFixed(2)), y: Number(value.y.toFixed(2)), z: Number(value.z.toFixed(2)) };
}

function routePoint(value) {
    const point = positionOf(value);
    if (!point) return null;
    const break_count = Array.isArray(value.toBreak) ? value.toBreak.length : 0;
    const place_count = Array.isArray(value.toPlace) ? value.toPlace.length : 0;
    const jump = value.jump === true;
    if (!break_count && !place_count && !jump) return point;
    return { ...point, break_count, place_count, jump };
}

function goalSummary(goal) {
    if (!goal) return null;
    const result = { type: goal.constructor?.name || 'Goal' };
    for (const key of ['x', 'y', 'z', 'range', 'rangeSq', 'distance']) {
        if (Number.isFinite(goal[key])) result[key] = goal[key];
    }
    if (goal.mode) result.mode = goal.mode;
    if (goal.entity?.username) result.entity = goal.entity.username;
    return result;
}

function textPayload(value) {
    return textEnabled() ? { text: String(value ?? '') } : { text_recorded: false };
}

export class AgentTelemetry {
    constructor(agent) {
        this.agent = agent;
        // Mindcraft restarts a crashed agent as a new process within the same
        // run; a per-process prefix keeps "<agent>-decision-1" from repeating.
        this.idPrefix = `${agent.name}-${Date.now().toString(36)}`;
        this.sequence = 0;
        this.decisionSequence = 0;
        this.actionSequence = 0;
        this.messageSequence = 0;
        this.goalSequence = 0;
        this.pathSequence = 0;
        this.goalId = null;
        this.pathId = null;
        this.activeActionId = null;
        this.coordinationBindings = new Map();
        this.coordinationStarts = new Map();
        this.coordinationHeartbeatMs = 10_000;
        this.lastPathSignature = null;
        this.sampleTimer = null;
        this.lastSample = null;
        this.lastMemoryEmitAt = 0;
        this.pendingSegmentBreak = false;
        this.attached = false;
    }

    emit(kind, payload = {}, fields = {}) {
        if (!telemetryEnabled()) return;
        const bot = this.agent.bot;

        sendTelemetry({
            id: fields.id || null,
            schema_version: 'mct-observation/v1',
            kind,
            source: fields.source || 'mindcraft',
            agent_id: this.agent.name,
            entity_id: bot?.username || this.agent.name,
            dimension: bot?.game?.dimension || null,
            world_tick: Number.isFinite(bot?.time?.age) ? bot.time.age : null,
            action_id: fields.action_id ?? this.activeActionId,
            goal_id: fields.goal_id || this.goalId,
            path_id: fields.path_id || this.pathId,
            parent_ids: fields.parent_ids || [],
            origin: fields.origin || 'controller',
            payload
        });
    }

    attach() {
        if (this.attached || !this.agent.bot || !telemetryEnabled()) return;
        this.attached = true;
        const bot = this.agent.bot;

        this.navigationListener = record => {
            this.emit(`navigation.${record.phase}`, record, { source: 'mindcraft-navigation', origin: 'controller' });
        };
        bot.on('mct_navigation', this.navigationListener);

        bot.on('goal_updated', (goal, dynamic) => {
            if (!goal) return; // Clearing navigation is not a new spatial goal.
            this.goalId = `${this.idPrefix}-goal-${++this.goalSequence}`;
            this.pathId = `${this.idPrefix}-path-${++this.pathSequence}`;
            this.emit('navigation.goal_set', { goal: goalSummary(goal), dynamic }, {
                source: 'mineflayer-pathfinder', origin: 'controller', goal_id: this.goalId,
                id: `${this.goalId}:set`,
                parent_ids: this.activeActionId ? [`${this.activeActionId}:started`] : []
            });
        });
        bot.on('path_update', result => {
            const path = Array.isArray(result?.path) ? result.path : [];
            this.lastSearch = {
                status: result?.status || 'unknown',
                visited_nodes: Number.isFinite(result?.visitedNodes) ? result.visitedNodes : null,
                generated_nodes: Number.isFinite(result?.generatedNodes) ? result.generatedNodes : null,
                search_time_ms: Number.isFinite(result?.time) ? result.time : null,
                route_points: path.length,
            };
            const route = path.slice(0, MAX_PATH_POINTS).map(routePoint).filter(Boolean);
            const action_node = route.find(node => node.break_count || node.place_count || node.jump) || null;
            const signature = JSON.stringify({
                status: result?.status || 'unknown',
                length: path.length,
                first: route[0] || null,
                last: route.at(-1) || null
            });
            const now = Date.now();
            if (now - this.lastPathEmitAt < 200 && signature === this.lastPathSignature) return;
            if (now - this.lastPathEmitAt < 200 && result?.status !== 'success'
                && result?.status !== 'noPath' && result?.status !== 'timeout') return;
            this.lastPathEmitAt = now;
            this.lastPathSignature = signature;
            this.emit('navigation.path_update', {
                ...this.lastSearch,
                status: result?.status || 'unknown',
                cost: Number.isFinite(result?.cost) ? result.cost : null,
                time: Number.isFinite(result?.time) ? result.time : null,
                route,
                action_node,
                truncated: path.length > MAX_PATH_POINTS
            }, { source: 'mineflayer-pathfinder', origin: 'controller',
                parent_ids: this.goalId ? [`${this.goalId}:set`] : [] });
        });
        bot.on('path_reset', reason => {
            this.emit('navigation.path_reset', { reason }, {
                source: 'mineflayer-pathfinder', origin: 'controller'
            });
        });
        bot.on('goal_reached', goal => {
            this.emit('navigation.goal_reached', { goal: goalSummary(goal) }, {
                source: 'mineflayer-pathfinder', origin: 'controller',
                parent_ids: this.goalId ? [`${this.goalId}:set`] : []
            });
        });
        bot.on('path_stop', () => {
            this.emit('navigation.path_stopped', {}, {
                source: 'mineflayer-pathfinder', origin: 'controller'
            });
        });
        // Mindcraft's own sunrise/noon/... events only fire on an exact tick,
        // but time packets arrive every ~20 ticks, so a running clock almost
        // never hits them. Detect crossings of each boundary instead.
        const BOUNDARIES = [[0, 'sunrise'], [6000, 'noon'], [12000, 'sunset'], [18000, 'midnight']];
        bot.on('time', () => {
            const time = bot.time?.time;
            if (!Number.isFinite(time)) return;
            const previous = this.lastClock;
            this.lastClock = time;
            if (!Number.isFinite(previous) || time <= previous) {
                // First sample, frozen clock or /time set backwards: only an exact boundary counts.
                const exact = BOUNDARIES.find(([tick]) => tick === bot.time.timeOfDay);
                if (exact) this.timeBoundary(exact[1], bot.time.day);
                return;
            }
            for (let day = Math.floor(previous / 24000); day <= Math.floor(time / 24000); day++) {
                for (const [tick, event] of BOUNDARIES) {
                    const at = day * 24000 + tick;
                    if (at > previous && at <= time) this.timeBoundary(event, day);
                }
            }
        });
        bot.on('death', () => {
            this.pendingSegmentBreak = true;
            this.emit('world.death', {}, { source: 'minecraft', origin: 'minecraft' });
        });
        bot.on('autoeat_started', food => this.emit('world.food_started', {
            item: food?.name || null
        }, { source: 'mineflayer-auto-eat', origin: 'controller' }));
        bot.on('autoeat_finished', food => this.emit('world.food_finished', {
            item: food?.name || null
        }, { source: 'mineflayer-auto-eat', origin: 'controller' }));
        bot.on('autoeat_error', error => this.emit('world.food_failed', {
            error: String(error?.message || error)
        }, { source: 'mineflayer-auto-eat', origin: 'controller' }));

        this.sampleTimer = setInterval(() => this.samplePosition(), SAMPLE_INTERVAL_MS);
        this.sampleTimer.unref?.();
        const clear = () => this.detach();
        bot.once('end', clear);
        bot.once('kicked', clear);
    }

    detach() {
        if (this.sampleTimer) clearInterval(this.sampleTimer);
        this.sampleTimer = null;
        if (this.navigationListener) this.agent.bot?.removeListener('mct_navigation', this.navigationListener);
        this.navigationListener = null;
    }

    timeBoundary(event, day) {
        // A frozen clock repeats the same boundary on every packet; record it once per day.
        if (this.lastTimeBoundary?.event === event && this.lastTimeBoundary.day === day) return;
        this.lastTimeBoundary = { event, day };
        this.emit('world.time_boundary', { event, day }, { source: 'minecraft', origin: 'minecraft' });
    }

    samplePosition() {
        const bot = this.agent.bot;
        const now = Date.now();
        if (now - this.lastMemoryEmitAt >= MEMORY_INTERVAL_MS) {
            this.lastMemoryEmitAt = now;
            const memory = globalThis.process?.memoryUsage?.();
            if (memory) this.emit('runtime.memory', {
                rss_bytes: memory.rss,
                heap_total_bytes: memory.heapTotal,
                heap_used_bytes: memory.heapUsed,
                external_bytes: memory.external,
                array_buffers_bytes: memory.arrayBuffers,
                pid: globalThis.process.pid,
                uptime_seconds: globalThis.process.uptime(),
                heap_limit_bytes: getHeapStatistics().heap_size_limit,
                history_turns: this.agent.history?.turns?.length ?? null,
                history_chars: this.agent.history?.turns?.reduce((sum, turn) => sum + (turn.content?.length || 0), 0) ?? null,
                history_budget_tokens: this.agent.history?.budget_tokens ?? null,
                bot_output_chars: bot?.output?.length ?? null,
                known_entities: bot?.entities ? Object.keys(bot.entities).length : null,
                loaded_columns: typeof bot?.world?.getColumns === 'function' ? bot.world.getColumns().length : null,
                navigation_listeners: typeof bot?.listenerCount === 'function'
                    ? Object.fromEntries(['path_update', 'goal_reached', 'path_stop', 'collectBlock_finished'].map(event => [event, bot.listenerCount(event)])) : null,
                last_search: this.lastSearch || null,
            }, { source: 'node', origin: 'runtime' });
        }
        const position = positionOf(bot?.entity?.position);
        if (!position) return;
        const previous = this.lastSample;
        const dimension = bot?.game?.dimension || null;
        const distance = previous ? Math.hypot(position.x - previous.x, position.y - previous.y, position.z - previous.z) : 0;
        const segmentBreak = !!previous && (this.pendingSegmentBreak || previous.dimension !== dimension || distance >= 32);
        const moved = !previous || Math.hypot(position.x - previous.x, position.y - previous.y, position.z - previous.z) >= 1;
        if (!moved && previous?.health === bot.health && previous?.hunger === bot.food) return;
        this.lastSample = { ...position, health: bot.health, hunger: bot.food, dimension };
        this.pendingSegmentBreak = false;
        this.emit('agent.position_sample', {
            position,
            health: Number.isFinite(bot.health) ? Math.round(bot.health) : null,
            hunger: Number.isFinite(bot.food) ? Math.round(bot.food) : null,
            action: this.agent.actions?.currentActionLabel || null,
            segment_break: segmentBreak
        }, { source: 'minecraft', origin: 'minecraft' });
    }

    stateSnapshot() {
        const bot = this.agent.bot;
        return {
            position: positionOf(bot?.entity?.position),
            dimension: bot?.game?.dimension || null,
            health: Number.isFinite(bot?.health) ? Math.round(bot.health) : null,
            hunger: Number.isFinite(bot?.food) ? Math.round(bot.food) : null,
            time_of_day: Number.isFinite(bot?.time?.timeOfDay) ? bot.time.timeOfDay : null,
            action: this.agent.actions?.currentActionLabel || null
        };
    }

    decisionRequested(source, message, state = {}, parentIds = []) {
        const decisionId = `${this.idPrefix}-decision-${++this.decisionSequence}`;
        this.emit('decision.requested', {
            decision_id: decisionId,
            source,
            ...textPayload(message),
            state: { ...this.stateSnapshot(), ...state }
        }, { source: 'mindcraft', origin: 'controller', id: `${decisionId}:requested`, parent_ids: parentIds });
        return decisionId;
    }

    decisionCompleted(decisionId, response, command = null) {
        this.emit('decision.completed', {
            decision_id: decisionId,
            ...textPayload(response),
            command
        }, {
            source: 'mindcraft', origin: 'model_report', id: `${decisionId}:completed`,
            parent_ids: [`${decisionId}:requested`]
        });
        return decisionId;
    }

    _coordinationEnabled() {
        return globalThis.process?.env?.MCT_COORDINATION !== '0';
    }

    _startCoordinationAction(actionId, label) {
        if (!this._coordinationEnabled()) return Promise.resolve(null);
        const pending = Promise.resolve(startCoordinationAction({ action_id: actionId, actionId, label }))
            .then(response => {
                const result = response?.result;
                const task = result?.matched && result.task;
                if (!task?.lease) return response;
                const binding = {
                    taskId: task.id,
                    leaseId: task.lease.id,
                    revision: task.revision,
                    actionId,
                    heartbeatTimer: null,
                };
                binding.heartbeatTimer = setInterval(() => {
                    heartbeatCoordinationAction({ action_id: actionId, actionId }).catch(() => {});
                }, this.coordinationHeartbeatMs);
                binding.heartbeatTimer.unref?.();
                this.coordinationBindings.set(actionId, binding);
                return response;
            })
            .catch(() => null);
        this.coordinationStarts.set(actionId, pending);
        return pending;
    }

    _finishCoordinationAction(actionId, result) {
        if (!this._coordinationEnabled() || !actionId) return;
        const pending = this.coordinationStarts.get(actionId) || Promise.resolve(null);
        Promise.resolve(pending).then(() => {
            const binding = this.coordinationBindings.get(actionId);
            if (binding?.heartbeatTimer) clearInterval(binding.heartbeatTimer);
            this.coordinationBindings.delete(actionId);
            this.coordinationStarts.delete(actionId);
            if (!binding) return null;
            return finishCoordinationAction({
                action_id: actionId,
                actionId,
                success: result?.success === true,
                interrupted: result?.interrupted === true,
                timedout: result?.timedout === true,
            });
        }).catch(() => {});
    }

    actionStarted(label, decisionId = null) {
        const actionId = `${this.idPrefix}-action-${++this.actionSequence}`;
        // The next action has not assigned a target yet. Do not attribute the
        // previous action's goal/path to its start event.
        this.goalId = null;
        this.pathId = null;
        this.activeActionId = actionId;
        this.emit('action.started', { label }, {
            source: 'action_manager', origin: 'controller', action_id: actionId,
            id: `${actionId}:started`,
            parent_ids: decisionId ? [`${decisionId}:completed`] : []
        });
        this._startCoordinationAction(actionId, label);
        return actionId;
    }

    actionCompleted(actionId, result) {
        const failed = result?.timedout || result?.success === false;
        const kind = result?.interrupted ? 'action.interrupted' : failed ? 'action.failed' : 'action.completed';
        const suffix = result?.interrupted ? 'interrupted' : failed ? 'failed' : 'completed';
        this.emit(kind, {
            success: !!result?.success,
            interrupted: !!result?.interrupted,
            timedout: !!result?.timedout,
            message_recorded: textEnabled() && typeof result?.message === 'string',
            ...(textEnabled() && typeof result?.message === 'string' ? { message: result.message } : {})
        }, {
            source: 'action_manager', origin: 'controller', action_id: actionId,
            id: `${actionId}:${suffix}`, parent_ids: [`${actionId}:started`]
        });
        this.lastActionEndId = `${actionId}:${suffix}`;
        if (this.activeActionId === actionId) this.activeActionId = null;
        this._finishCoordinationAction(actionId, result);
    }

    actionFailed(actionId, error) {
        this.emit('action.failed', { error: String(error?.message || error) }, {
            source: 'action_manager', origin: 'controller', action_id: actionId,
            id: `${actionId}:failed`, parent_ids: [`${actionId}:started`]
        });
        this.lastActionEndId = `${actionId}:failed`;
        if (this.activeActionId === actionId) this.activeActionId = null;
        this._finishCoordinationAction(actionId, { success: false, interrupted: false, timedout: false });
    }

    /** Id of the most recent action end, consumed by the follow-up decision. */
    takeLastActionEnd() {
        const id = this.lastActionEndId || null;
        this.lastActionEndId = null;
        return id;
    }

    codeAttempt(attempt, code, outcome, detail = null) {
        // Generated code is model output, so it follows the text redaction switch.
        this.emit('code.attempt', {
            attempt,
            outcome,
            ...(textEnabled() ? { code, ...(detail ? { detail: String(detail) } : {}) } : { code_recorded: false })
        }, {
            source: 'coder', origin: 'model_report', action_id: this.activeActionId,
            // one attempt can emit "executing" then its result; the outcome keeps both ids unique
            id: `${this.activeActionId || this.idPrefix}-code-${attempt}:${outcome}`,
            parent_ids: this.activeActionId ? [`${this.activeActionId}:started`] : []
        });
    }

    messageSent(recipient, message, meta = {}) {
        // The conversation layer's own id travels with the message, so the
        // recipient's delivered/processed events and its reply can refer to it.
        const messageId = meta.message_id || `${this.idPrefix}-message-${++this.messageSequence}`;
        const decision = this.agent._currentDecisionId;
        const parent = decision ? [`${decision}:completed`] : [];
        this.emit('message.sent', {
            message_id: messageId, recipient,
            channel: meta.channel || 'direct', recipients: meta.recipients || [recipient], reply_to: meta.reply_to || null,
            mentions: meta.mentions || [],
            ...textPayload(message)
        }, {
            source: 'conversation', origin: 'controller', id: `${messageId}:sent`,
            parent_ids: parent
        });
        return messageId;
    }

    // A goal's completion check ran: from !checkGoal, or from !endGoal, which
    // ends the goal only when it passed. status: PASSED, NOT DONE or UNKNOWN.
    goalCheck(spec, passed, text, via, status = null) {
        this.emit('goal.check', { check: spec, passed, status, via, ...textPayload(text) }, {
            source: 'mindcraft', origin: 'controller',
            parent_ids: this.agent._currentDecisionId ? [`${this.agent._currentDecisionId}:completed`] : []
        });
    }

    // Text a reply produced toward other agents without a speaking command. It
    // stays in the agent's history and is not sent: only !groupMessage,
    // !startConversation and !endConversation reach other agents.
    monologue(decisionId, text, wouldHaveGoneTo) {
        this.emit('decision.monologue', {
            decision_id: decisionId || null, to: wouldHaveGoneTo || null, ...textPayload(text)
        }, {
            source: 'mindcraft', origin: 'model_report',
            parent_ids: decisionId ? [`${decisionId}:completed`] : []
        });
    }

    // A talk-only turn picked a body action while another action was running;
    // it was not run, so the running action was not replaced.
    talkTurnHeld(decisionId, command, actionLabel) {
        this.emit('decision.command_held', { decision_id: decisionId, command, running_action: actionLabel || null }, {
            source: 'mindcraft', origin: 'controller',
            parent_ids: decisionId ? [`${decisionId}:completed`] : []
        });
    }

    // A turn has waited for the turn lock past the warning threshold; repeats
    // while it keeps waiting, so a stuck holder shows up in the event stream.
    turnWaiting(source, waitedSeconds, holder, actionLabel) {
        this.emit('turn.waiting', {
            source, waited_s: waitedSeconds,
            holder_source: holder?.source || null,
            holder_for_s: holder ? Math.round((Date.now() - holder.since) / 1000) : null,
            action: actionLabel || null
        }, { source: 'mindcraft', origin: 'controller' });
    }

    // A group message is delivered to several agents. The recipient in the id
    // keeps the deliveries apart (async run 01 had 196 duplicate ids), so a
    // decision's parent points at this agent's copy.
    deliveredEventId(messageId) {
        return `${messageId}:delivered:${this.agent.name}`;
    }

    messageDelivered(sender, received) {
        const messageId = received?.id || received?.telemetry_id || null;
        this.emit('message.delivered', {
            message_id: messageId,
            sender,
            channel: received?.channel || 'direct',
            reply_to: received?.reply_to || null,
            ...textPayload(received?.message)
        }, {
            source: 'conversation', origin: 'controller',
            id: messageId ? this.deliveredEventId(messageId) : undefined,
            parent_ids: messageId ? [`${messageId}:sent`] : []
        });
    }

    messageProcessed(pack, merged) {
        const ids = pack?.ids || [];
        this.emit('message.processed', {
            message_ids: ids, sender: pack?.sender || null, senders: pack?.senders || [], channel: pack?.channel || 'direct', merged
        }, {
            source: 'conversation', origin: 'controller',
            parent_ids: ids.map(id => this.deliveredEventId(id))
        });
    }

    messageDropped(queue, reason) {
        const ids = (queue || []).map(m => m.id).filter(Boolean);
        this.emit('message.dropped', { message_ids: ids, reason, count: (queue || []).length }, {
            source: 'conversation', origin: 'controller',
            parent_ids: ids.map(id => this.deliveredEventId(id))
        });
    }
}
