import {
    createCoordinationTask, markCoordinationReady, claimCoordinationTask,
    startCoordinationTask, heartbeatCoordinationTask, blockCoordinationTask,
    verifyCoordinationTask, createCoordinationBarrier, signalCoordinationBarrier,
    getCoordinationState,
} from '../mindserver_proxy.js';

const parseJson = (value, fallback) => {
    if (value === undefined || value === null || String(value).trim() === '') return fallback;
    try { return JSON.parse(String(value)); }
    catch { return { __error: 'Expected a JSON object/array.' }; }
};
const reply = result => result?.error || JSON.stringify(result?.result ?? result);

export const coordinationActions = [
    {
        name: '!taskCreate',
        description: 'Create a typed coordination task. This records an objective and acceptance evidence; it does not execute a body action.',
        params: {
            id: { type: 'string', description: 'Stable task id.' },
            objective: { type: 'string', description: 'Short objective.' },
            capabilities_json: { type: 'string', optional: true, description: 'JSON array of required capability tags.' },
            acceptance_json: { type: 'string', optional: true, description: 'JSON array of evidence requirements.' },
            dependencies_json: { type: 'string', optional: true, description: 'JSON array of task ids.' },
            priority: { type: 'int', optional: true, description: 'Integer priority.' },
            deadline_at: { type: 'int', optional: true, description: 'Future epoch milliseconds.' },
        },
        perform: async (_agent, id, objective, capabilities_json = '[]', acceptance_json = '[]', dependencies_json = '[]', priority = 0, deadline_at = null) => {
            const capabilities = parseJson(capabilities_json, []);
            const acceptance = parseJson(acceptance_json, []);
            const dependencies = parseJson(dependencies_json, []);
            if (capabilities?.__error || acceptance?.__error || dependencies?.__error)
                return 'Invalid JSON in task fields.';
            return reply(await createCoordinationTask({ id, objective, capabilities, acceptance, dependencies, priority, deadlineAt: deadline_at }));
        },
    },
    {
        name: '!taskReady',
        description: 'Mark a typed coordination task ready after its dependencies are verified.',
        params: { id: { type: 'string' }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, expectedRevision) => reply(await markCoordinationReady({ id, expectedRevision })),
    },
    {
        name: '!taskClaim',
        description: 'Claim a ready coordination task and receive a lease.',
        params: { id: { type: 'string' }, ttl_ms: { type: 'int', optional: true }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, ttlMs, expectedRevision) => reply(await claimCoordinationTask({ id, ttlMs, expectedRevision })),
    },
    {
        name: '!taskStart',
        description: 'Start a claimed coordination task and bind an action id.',
        params: { id: { type: 'string' }, lease_id: { type: 'string' }, action_id: { type: 'string', optional: true }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, leaseId, actionId, expectedRevision) => reply(await startCoordinationTask({ id, leaseId, actionId, expectedRevision })),
    },
    {
        name: '!taskHeartbeat',
        description: 'Renew a running coordination task lease and action heartbeat.',
        params: { id: { type: 'string' }, lease_id: { type: 'string' }, action_id: { type: 'string', optional: true }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, leaseId, actionId, expectedRevision) => reply(await heartbeatCoordinationTask({ id, leaseId, actionId, expectedRevision })),
    },
    {
        name: '!taskBlock',
        description: 'Report a typed task blocker and release its lease for retry or reassignment.',
        params: { id: { type: 'string' }, reason: { type: 'string' }, lease_id: { type: 'string', optional: true }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, reason, leaseId, expectedRevision) => reply(await blockCoordinationTask({ id, reason, leaseId, expectedRevision })),
    },
    {
        name: '!taskVerify',
        description: 'Submit JSON evidence for a task; the kernel verifies acceptance requirements before completion.',
        params: { id: { type: 'string' }, evidence_json: { type: 'string' }, lease_id: { type: 'string', optional: true }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, evidence_json, leaseId, expectedRevision) => {
            const evidence = parseJson(evidence_json, []);
            if (evidence?.__error || !Array.isArray(evidence)) return 'evidence_json must be a JSON array.';
            return reply(await verifyCoordinationTask({ id, evidence, leaseId, expectedRevision }));
        },
    },
    {
        name: '!barrierCreate',
        description: 'Create an all-of or quorum coordination barrier.',
        params: { id: { type: 'string' }, type: { type: 'string', optional: true }, members_json: { type: 'string' }, quorum: { type: 'int', optional: true }, deadline_at: { type: 'int', optional: true } },
        perform: async (_agent, id, type = 'all_of', members_json, quorum = null, deadlineAt = null) => {
            const members = parseJson(members_json, []);
            if (members?.__error || !Array.isArray(members)) return 'members_json must be a JSON array.';
            return reply(await createCoordinationBarrier({ id, type, members, quorum, deadlineAt }));
        },
    },
    {
        name: '!barrierSignal',
        description: 'Signal your membership in a coordination barrier.',
        params: { id: { type: 'string' }, expected_revision: { type: 'int', optional: true } },
        perform: async (_agent, id, expectedRevision) => reply(await signalCoordinationBarrier({ id, expectedRevision })),
    },
    {
        name: '!coordinationState',
        description: 'Read typed coordination tasks, barriers and event history available to the current run.',
        params: {},
        perform: async () => reply(await getCoordinationState()),
    },
];
