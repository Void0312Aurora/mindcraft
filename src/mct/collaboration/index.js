// Pure in-memory collaboration runtime.
//
// This module is deliberately self-contained. It is a single shared state source
// for collaboration records and has no dependency on legacy collaboration implementations.

const clone = value => structuredClone(value);
const text = value => typeof value === 'string' ? value.trim() : '';
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const finite = value => Number.isFinite(Number(value)) ? Number(value) : null;
const unique = values => [...new Set(values)];

export const PROPOSAL_RULES = Object.freeze(['unanimous', 'majority', 'plurality']);
export const BARRIER_TYPES = Object.freeze(['all_of', 'quorum']);
export const LEASE_TYPES = Object.freeze(['task', 'resource']);
import { TASK_STATES } from '../core/task-states.js';
export { TASK_STATES };
const TERMINAL_TASK_STATES = new Set(['verified', 'cancelled']);

// IDs may themselves contain ':'. A tuple encoding keeps (a:b,c) distinct from (a,b:c).
export function taskKey(planId, taskId) {
    return JSON.stringify([requiredId(planId, 'planId'), requiredId(taskId, 'taskId')]);
}

export class CollaborationError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'CollaborationError';
        this.code = code;
        Object.assign(this, details);
    }
}

function requiredId(value, field = 'id') {
    const result = text(value);
    if (!result || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(result)) {
        throw new CollaborationError('INVALID_INPUT', `${field} must be a stable non-empty identifier.`);
    }
    return result;
}

function requiredText(value, field) {
    const result = text(value);
    if (!result) throw new CollaborationError('INVALID_INPUT', `${field} is required.`);
    return result;
}

function requiredKey(value, field = 'key') {
    const result = text(value);
    if (!result || result.length > 256) throw new CollaborationError('INVALID_INPUT', `${field} must be a non-empty key of at most 256 characters.`);
    return result;
}

function stringList(value, field, { allowEmpty = true } = {}) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
        throw new CollaborationError('INVALID_INPUT', `${field} must be an array of strings.`);
    }
    const result = value.map(item => requiredText(item, `${field} item`));
    return unique(result);
}

function positiveInteger(value, field, fallback = null) {
    const n = value === undefined || value === null ? fallback : finite(value);
    if (n === null || !Number.isSafeInteger(n) || n <= 0) {
        throw new CollaborationError('INVALID_INPUT', `${field} must be a positive integer.`);
    }
    return n;
}

function normalizeMembers(value, fallback) {
    const members = value === undefined ? fallback : stringList(value, 'members');
    if (!members.length) throw new CollaborationError('INVALID_INPUT', 'members must contain at least one member.');
    return members;
}

function normalizeTaskSpec(spec, index = 0) {
    if (typeof spec === 'string') spec = { description: spec };
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new CollaborationError('INVALID_INPUT', `tasks[${index}] must be an object or description string.`);
    }
    const id = requiredId(spec.id ?? `task-${index + 1}`, `tasks[${index}].id`);
    const description = requiredText(spec.description ?? spec.objective, `tasks[${index}].description`);
    const rawDependencies = spec.dependencies ?? [];
    if (!Array.isArray(rawDependencies)) throw new CollaborationError('INVALID_INPUT', 'dependencies must be an array.');
    const dependencies = rawDependencies.map(value => requiredId(value, 'dependency taskId'));
    if (new Set(dependencies).size !== dependencies.length) throw new CollaborationError('DUPLICATE_DEPENDENCY', `Duplicate dependency on ${id}.`);
    const metadata = spec.metadata && typeof spec.metadata === 'object' ? clone(spec.metadata) : {};
    const acceptance = Array.isArray(spec.acceptance)
        ? clone(spec.acceptance)
        : (Array.isArray(metadata.acceptance) ? clone(metadata.acceptance) : []);
    if (spec.acceptance !== undefined && !Array.isArray(spec.acceptance)) throw new CollaborationError('INVALID_INPUT', 'acceptance must be an array.');
    metadata.acceptance = clone(acceptance);
    const preconditions = spec.preconditions ?? [];
    const holds = spec.holds ?? [];
    if (!Array.isArray(preconditions) || !Array.isArray(holds)) throw new CollaborationError('INVALID_INPUT', 'Task preconditions and holds must be arrays.');
    const verificationMode = spec.verificationMode ?? 'historical';
    if (!['historical', 'hold'].includes(verificationMode)) throw new CollaborationError('INVALID_INPUT', 'Task verificationMode must be historical or hold.');
    return {
        id,
        description,
        dependencies,
        acceptance,
        preconditions: clone(preconditions),
        holds: clone(holds),
        verificationMode,
        assignee: spec.assignee === undefined || spec.assignee === null ? null : requiredId(spec.assignee, `tasks[${index}].assignee`),
        metadata,
    };
}

function validateDag(tasks) {
    const byId = new Map();
    for (const task of tasks) {
        if (byId.has(task.id)) throw new CollaborationError('DUPLICATE_TASK', `Duplicate task ${task.id}.`);
        byId.set(task.id, task);
    }
    for (const task of tasks) for (const dependency of task.dependencies) {
        if (!byId.has(dependency)) throw new CollaborationError('DEPENDENCY_NOT_FOUND', `Task ${task.id} depends on missing ${dependency}.`, { taskId: task.id, dependency });
    }
    const colors = new Map();
    for (const task of tasks) {
        if (colors.get(task.id) === 2) continue;
        const stack = [{ id: task.id, exit: false }];
        while (stack.length) {
            const node = stack.pop();
            if (node.exit) { colors.set(node.id, 2); continue; }
            if (colors.get(node.id) === 2) continue;
            if (colors.get(node.id) === 1) throw new CollaborationError('DEPENDENCY_CYCLE', `Dependency cycle through ${node.id}.`);
            colors.set(node.id, 1);
            stack.push({ id: node.id, exit: true });
            for (const dependency of [...byId.get(node.id).dependencies].reverse()) {
                if (colors.get(dependency) === 1) throw new CollaborationError('DEPENDENCY_CYCLE', `Dependency cycle through ${dependency}.`);
                if (colors.get(dependency) !== 2) stack.push({ id: dependency, exit: false });
            }
        }
    }
}

/**
 * Sole mutable Plan/Task/Lease domain store. The authority owns this instance;
 * callers receive detached value snapshots. No task selection, recipe expansion,
 * timer, SDK operation, or model strategy lives here.
 *
 * Plan.revision: structural definition; Plan.stateVersion: commitments/lifecycle.
 * Task.revision/stateVersion: state CAS; Task.specRevision/taskSpecRevision: spec.
 * Lease.fence/epoch: grant generation; Lease.version: renewals only. A heartbeat
 * never changes a Plan or Task revision. startTask starts one multi-action attempt.
 *
 * verifyTask is an INTERNAL proof-application operation. Only the opaque object
 * supplied as verificationAuthority can call it; the authority must evaluate world
 * evidence first. This method is not a model/RPC verified:boolean tool. SDK drain
 * before release/retry/revise remains the execution host's responsibility.
 */
