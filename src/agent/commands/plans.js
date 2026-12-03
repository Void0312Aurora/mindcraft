import { createPlan, revisePlan, actOnPlan, listPlans } from '../mindserver_proxy.js';
import { describePlan, describePlanningState } from '../../mindcraft/plans.js';

const tasksFrom = tasks => String(tasks).trim() ? String(tasks).split('|').map(description => description.trim()) : [];
const result = (res, name) => [res.error, res.plan && describePlan(res.plan, name),
    res.unchanged && 'Nothing changed.'].filter(Boolean).join('\n');

// Coordination changes shared statements, not body actions. Each operation
// names its revision so concurrent turns cannot silently replace commitments.
export const planActions = [
    {
        name: '!createPlan',
        description: 'Record the required planning decision for all agents currently in game. Normally propose a shared plan: required tasks start unassigned, agents claim for themselves, possibly several per task; specify a final meeting and real seconds after approval including return travel. For an explicit temporary plan:null, explain WHY in objective and pass empty tasks and meeting ("", ""), with 1-300 seconds until review after approval. Submit this null proposal with !plan submit and obtain EVERY participant\'s explicit !vote yes; it expires into the same keep/revision vote cycle. Never leave planning unassessed indefinitely. Creation neither votes nor starts work. No hidden teammate state is collected.',
        params: {
            objective: { type: 'string', description: 'Goal for travel, gathering, building, etc.; for explicit null, the reason no shared work plan is needed yet.' },
            tasks: { type: 'string', description: 'Required tasks separated by |, each needing a claimant; "" only for explicit null.' },
            meeting: { type: 'string', description: 'Final meeting: area(x,z,radius) for terrain-height-independent travel, position(x,y,z,radius) when height is required, or a known landmark. Example "area(-800,32,12)". "" only for explicit null. No world verification or automatic movement.' },
            meet_after_seconds: { type: 'int', description: 'Positive real seconds after approval until meeting; for explicit null, 1-300 seconds until review.' },
        },
        perform: async (agent, objective, tasks, meeting, meet_after_seconds) => result(await createPlan({ objective, tasks: tasksFrom(tasks), meeting, meet_after_seconds }), agent.name),
    },
    {
        name: '!revisePlan',
        description: 'Propose a replacement version of a draft or needs_revision plan, explaining why. Approved/review plans must first pass the unanimous revision choice. You may replace explicit null with a work plan, or set objective to a no-plan reason and tasks/meeting to empty strings for a temporary null reviewed within 1-300 seconds after approval. Resets ALL claims, ballots, work and meeting reports; everyone must opt in again. Uses agents currently in game as participants. Does not change anyone\'s physical action.',
        params: {
            plan_id: { type: 'string', description: 'Plan id.' },
            revision: { type: 'int', description: 'Exact revision you have read.' },
            objective: { type: 'string', description: 'Full replacement objective.' },
            tasks: { type: 'string', description: 'Full replacement required tasks, separated by |.' },
            meeting: { type: 'string', description: 'area(x,z,radius), position(x,y,z,radius), or a known landmark. State horizontal versus height-required semantics explicitly.' },
            meet_after_seconds: { type: 'int', description: 'Positive real seconds from new approval to meeting.' },
            reason: { type: 'string', description: 'Why this change is needed.' },
        },
        perform: async (agent, id, revision, objective, tasks, meeting, meet_after_seconds, reason) => result(await revisePlan({ id, revision, objective, tasks: tasksFrom(tasks), meeting, meet_after_seconds, reason }), agent.name),
    },
    {
        name: '!plan',
        description: 'Act on a plan version you have read. claim/release: take or give up ONE task for YOURSELF; any claim change advances revision and invalidates approval (other claims stay). submit: open existing !vote only when ALL required tasks are covered; EVERY participant must explicitly vote yes, abstain is not consent. expire: end an approved plan early and open expiry review. When status is review, keep or revision opens a separate unanimous choice vote; keep extends the same version and preserves reports, revision moves it to draft so !revisePlan can change fields before fresh claims and approval. done/blocked/reopen: report on your claimed task after approval. arrived/leave: report YOUR presence at/departure from the meeting (not world-verified). complete: mark complete only with all claimants done and all participants reporting meeting. cancel: proposer only while present. These operations never start or stop movement, even after approval or a missed meeting. Use an empty task_id for non-task operations.',
        params: {
            plan_id: { type: 'string', description: 'Plan id.' },
            revision: { type: 'int', description: 'Exact current revision; read !plans if stale.' },
            operation: { type: 'string', description: 'claim, release, submit, expire, keep, revision, done, blocked, reopen, arrived, leave, complete, cancel.' },
            task_id: { type: 'string', description: 'task-1 etc. for task operations; otherwise "".' },
            reason: { type: 'string', description: 'Short reason or first-person evidence/obstacle. Required for reports and cancellation.' },
        },
        perform: async (agent, id, revision, operation, task_id, reason) => result(await actOnPlan({ id, revision, operation, task_id, reason }), agent.name),
    },
];

export const planQueries = [{
    name: '!plans',
    description: 'Read the current shared plan board, revisions, meeting place/time, unclaimed work and member reports. Consult this before repeating a regroup-point or assignment question. Death ends approval and requires review; respawn does not approve the old plan. No teammate locations or hidden world state are collected. Work and arrivals are self-reported, not proof. Read a new revision before claiming or changing it.',
    perform: async agent => {
        const res = await listPlans();
        if (res.error) return res.error;
        return [describePlanningState(res.planning), ...res.plans.map(p => describePlan(p, agent.name))].join('\n\n');
    },
}];