export class CollaborationRuntime {
    #verificationAuthority;

    constructor({
        now = () => Date.now(),
        members = [],
        defaultTaskLeaseMs = 30_000,
        defaultResourceLeaseMs = 90_000,
        maxLeaseMs = 10 * 60_000,
        verificationAuthority = null,
    } = {}) {
        if (typeof now !== 'function') throw new TypeError('now must be a function.');
        if (verificationAuthority !== null && (typeof verificationAuthority !== 'object' || verificationAuthority === null)) throw new TypeError('verificationAuthority must be an opaque object.');
        this.#verificationAuthority = verificationAuthority;
        this.now = now;
        this.defaultTaskLeaseMs = positiveInteger(defaultTaskLeaseMs, 'defaultTaskLeaseMs');
        this.defaultResourceLeaseMs = positiveInteger(defaultResourceLeaseMs, 'defaultResourceLeaseMs');
        this.maxLeaseMs = positiveInteger(maxLeaseMs, 'maxLeaseMs');
        this.members = new Map();
        this.messages = new Map();
        this.proposals = new Map();
        this.plans = new Map();
        this.tasks = new Map();
        this.taskLeases = new Map();
        this.resourceLeases = new Map();
        this.barriers = new Map();
        this.events = [];
        this.sequence = 0;
        this.idSequence = 0;
        for (const member of members) {
            if (typeof member === 'string') this.registerMember(member);
            else this.registerMember(member?.id, member);
        }
    }

    _next(prefix) { return `${prefix}-${++this.idSequence}`; }

    _event(type, actor, payload = {}) {
        const event = {
            sequence: ++this.sequence,
            type,
            at: this.now(),
            actor: actor ? text(actor) : null,
            payload: clone(payload),
        };
        this.events.push(event);
        return clone(event);
    }

    _member(actor) {
        const id = text(actor);
        const member = this.members.get(id);
        if (!member) throw new CollaborationError('FORBIDDEN', `${id || 'actor'} is not a registered member.`, { actor: id });
        return member;
    }

    _admin(actor) {
        const member = this._member(actor);
        if (!member.roles.includes('admin')) {
            throw new CollaborationError('FORBIDDEN', `${member.id} needs the admin role for this operation.`, { actor: member.id });
        }
        return member;
    }

    _record(map, id, kind) {
        const key = text(id);
        const record = map.get(key);
        if (!record) throw new CollaborationError('NOT_FOUND', `No ${kind} ${key}.`, { id: key });
        return record;
    }

    _assertOwner(actor, owner, resource = 'record') {
        const member = this._member(actor);
        if (member.id !== owner && !member.roles.includes('admin')) {
            throw new CollaborationError('FORBIDDEN', `${member.id} does not own this ${resource}.`, { actor: member.id, owner });
        }
        return member;
    }

    _leaseMs(value, fallback) {
        const ttl = positiveInteger(value, 'ttlMs', fallback);
        if (ttl > this.maxLeaseMs) throw new CollaborationError('INVALID_INPUT', `ttlMs cannot exceed ${this.maxLeaseMs}.`);
        return ttl;
    }

    _checkRevision(record, expected, field = 'revision') {
        if (expected !== undefined && expected !== null && (!Number.isSafeInteger(expected) || expected !== record[field])) {
            throw new CollaborationError('REVISION_CONFLICT', `Expected ${expected}; current ${field} is ${record[field]}.`, { expectedRevision: expected, actualRevision: record[field], field });
        }
    }

    _touchTask(task, status = task.status) {
        if (!TASK_STATES.includes(status)) throw new CollaborationError('INVALID_STATE', `Unknown task state ${status}.`);
        task.status = status;
        task.state = status;
        task.revision++;
        task.stateVersion = task.revision;
        task.updatedAt = this.now();
    }

    _participant(plan, actor) {
        const member = this._member(actor);
        if (!plan.members.includes(member.id)) throw new CollaborationError('FORBIDDEN', `${member.id} is not a member of ${plan.id}.`);
        return member;
    }

    _missingDependencies(task) {
        return task.dependencies.filter(id => this._task(id, task.planId).status !== 'verified');
    }

    _canBeReady(task, plan) {
        if (plan.status !== 'committed' || this._missingDependencies(task).length) return false;
        const eligible = task.assignee ? [task.assignee] : plan.members;
        return eligible.some(id => this.members.has(id) && task.commitments[id]?.accepted === true);
    }

    _refreshReady(plan) {
        for (const id of plan.taskIds) {
            const task = this._task(id, plan.id);
            if (!['draft', 'ready'].includes(task.status)) continue;
            const next = this._canBeReady(task, plan) ? 'ready' : 'draft';
            if (next !== task.status) this._touchTask(task, next);
        }
    }

    _assertExecutionEligibility(task, plan, owner) {
        this._participant(plan, owner);
        if (plan.status !== 'committed') throw new CollaborationError('PLAN_NOT_COMMITTED', `Plan ${plan.id} is ${plan.status}.`);
        if (task.assignee && task.assignee !== owner) throw new CollaborationError('FORBIDDEN', `${owner} is not assigned to ${task.id}.`);
        if (task.commitments[owner]?.accepted !== true) throw new CollaborationError('TASK_NOT_COMMITTED', `${owner} has not accepted ${task.id}.`);
        const missing = this._missingDependencies(task);
        if (missing.length) throw new CollaborationError('DEPENDENCY_NOT_READY', `Task ${task.id} has unverified dependencies.`, { missing });
    }

    _endLease(task, reason) {
        const lease = task.lease;
        if (!lease) return;
        this.taskLeases.delete(lease.id);
        task.lastLease = { ...clone(lease), endedAt: this.now(), reason };
        task.lease = null;
    }

    _checkedTaskLease({ planId, taskId, owner, leaseId, fence, expectedRevision, expectedPlanRevision } = {}) {
        const plan = this._plan(planId);
        const task = this._task(taskId, planId);
        this._participant(plan, owner);
        const expired = task.lease?.id === leaseId && task.lease.expiresAt <= this.now();
        this._cleanupExpired();
        if (expired || (!task.lease && task.lastLease?.id === leaseId && task.lastLease.reason === 'expired')) throw new CollaborationError('LEASE_EXPIRED', `Lease ${leaseId} expired.`);
        this._checkRevision(plan, expectedPlanRevision);
        this._checkRevision(task, expectedRevision);
        this._assertExecutionEligibility(task, plan, owner);
        if (!task.lease || task.lease.id !== leaseId) throw new CollaborationError('LEASE_NOT_FOUND', `No current lease ${leaseId} for ${task.id}.`);
        if (task.lease.owner !== owner) throw new CollaborationError('FORBIDDEN', `${owner} does not own ${task.id}.`);
        if (!Number.isSafeInteger(fence) || fence !== task.lease.fence) throw new CollaborationError('STALE_FENCE', `Fence ${fence} is not current for ${task.id}.`, { currentFence: task.lease.fence });
        if (!['assigned', 'running'].includes(task.status)) throw new CollaborationError('INVALID_STATE', `Task ${task.id} is ${task.status}.`);
        return { task, plan, lease: task.lease };
    }

    _cleanupExpired(now = this.now()) {
        for (const [id, lease] of this.taskLeases) {
            if (lease.expiresAt <= now) {
                this.taskLeases.delete(id);
                const task = this.tasks.get(taskKey(lease.planId, lease.taskId));
                if (task?.lease?.id === lease.id) {
                    const wasRunning = task.status === 'running';
                    this._endLease(task, 'expired');
                    task.blockedReason = wasRunning ? 'lease_expired' : null;
                    const plan = this._plan(task.planId);
                    this._touchTask(task, wasRunning ? 'blocked' : (this._canBeReady(task, plan) ? 'ready' : 'draft'));
                }
                this._event('task_lease.expired', null, { planId: lease.planId, taskId: lease.taskId, leaseId: id, owner: lease.owner, fence: lease.fence });
            }
        }
        for (const [key, lease] of this.resourceLeases) {
            if (lease.expiresAt <= now) {
                this.resourceLeases.delete(key);
                this._event('resource_lease.expired', null, { resource: key, leaseId: lease.id, owner: lease.owner });
            }
        }
        for (const barrier of this.barriers.values()) {
            if (barrier.status === 'waiting' && barrier.deadlineAt !== null && barrier.deadlineAt <= now) {
                barrier.status = 'failed';
                barrier.failureReason = 'deadline_exceeded';
                barrier.updatedAt = now;
                this._event('barrier.failed', null, { barrierId: barrier.id, reason: barrier.failureReason });
            }
        }
        for (const proposal of this.proposals.values()) {
            if (proposal.status === 'open' && proposal.deadlineAt !== null && proposal.deadlineAt <= now) {
                this._settleProposal(proposal, true);
            }
        }
    }

    registerMember(id, { roles = [], metadata = {} } = {}) {
        const memberId = requiredId(id, 'member id');
        if (this.members.has(memberId)) throw new CollaborationError('DUPLICATE_MEMBER', `Member ${memberId} already exists.`);
        const cleanRoles = stringList(roles, 'roles');
        const member = { id: memberId, roles: cleanRoles, metadata: clone(metadata), joinedAt: this.now() };
        this.members.set(memberId, member);
        this._event('member.registered', memberId, { memberId, roles: cleanRoles });
        return clone(member);
    }

    removeMember(id, { actor } = {}) {
        this._admin(actor);
        const memberId = requiredId(id, 'member id');
        if (!this.members.delete(memberId)) throw new CollaborationError('NOT_FOUND', `No member ${memberId}.`);
        this._event('member.removed', actor, { memberId });
        return { removed: memberId };
    }

    listMembers() { return [...this.members.values()].map(clone); }
    getMember(id) { return clone(this._member(id)); }

    sendMessage({ from, to = null, channel = 'global', body, metadata = {}, id = null } = {}) {
        const sender = this._member(from).id;
        const messageId = id ? requiredId(id, 'message id') : this._next('message');
        if (this.messages.has(messageId)) throw new CollaborationError('DUPLICATE_MESSAGE', `Message ${messageId} already exists.`);
        const recipient = to === null || to === undefined ? null : requiredId(to, 'message recipient');
        if (recipient && !this.members.has(recipient)) throw new CollaborationError('NOT_FOUND', `No member ${recipient}.`);
        const message = {
            id: messageId,
            from: sender,
            to: recipient,
            channel: requiredText(channel, 'channel'),
            body: requiredText(body, 'body'),
            metadata: clone(metadata),
            createdAt: this.now(),
        };
        this.messages.set(messageId, message);
        this._event('message.sent', sender, { messageId, to: recipient, channel: message.channel });
        return clone(message);
    }

    getMessage(id) { return clone(this._record(this.messages, id, 'message')); }
    listMessages({ channel, from, to, limit = null } = {}) {
        let rows = [...this.messages.values()].filter(message =>
            (channel === undefined || message.channel === channel) &&
            (from === undefined || message.from === from) &&
            (to === undefined || message.to === to));
        if (limit !== null) rows = rows.slice(-positiveInteger(limit, 'limit'));
        return rows.map(clone);
    }

    createProposal({ creator, question, voters, rule = 'unanimous', options = null, deadlineMs = null, requireAllYes = false, id = null, metadata = {} } = {}) {
        const actor = this._member(creator).id;
        const proposalId = id ? requiredId(id, 'proposal id') : this._next('proposal');
        if (this.proposals.has(proposalId)) throw new CollaborationError('DUPLICATE_PROPOSAL', `Proposal ${proposalId} already exists.`);
        const cleanQuestion = requiredText(question, 'question');
        if (!PROPOSAL_RULES.includes(rule)) throw new CollaborationError('INVALID_INPUT', `rule must be one of ${PROPOSAL_RULES.join(', ')}.`);
        const cleanVoters = normalizeMembers(voters, [...this.members.keys()]);
        for (const voter of cleanVoters) if (!this.members.has(voter)) throw new CollaborationError('NOT_FOUND', `No voter member ${voter}.`);
        const cleanOptions = options === null || options === undefined ? null : stringList(options, 'options', { allowEmpty: false });
        if (rule === 'plurality' && (!cleanOptions || cleanOptions.length < 2)) {
            throw new CollaborationError('INVALID_INPUT', 'plurality proposals need at least two options.');
        }
        if (rule !== 'plurality' && cleanOptions?.length) throw new CollaborationError('INVALID_INPUT', `${rule} proposals use yes/no choices.`);
        const deadline = deadlineMs === null || deadlineMs === undefined ? null
            : this.now() + positiveInteger(deadlineMs, 'deadlineMs');
        const proposal = {
            id: proposalId,
            creator: actor,
            question: cleanQuestion,
            voters: cleanVoters,
            rule,
            requireAllYes: Boolean(requireAllYes),
            options: cleanOptions,
            ballots: {},
            status: 'open',
            outcome: null,
            summary: null,
            deadlineAt: deadline,
            createdAt: this.now(),
            resolvedAt: null,
            metadata: clone(metadata),
        };
        this.proposals.set(proposalId, proposal);
        this._event('proposal.created', actor, { proposalId, voters: cleanVoters, rule });
        this._settleProposal(proposal);
        return clone(proposal);
    }

    getProposal(id) { this._cleanupExpired(); return clone(this._record(this.proposals, id, 'proposal')); }
    listProposals({ status, creator } = {}) {
        this._cleanupExpired();
        return [...this.proposals.values()].filter(p =>
            (status === undefined || p.status === status) && (creator === undefined || p.creator === creator)).map(clone);
    }

    castVote({ proposalId, voter, choice, reason = '' } = {}) {
        this._cleanupExpired();
        const actor = this._member(voter).id;
        const proposal = this._record(this.proposals, proposalId, 'proposal');
        if (!proposal.voters.includes(actor)) throw new CollaborationError('FORBIDDEN', `${actor} is not a voter on ${proposal.id}.`);
        if (proposal.status !== 'open') throw new CollaborationError('INVALID_STATE', `${proposal.id} is already ${proposal.status}.`);
        const normalized = requiredText(choice, 'choice').toLowerCase();
        const allowed = proposal.options ? [...proposal.options.map(option => option.toLowerCase()), 'abstain'] : ['yes', 'no', 'abstain'];
        if (!allowed.includes(normalized)) throw new CollaborationError('INVALID_INPUT', `choice must be one of ${allowed.join(', ')}.`);
        const original = proposal.options?.find(option => option.toLowerCase() === normalized) ?? normalized;
        proposal.ballots[actor] = { choice: original, reason: text(reason).slice(0, 500), at: this.now() };
        this._event('proposal.vote_cast', actor, { proposalId: proposal.id, choice: original });
        this._settleProposal(proposal);
        return clone(proposal);
    }

    closeProposal({ proposalId, actor, reason = '' } = {}) {
        const member = this._member(actor);
        const proposal = this._record(this.proposals, proposalId, 'proposal');
        if (member.id !== proposal.creator && !member.roles.includes('admin')) throw new CollaborationError('FORBIDDEN', 'Only the proposal creator or an admin may close it.');
        if (proposal.status !== 'open') throw new CollaborationError('INVALID_STATE', `${proposal.id} is already ${proposal.status}.`);
        proposal.status = 'closed';
        proposal.summary = text(reason) || `closed by ${member.id}`;
        proposal.resolvedAt = this.now();
        this._event('proposal.closed', member.id, { proposalId: proposal.id, reason: proposal.summary });
        return clone(proposal);
    }

    _settleProposal(proposal, atDeadline = false) {
        if (proposal.status !== 'open') return;
        const choices = proposal.voters.map(voter => proposal.ballots[voter]?.choice?.toLowerCase());
        const abstain = choices.filter(choice => choice === 'abstain').length;
        const missing = choices.filter(choice => choice === undefined).length;
        if (proposal.rule === 'unanimous') {
            const no = choices.filter(choice => choice === 'no').length;
            const yes = choices.filter(choice => choice === 'yes').length;
            if (no) return this._resolveProposal(proposal, 'failed', 'no', `${no} voter(s) voted no`);
            if (proposal.requireAllYes && abstain) return this._resolveProposal(proposal, 'failed', null, 'explicit yes required from every voter');
            if (!missing && yes) return this._resolveProposal(proposal, 'passed', 'yes', `${yes} voter(s) voted yes`);
            if (atDeadline) return this._resolveProposal(proposal, 'failed', null, `${missing} vote(s) missing at deadline`);
        } else if (proposal.rule === 'majority') {
            const yes = choices.filter(choice => choice === 'yes').length;
            const no = choices.filter(choice => choice === 'no').length;
            const judging = proposal.voters.length - abstain;
            if (!judging) return this._resolveProposal(proposal, 'failed', null, 'everyone abstained');
            if (yes * 2 > judging) return this._resolveProposal(proposal, 'passed', 'yes', `${yes} of ${judging} judging voters voted yes`);
            if ((yes + missing) * 2 <= judging) return this._resolveProposal(proposal, 'failed', 'no', `${no} of ${judging} judging voters voted no`);
            if (atDeadline) return this._resolveProposal(proposal, 'failed', null, 'deadline reached without a majority');
        } else if (proposal.rule === 'plurality' && (missing === 0 || atDeadline)) {
            const tally = {};
            for (const choice of choices) if (choice && choice !== 'abstain') tally[choice] = (tally[choice] ?? 0) + 1;
            const ranked = Object.entries(tally).sort((a, b) => b[1] - a[1]);
            const tie = ranked.length > 1 && ranked[0][1] === ranked[1][1];
            const winner = ranked.length && !tie ? proposal.options.find(option => option.toLowerCase() === ranked[0][0]) : null;
            return this._resolveProposal(proposal, 'closed', winner, winner ? `${winner} won` : 'no single option won');
        }
    }

    _resolveProposal(proposal, status, outcome, summary) {
        proposal.status = status;
        proposal.outcome = outcome;
        proposal.summary = summary;
        proposal.resolvedAt = this.now();
        this._event('proposal.resolved', null, { proposalId: proposal.id, status, outcome, summary });
    }

    createPlan({ creator, objective, members = undefined, tasks = [], id = null, metadata = {}, goalId = null, expectedRevision } = {}) {
        const actor = this._member(creator).id;
        const generatedId = id === null ? `plan-${this.idSequence + 1}` : id;
        const planId = requiredId(generatedId, 'plan id');
        if (this.plans.has(planId)) throw new CollaborationError('DUPLICATE_PLAN', `Plan ${planId} already exists.`);
        if (expectedRevision !== undefined && expectedRevision !== 0) throw new CollaborationError('REVISION_CONFLICT', 'New plans have expectedRevision 0.');
        const participants = normalizeMembers(members, [...this.members.keys()]);
        for (const participant of participants) this._member(participant);
        if (!participants.includes(actor)) throw new CollaborationError('FORBIDDEN', 'The creator must participate in the plan.');
        if (!Array.isArray(tasks)) throw new CollaborationError('INVALID_INPUT', 'tasks must be an array.');
        const normalizedTasks = tasks.map(normalizeTaskSpec);
        validateDag(normalizedTasks);
        for (const task of normalizedTasks) {
            if (task.assignee && !participants.includes(task.assignee)) throw new CollaborationError('INVALID_INPUT', `Task ${task.id} assignee must be a plan member.`);
        }
        const plan = {
            id: planId, goalId: goalId === null ? null : requiredId(goalId, 'goalId'), creator: actor, objective: requiredText(objective, 'objective'),
            members: participants, taskIds: normalizedTasks.map(task => task.id), commitments: {},
            status: 'draft', revision: 1, stateVersion: 1, metadata: clone(metadata),
            createdAt: this.now(), updatedAt: this.now(),
        };
        // Everything above is validation. No partial Plan/Task/event writes on error.
        if (id === null) this.idSequence++;
        this.plans.set(planId, plan);
        for (const spec of normalizedTasks) this.tasks.set(taskKey(planId, spec.id), {
            ...spec, planId, planRevision: 1, status: 'draft', state: 'draft',
            revision: 1, stateVersion: 1, specRevision: 1, taskSpecRevision: 1,
            commitments: {}, lease: null, leaseEpoch: 0, attemptId: null, attempts: 0,
            verification: null, blockedReason: null, createdAt: this.now(), updatedAt: this.now(),
        });
        this._event('plan.created', actor, { planId, revision: 1, taskIds: plan.taskIds, members: participants });
        return clone(planWithTasks(this, plan));
    }

    _plan(id) { return this._record(this.plans, id, 'plan'); }
    _task(taskId, planId = null) {
        const id = requiredId(taskId, 'task id');
        if (planId) return this._record(this.tasks, taskKey(planId, id), 'task');
        const candidates = [...this.tasks.values()].filter(task => task.id === id);
        if (candidates.length !== 1) throw new CollaborationError(candidates.length ? 'AMBIGUOUS_ID' : 'NOT_FOUND', `Task ${id} must be addressed with planId.`);
        return candidates[0];
    }

    getPlan(id) { this._cleanupExpired(); return clone(planWithTasks(this, this._plan(id))); }
    listPlans({ status } = {}) { this._cleanupExpired(); return [...this.plans.values()].filter(plan => status === undefined || plan.status === status).map(plan => clone(planWithTasks(this, plan))); }
    getTask(input, options = {}) {
        this._cleanupExpired();
        return clone(typeof input === 'object' && input !== null ? this._task(input.taskId, input.planId) : this._task(input, options.planId ?? null));
    }
    listTasks({ planId = null, status } = {}) { this._cleanupExpired(); return [...this.tasks.values()].filter(task => (planId === null || task.planId === planId) && (status === undefined || task.status === status)).map(clone); }

    commitPlan({ planId, actor, accepted = true, note = '', expectedRevision } = {}) {
        this._cleanupExpired();
        const plan = this._plan(planId);
        const member = this._participant(plan, actor);
        this._checkRevision(plan, expectedRevision);
        if (typeof accepted !== 'boolean') throw new CollaborationError('INVALID_INPUT', 'accepted must be boolean.');
        if (plan.status === 'cancelled') throw new CollaborationError('INVALID_STATE', `${plan.id} is cancelled.`);
        const prior = plan.commitments[member.id];
        if (prior?.accepted === accepted && prior.note === text(note)) return { ...clone(planWithTasks(this, plan)), unchanged: true };
        if (plan.taskIds.some(id => this._task(id, planId).lease)) throw new CollaborationError('ACTIVE_LEASE', 'Release active task leases before changing plan commitments.');
        plan.commitments[member.id] = { accepted, note: text(note), at: this.now() };
        const rejected = plan.members.some(id => plan.commitments[id]?.accepted === false);
        const complete = plan.members.every(id => plan.commitments[id]?.accepted === true);
        plan.status = rejected ? 'rejected' : complete ? 'committed' : 'draft';
        plan.stateVersion++;
        plan.updatedAt = this.now();
        this._refreshReady(plan);
        this._event(accepted ? 'plan.commitment.accepted' : 'plan.commitment.rejected', member.id, { planId: plan.id, revision: plan.revision, stateVersion: plan.stateVersion, status: plan.status });
        if (complete) this._event('plan.committed', null, { planId: plan.id, revision: plan.revision });
        return clone(planWithTasks(this, plan));
    }

    commitTask({ planId, taskId, actor, accepted = true, note = '', expectedRevision, expectedPlanRevision } = {}) {
        this._cleanupExpired();
        const task = this._task(taskId, planId);
        const plan = this._plan(planId);
        const member = this._participant(plan, actor);
        this._checkRevision(plan, expectedPlanRevision);
        this._checkRevision(task, expectedRevision);
        if (typeof accepted !== 'boolean') throw new CollaborationError('INVALID_INPUT', 'accepted must be boolean.');
        if (plan.status !== 'committed') throw new CollaborationError('PLAN_NOT_COMMITTED', `Plan ${plan.id} is ${plan.status}.`);
        if (task.assignee && task.assignee !== member.id) throw new CollaborationError('FORBIDDEN', `${member.id} is not assigned to ${task.id}.`);
        if (TERMINAL_TASK_STATES.has(task.status)) throw new CollaborationError('INVALID_STATE', `Task ${task.id} is ${task.status}.`);
        const prior = task.commitments[member.id];
        if (prior?.accepted === accepted && prior.note === text(note)) return { ...clone(task), unchanged: true };
        if (task.lease) throw new CollaborationError('ACTIVE_LEASE', 'Release the task lease before changing a commitment.');
        task.commitments[member.id] = { accepted, note: text(note), at: this.now() };
        if (!accepted) { task.blockedReason = 'commitment_rejected'; this._touchTask(task, 'blocked'); }
        else this._touchTask(task, ['blocked', 'failed'].includes(task.status) ? task.status : (this._canBeReady(task, plan) ? 'ready' : 'draft'));
        this._event(accepted ? 'task.commitment.accepted' : 'task.commitment.rejected', member.id, { planId, taskId: task.id, revision: task.revision, status: task.status });
        return clone(task);
    }

    acquireTaskLease({ planId, taskId, owner, ttlMs = undefined, expectedRevision, expectedPlanRevision } = {}) {
        this._cleanupExpired();
        const plan = this._plan(planId);
        const task = this._task(taskId, planId);
        this._checkRevision(plan, expectedPlanRevision);
        this._checkRevision(task, expectedRevision);
        this._assertExecutionEligibility(task, plan, owner);
        if (task.lease) {
            if (task.lease.owner !== owner) throw new CollaborationError('LEASE_CONFLICT', `${task.id} is leased to ${task.lease.owner}.`);
            return { ...clone(task.lease), unchanged: true };
        }
        if (task.status !== 'ready') throw new CollaborationError('INVALID_STATE', `Task ${task.id} is ${task.status}, not ready.`);
        const ttl = this._leaseMs(ttlMs, this.defaultTaskLeaseMs);
        const at = this.now();
        const epoch = task.leaseEpoch + 1;
        const lease = { id: this._next('task-lease'), type: 'task', planId, taskId: task.id, owner, epoch, fence: epoch, version: 1, acquiredAt: at, expiresAt: at + ttl, ttlMs: ttl };
        task.leaseEpoch = epoch;
        task.lease = lease;
        this.taskLeases.set(lease.id, lease);
        this._touchTask(task, 'assigned');
        this._event('task_lease.acquired', owner, { planId, taskId: task.id, leaseId: lease.id, fence: epoch, expiresAt: lease.expiresAt, revision: task.revision });
        return clone(lease);
    }

    validateTaskLease(input = {}) {
        const { lease } = this._checkedTaskLease(input);
        return clone(lease);
    }

    startTask(input = {}) {
        const { task, lease } = this._checkedTaskLease(input);
        const supplied = input.attemptId;
        if (supplied !== undefined) requiredId(supplied, 'attemptId');
        if (input.actionId !== undefined) requiredId(input.actionId, 'actionId');
        if (task.status === 'running') {
            if (supplied !== undefined && supplied !== task.attemptId) throw new CollaborationError('ATTEMPT_CONFLICT', `Task ${task.id} is already running another attempt.`);
            return { ...clone(task), unchanged: true };
        }
        task.attemptId = supplied ?? this._next('task-attempt');
        task.attempts++;
        this._touchTask(task, 'running');
        this._event('task.started', input.owner, { planId: task.planId, taskId: task.id, attemptId: task.attemptId, leaseId: lease.id, fence: lease.fence, revision: task.revision });
        return clone(task);
    }

    renewTaskLease({ ttlMs = undefined, expectedLeaseVersion, ...input } = {}) {
        const { task, lease } = this._checkedTaskLease(input);
        this._checkRevision(lease, expectedLeaseVersion, 'version');
        const ttl = this._leaseMs(ttlMs, lease.ttlMs);
        lease.ttlMs = ttl;
        lease.expiresAt = this.now() + ttl;
        lease.version++;
        this._event('task_lease.renewed', input.owner, { planId: task.planId, taskId: task.id, leaseId: lease.id, fence: lease.fence, version: lease.version, expiresAt: lease.expiresAt });
        return clone(lease);
    }

    releaseTaskLease(input = {}) {
        const { task, plan, lease } = this._checkedTaskLease(input);
        const ended = clone(lease);
        this._endLease(task, 'released');
        task.attemptId = null;
        task.blockedReason = null;
        this._touchTask(task, this._canBeReady(task, plan) ? 'ready' : 'draft');
        this._event('task_lease.released', input.owner, { planId: task.planId, taskId: task.id, leaseId: ended.id, fence: ended.fence, revision: task.revision });
        return clone(task);
    }

    verifyTask({ authority, planId, taskId, actor, leaseId, fence, verificationId, evidenceIds = [], verification = null, expectedRevision, expectedPlanRevision, expectedSpecRevision } = {}) {
        if (!this.#verificationAuthority || authority !== this.#verificationAuthority) throw new CollaborationError('VERIFICATION_AUTHORITY_REQUIRED', 'Only the injected authority can apply verification.');
        const plan = this._plan(planId);
        const task = this._task(taskId, planId);
        this._participant(plan, actor);
        const id = requiredId(verificationId ?? verification?.id ?? verification?.verificationId, 'verificationId');
        const proof = verification;
        if (!proof || proof.verified !== true) throw new CollaborationError('VERIFICATION_REQUIRED', 'A verified authority policy result is required.');
        const ref = proof.taskRef ?? proof;
        const specRevision = proof.specRevision ?? proof.taskSpecRevision;
        if (ref.planId !== planId || ref.taskId !== taskId || proof.planRevision !== plan.revision || specRevision !== task.specRevision) {
            throw new CollaborationError('VERIFICATION_SCOPE_MISMATCH', 'Verification must bind the current Plan/Task definition.');
        }
        const evidence = stringList(evidenceIds, 'evidenceIds').map(value => requiredId(value, 'evidenceId'));
        if (!evidence.length) throw new CollaborationError('VERIFICATION_REQUIRED', 'Verification requires evidence IDs.');
        if (Array.isArray(proof.evidenceIds) && (proof.evidenceIds.length !== evidence.length || proof.evidenceIds.some(value => !evidence.includes(value)))) throw new CollaborationError('VERIFICATION_SCOPE_MISMATCH', 'Verification evidence IDs do not match.');
        if (task.status === 'verified') {
            if (task.verification.verificationId !== id || task.verification.actor !== actor || task.verification.leaseId !== leaseId || task.verification.fence !== fence || JSON.stringify(task.verification.evidenceIds) !== JSON.stringify(evidence)) throw new CollaborationError('INVALID_STATE', `Task ${task.id} already has a different verification.`);
            return { ...clone(task), unchanged: true };
        }
        const checked = this._checkedTaskLease({ planId, taskId, owner: actor, leaseId, fence, expectedRevision, expectedPlanRevision });
        this._checkRevision(task, expectedSpecRevision, 'specRevision');
        const lease = checked.lease;
        task.verification = {
            verificationId: id, evidenceIds: evidence, actor, leaseId: lease.id, fence: lease.fence,
            planRevision: plan.revision, specRevision: task.specRevision,
            verifiedAt: this.now(), proof: clone(proof),
        };
        this._endLease(task, 'verified');
        task.blockedReason = null;
        this._touchTask(task, 'verified');
        this._refreshReady(plan);
        this._event('task.verified', actor, { planId, taskId, leaseId: lease.id, fence: lease.fence, verificationId: id, evidenceIds: evidence, revision: task.revision, specRevision: task.specRevision });
        return clone(task);
    }

    revisePlan({ planId, actor, tasks, objective, members, metadata, expectedRevision } = {}) {
        this._cleanupExpired();
        const plan = this._plan(planId);
        const member = this._member(actor);
        if (member.id !== plan.creator && !member.roles.includes('admin')) throw new CollaborationError('FORBIDDEN', 'Only the plan creator or admin can revise it.');
        if (expectedRevision === undefined) throw new CollaborationError('REVISION_REQUIRED', 'Plan revision is required.');
        this._checkRevision(plan, expectedRevision);
        if (plan.status === 'cancelled') throw new CollaborationError('INVALID_STATE', 'Cancelled plans are immutable.');
        if (plan.taskIds.some(id => this._task(id, planId).lease)) throw new CollaborationError('ACTIVE_LEASE', 'Revise only after affected execution has drained and leases are released.');
        const participants = normalizeMembers(members, plan.members);
        for (const id of participants) this._member(id);
        if (!participants.includes(plan.creator)) throw new CollaborationError('INVALID_INPUT', 'The plan creator must remain a participant.');
        const source = tasks ?? plan.taskIds.map(id => this._task(id, planId));
        if (!Array.isArray(source)) throw new CollaborationError('INVALID_INPUT', 'tasks must be an array.');
        const specs = source.map(normalizeTaskSpec);
        validateDag(specs);
        for (const spec of specs) if (spec.assignee && !participants.includes(spec.assignee)) throw new CollaborationError('INVALID_INPUT', `Assignee for ${spec.id} is not a plan member.`);
        const nextObjective = objective === undefined ? plan.objective : requiredText(objective, 'objective');
        const nextMetadata = clone(metadata === undefined ? plan.metadata : metadata);
        const previousSpecs = plan.taskIds.map(id => normalizeTaskSpec(this._task(id, planId)));
        if (nextObjective === plan.objective && JSON.stringify(participants) === JSON.stringify(plan.members) && JSON.stringify(specs) === JSON.stringify(previousSpecs) && JSON.stringify(nextMetadata) === JSON.stringify(plan.metadata)) return { ...clone(planWithTasks(this, plan)), unchanged: true };
        const nextRevision = plan.revision + 1;
        const prepared = specs.map(spec => {
            const old = this.tasks.get(taskKey(planId, spec.id));
            const changed = !old || old.status === 'cancelled' || JSON.stringify(normalizeTaskSpec(old)) !== JSON.stringify(spec);
            const task = old ? clone(old) : { id: spec.id, createdAt: this.now(), revision: 0, specRevision: 0, leaseEpoch: 0, attempts: 0 };
            if (old && changed) task.history = [...(task.history ?? []), { specRevision: old.specRevision, description: old.description, dependencies: clone(old.dependencies), acceptance: clone(old.acceptance), preconditions: clone(old.preconditions), holds: clone(old.holds), verificationMode: old.verificationMode, verification: clone(old.verification), status: old.status }];
            Object.assign(task, spec, { planId, planRevision: nextRevision, revision: task.revision + 1, specRevision: task.specRevision + (changed ? 1 : 0), updatedAt: this.now() });
            task.stateVersion = task.revision;
            task.taskSpecRevision = task.specRevision;
            task.lease = null;
            task.attemptId = null;
            task.commitments = {};
            task.blockedReason = !changed && old?.status === 'blocked' ? old.blockedReason : null;
            if (changed) task.verification = null;
            task.status = !changed && ['verified', 'blocked', 'failed'].includes(old.status) ? old.status : 'draft';
            task.state = task.status;
            delete task.removedAtPlanRevision;
            return task;
        });
        // Atomic commit starts here; all specs and member references were checked above.
        const ids = new Set(specs.map(spec => spec.id));
        for (const id of plan.taskIds) if (!ids.has(id)) {
            const removed = this._task(id, planId);
            removed.removedAtPlanRevision = nextRevision;
            this._touchTask(removed, removed.status === 'verified' ? 'verified' : 'cancelled');
        }
        for (const task of prepared) this.tasks.set(taskKey(planId, task.id), task);
        Object.assign(plan, { objective: nextObjective, members: participants, taskIds: [...ids], metadata: nextMetadata, revision: nextRevision, stateVersion: plan.stateVersion + 1, commitments: {}, status: 'draft', updatedAt: this.now() });
        this._event('plan.revised', actor, { planId, revision: nextRevision, taskIds: plan.taskIds });
        return clone(planWithTasks(this, plan));
    }

    blockTask(input = {}) { return this._finishAttempt(input, 'blocked'); }
    failTask(input = {}) { return this._finishAttempt(input, 'failed'); }

    _finishAttempt(input, status) {
        const owner = input.owner ?? input.actor;
        const { task, lease } = this._checkedTaskLease({ ...input, owner });
        const reason = requiredText(input.reason, 'reason');
        this._endLease(task, status);
        task.blockedReason = status === 'blocked' ? reason : null;
        task.failureReason = status === 'failed' ? reason : null;
        this._touchTask(task, status);
        this._event(`task.${status}`, owner, { planId: task.planId, taskId: task.id, leaseId: lease.id, fence: lease.fence, reason, revision: task.revision });
        return clone(task);
    }

    retryTask({ planId, taskId, actor, expectedRevision, expectedPlanRevision } = {}) {
        this._cleanupExpired();
        const plan = this._plan(planId), task = this._task(taskId, planId);
        this._assertExecutionEligibility(task, plan, actor);
        this._checkRevision(plan, expectedPlanRevision);
        this._checkRevision(task, expectedRevision);
        if (!['blocked', 'failed'].includes(task.status) || task.lease) throw new CollaborationError('INVALID_STATE', 'Only an unleased blocked/failed task can be retried.');
        task.blockedReason = null;
        task.failureReason = null;
        task.attemptId = null;
        this._touchTask(task, this._canBeReady(task, plan) ? 'ready' : 'draft');
        this._event('task.retry', actor, { planId, taskId, revision: task.revision });
        return clone(task);
    }

    cancelTask({ planId, taskId, actor, reason = 'cancelled', expectedRevision, expectedPlanRevision } = {}) {
        this._cleanupExpired();
        const plan = this._plan(planId), task = this._task(taskId, planId);
        const member = this._participant(plan, actor);
        this._checkRevision(plan, expectedPlanRevision);
        this._checkRevision(task, expectedRevision);
        if (member.id !== plan.creator && task.assignee !== member.id && task.lease?.owner !== member.id && !member.roles.includes('admin')) throw new CollaborationError('FORBIDDEN', 'Only a task owner, plan creator or admin can cancel.');
        if (task.status === 'cancelled') return { ...clone(task), unchanged: true };
        if (task.status === 'verified') throw new CollaborationError('INVALID_STATE', 'Verified history is immutable.');
        this._endLease(task, 'cancelled');
        task.blockedReason = text(reason) || 'cancelled';
        this._touchTask(task, 'cancelled');
        this._refreshReady(plan);
        this._event('task.cancelled', actor, { planId, taskId, reason: task.blockedReason, revision: task.revision });
        return clone(task);
    }

    cancelPlan({ planId, actor, expectedRevision, reason = 'cancelled' } = {}) {
        const plan = this._plan(planId), member = this._member(actor);
        if (member.id !== plan.creator && !member.roles.includes('admin')) throw new CollaborationError('FORBIDDEN', 'Only the creator or admin can cancel a plan.');
        this._checkRevision(plan, expectedRevision);
        if (plan.status === 'cancelled') return { ...clone(planWithTasks(this, plan)), unchanged: true };
        for (const id of plan.taskIds) {
            const task = this._task(id, planId);
            if (task.status === 'verified' || task.status === 'cancelled') continue;
            this._endLease(task, 'plan_cancelled');
            task.blockedReason = text(reason) || 'cancelled';
            this._touchTask(task, 'cancelled');
        }
        plan.status = 'cancelled'; plan.stateVersion++; plan.updatedAt = this.now();
        this._event('plan.cancelled', actor, { planId, reason: text(reason), revision: plan.revision });
        return clone(planWithTasks(this, plan));
    }

    acquireResourceLease({ resource, owner, ttlMs = undefined, metadata = {} } = {}) {
        const member = this._member(owner);
        const key = requiredKey(resource, 'resource');
        this._cleanupExpired();
        const existing = this.resourceLeases.get(key);
        if (existing) {
            if (existing.owner !== member.id) throw new CollaborationError('LEASE_CONFLICT', `${key} is leased to ${existing.owner}.`, { leaseId: existing.id, owner: existing.owner });
            return this.renewResourceLease({ resource: key, owner: member.id, leaseId: existing.id, ttlMs });
        }
        const ttl = this._leaseMs(ttlMs, this.defaultResourceLeaseMs);
        const at = this.now();
        const lease = { id: this._next('resource-lease'), type: 'resource', resource: key, owner: member.id, acquiredAt: at, expiresAt: at + ttl, ttlMs: ttl, metadata: clone(metadata) };
        this.resourceLeases.set(key, lease);
        this._event('resource_lease.acquired', member.id, { resource: key, leaseId: lease.id, expiresAt: lease.expiresAt });
        return clone(lease);
    }

    renewResourceLease({ resource, owner, leaseId, ttlMs = undefined } = {}) {
        const member = this._member(owner);
        const key = requiredKey(resource, 'resource');
        this._cleanupExpired();
        const lease = this.resourceLeases.get(key);
        if (!lease || lease.id !== leaseId) throw new CollaborationError('LEASE_NOT_FOUND', `No current lease ${leaseId} for ${key}.`);
        this._assertOwner(member.id, lease.owner, 'resource lease');
        const ttl = this._leaseMs(ttlMs, lease.ttlMs);
        lease.ttlMs = ttl;
        lease.expiresAt = this.now() + ttl;
        this._event('resource_lease.renewed', member.id, { resource: key, leaseId: lease.id, expiresAt: lease.expiresAt });
        return clone(lease);
    }

    releaseResourceLease({ resource, owner, leaseId } = {}) {
        const member = this._member(owner);
        const key = requiredKey(resource, 'resource');
        const lease = this.resourceLeases.get(key);
        if (!lease || lease.id !== leaseId) throw new CollaborationError('LEASE_NOT_FOUND', `No current lease ${leaseId} for ${key}.`);
        this._assertOwner(member.id, lease.owner, 'resource lease');
        this.resourceLeases.delete(key);
        this._event('resource_lease.released', member.id, { resource: key, leaseId: lease.id });
        return { released: true, resource: key, leaseId: lease.id };
    }

    listLeases({ type = undefined, owner = undefined } = {}) {
        this._cleanupExpired();
        const leases = [...this.taskLeases.values(), ...this.resourceLeases.values()];
        return leases.filter(lease => (type === undefined || lease.type === type) && (owner === undefined || lease.owner === owner)).map(clone);
    }

    createBarrier({ id = null, actor, members, type = 'all_of', quorum = null, deadlineMs = null, deadlineAt = null } = {}) {
        const creator = this._member(actor).id;
        const barrierId = id ? requiredId(id, 'barrier id') : this._next('barrier');
        if (this.barriers.has(barrierId)) throw new CollaborationError('DUPLICATE_BARRIER', `Barrier ${barrierId} already exists.`);
        if (!BARRIER_TYPES.includes(type)) throw new CollaborationError('INVALID_INPUT', `type must be one of ${BARRIER_TYPES.join(', ')}.`);
        const participants = normalizeMembers(members, [...this.members.keys()]);
        for (const member of participants) this._member(member);
        const required = type === 'all_of' ? participants.length : positiveInteger(quorum, 'quorum');
        if (required > participants.length) throw new CollaborationError('INVALID_INPUT', 'quorum cannot exceed member count.');
        let computedDeadline;
        if (deadlineAt !== null && deadlineAt !== undefined) {
            computedDeadline = finite(deadlineAt);
            if (computedDeadline === null) throw new CollaborationError('INVALID_INPUT', 'deadlineAt must be a finite epoch millisecond.');
        } else {
            computedDeadline = deadlineMs === null || deadlineMs === undefined ? null : this.now() + positiveInteger(deadlineMs, 'deadlineMs');
        }
        if (computedDeadline !== null && (!Number.isSafeInteger(computedDeadline) || computedDeadline <= this.now())) throw new CollaborationError('INVALID_INPUT', 'deadline must be a future epoch millisecond.');
        const barrier = { id: barrierId, type, members: participants, quorum: required, signals: {}, status: 'waiting', deadlineAt: computedDeadline, failureReason: null, revision: 1, createdAt: this.now(), updatedAt: this.now() };
        this.barriers.set(barrierId, barrier);
        this._event('barrier.created', creator, { barrierId, type, members: participants, quorum: required });
        return clone(barrier);
    }

    getBarrier(id) { this._cleanupExpired(); return clone(this._record(this.barriers, id, 'barrier')); }
    listBarriers({ status } = {}) { this._cleanupExpired(); return [...this.barriers.values()].filter(barrier => status === undefined || barrier.status === status).map(clone); }

    signalBarrier({ barrierId, actor } = {}) {
        const member = this._member(actor);
        this._cleanupExpired();
        const barrier = this._record(this.barriers, barrierId, 'barrier');
        if (!barrier.members.includes(member.id)) throw new CollaborationError('FORBIDDEN', `${member.id} is not a member of ${barrier.id}.`);
        if (barrier.status !== 'waiting') throw new CollaborationError('INVALID_STATE', `${barrier.id} is already ${barrier.status}.`);
        if (!barrier.signals[member.id]) barrier.signals[member.id] = { at: this.now() };
        barrier.revision++;
        barrier.updatedAt = this.now();
        const count = Object.keys(barrier.signals).length;
        this._event('barrier.signaled', member.id, { barrierId: barrier.id, count, quorum: barrier.quorum });
        if (count >= barrier.quorum) {
            barrier.status = 'released';
            this._event('barrier.released', null, { barrierId: barrier.id, count });
        }
        return clone(barrier);
    }

    eventLog({ since = null, type = undefined, actor = undefined, limit = null } = {}) {
        let rows = this.events.filter(event =>
            (since === null || event.sequence > since) && (type === undefined || event.type === type) && (actor === undefined || event.actor === actor));
        if (limit !== null) rows = rows.slice(-positiveInteger(limit, 'limit'));
        return rows.map(clone);
    }

    snapshot() {
        this._cleanupExpired();
        return {
            members: this.listMembers(),
            messages: this.listMessages(),
            proposals: this.listProposals(),
            plans: this.listPlans(),
            tasks: this.listTasks(),
            leases: this.listLeases(),
            barriers: this.listBarriers(),
            events: this.eventLog(),
        };
    }
}

function planWithTasks(runtime, plan) {
    return { ...plan, tasks: plan.taskIds.map(id => runtime.tasks.get(taskKey(plan.id, id))).filter(Boolean).map(clone) };
}

export default CollaborationRuntime;
