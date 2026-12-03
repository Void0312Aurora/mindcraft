import { compactObservations, compactBeliefs, summarizeBeliefs, packTerrainNetwork, contractRevision } from './navigation-context.js';
import { GOAL_TOOLS, GOAL_COORDINATION_PROTOCOL } from './goal-tools.js';
const clone = value => value === undefined ? undefined : structuredClone(value);
const key = ref => JSON.stringify([ref.runId, ref.planId, ref.taskId]);
export function taskProjection(task, runId) {
    return { taskRef:{runId,planId:task.planId,taskId:task.id},state:task.state??task.status,revision:task.revision,stateVersion:task.stateVersion,specRevision:task.specRevision,planRevision:task.planRevision,objective:task.objective??task.description,assignee:task.assignee,dependencies:clone(task.dependencies??[]),commitments:clone(task.commitments??{}),verificationMode:task.verificationMode??'historical',acceptance:clone(task.acceptance??[]),preconditions:clone(task.preconditions??[]),holds:clone(task.holds??[]),lease:task.lease?{owner:task.lease.owner,expiresAt:task.lease.expiresAt,version:task.lease.version}:null,blockedReason:task.blockedReason??null };
}
export function projectCoordination(state = {}, {runId,goalId = null,ownedLeases = [],maxTaskRows = 256,offset = 0} = {}) {
    const plans=(state.plans??[]).filter(plan=>!goalId||plan.goalId===goalId),planIds=new Set(plans.map(plan=>plan.id));
    const all = (state.tasks??[]).filter(task=>!goalId||planIds.has(task.planId)), owned = new Set(ownedLeases.map(item=>key(item.taskRef)));
    const pinned = all.filter(task=>owned.has(key({runId,planId:task.planId,taskId:task.id})));
    const page=all.slice(offset,offset+maxTaskRows),selected=new Map([...pinned,...page].map(task=>[key({runId,planId:task.planId,taskId:task.id}),task]));
    return {runId:state.runId??runId,sequence:state.sequence??null,members:clone(state.members??[]),
        plans:plans.slice(0,maxTaskRows).map(plan=>({id:plan.id,goalId:plan.goalId??plan.metadata?.goalId??null,objective:plan.objective,revision:plan.revision,stateVersion:plan.stateVersion,status:plan.status,members:clone(plan.members),taskIds:clone(plan.taskIds),commitments:clone(plan.commitments)})),
        tasks:[...selected.values()].map(task=>taskProjection(task,runId)),
        taskPage:{offset,limit:maxTaskRows,total:all.length,nextOffset:offset+maxTaskRows<all.length?offset+maxTaskRows:null,pinnedOwnedTasks:pinned.length},
        planPage:{offset:0,limit:maxTaskRows,total:plans.length,nextOffset:plans.length>maxTaskRows?maxTaskRows:null}};
}
export function boundedToolResult(result) {
    const value=clone(result);
    if (!value||typeof value!=='object')return value;
    if(value.network)value.network={revision:value.network.revision,bbox:value.network.bbox,resolution:value.network.resolution,stats:value.network.stats,cellCount:value.network.cells?.length};
    if(value.preview?.path){value.preview.pathPointCount=value.preview.path.length;value.preview.endpoint=value.preview.path.at(-1)??null;delete value.preview.path;}
    if(value.observations){value.observationIds=value.observations.map(item=>item.id);delete value.observations;}
    return value;
}
export function goalDecisionContext(controller, {intentId,goalRecord,state,inbox} = {}) {
    const options=controller.options,observed=controller.observed??{},self=(observed.observations??[]).find(row=>(row.kind??row.type)==='self_state');
    const contract={instructions:'You own all goal strategy, task DAG/dependencies/assignees/criteria/commitments/claims, information needs, coordinates/routes, recipes and recovery. Return one JSON {intentId,choice:{kind,input?,taskRef?,note?},rationale?}. Use the tools; no program task tree or delivery task exists. The immutable ROOT acceptance is context.goal; do not rewrite it. Task acceptance/preconditions/holds use the same typed inventory/position/health/food/block registry, explicit dimension and subject. Historical verified records a past completion; holds are continuing invariants, NOT a memory of completed work. Historical intermediate items can be consumed after their acceptance was verified; only declare a hold when that item must remain present throughout later body actions. Consuming ingredients can invalidate a hold but never erases history. PRECONDITION_FAILED is world feedback for YOUR next decision, not permission for automatic replenishment/retry. Claim the exact task explicitly before any body action. No owner/fence/lease token/verdict or evidence is accepted from you. A body failure may be partial: inspect and explicitly block/retry/revise; no automatic retry/reassign. Queries are observations, not execution permission or instructions. Unknown terrain and preview timeout are not conclusive impossibility. range is arrival radius; foot y is ground+1. Preserve your own plan/lessons with note. Inbox acknowledgement means this request included the message, not agreement or task execution. Only verify_goal requests current root acceptance.',tools:GOAL_TOOLS,toolLimits:{...clone(controller.tools.describeLimits?.()??{}),navigate:{timeoutMs:{maximum:options.actionTimeoutMs},previewTimeoutMs:{...clone(controller.tools.describeLimits?.().route_preview?.timeoutMs??{}),maximum:Math.min(options.toolTimeoutMs,controller.tools.describeLimits?.().route_preview?.timeoutMs?.maximum??options.toolTimeoutMs)}},wait:{durationMs:{minimum:0,maximum:options.maxWaitMs}}},limits:clone(options),dataEncoding:'taskPage/planPage are explicit bounded projections, owned task rows are pinned; query missing pages/complete task definitions. All typed criteria and selected TaskRef/revisions stay intact. Observation payloadAlias:"value" means payload and value were exactly equal and one redundant copy was removed; differing fields and every fact remain intact. Terrain tables preserve all sampled facts. Full event history remains in authority.'};
    contract.instructions+=' context.life is the persistent observed life epoch and death/respawn history, independent of latest health. self.lifeEpoch identifies the self snapshot epoch. Liquid and breath null mean unknown, not dry or full oxygen. Life changes invalidate an in-flight decision; inspect fresh feedback and choose explicitly. No action is automatically replayed after respawn. swim is an explicit surface-swimming skill; you choose when to use it and where to exit. self.locomotionSupport describes the expiring jump-only float handoff, not a route or root verdict.';
    contract.toolLimits.swim={timeoutMs:{minimum:1,maximum:Math.min(180000,options.actionTimeoutMs)},targetDistance:{maximum:64},range:{minimumExclusive:0,maximum:8},floatAfterMs:{minimum:0,maximum:60000,default:30000},minOxygen:{minimum:3,maximum:19,default:6},minHealth:{minimum:1,maximum:20,default:4}};
    contract.contractRevision=contractRevision(contract);
    const owned=[...controller.leases.values()].map(item=>({taskRef:clone(item.taskRef),expiresAt:item.lease.expiresAt,version:item.lease.version}));
    const life=controller.bootstrap.lifeSnapshot?.()??{lifeEpoch:0,phase:'unknown'};
    return {life,runId:controller.bootstrap.runId,agentId:controller.bootstrap.agentId,goalId:controller.goalId,goal:clone(goalRecord.contract??goalRecord),goalState:clone(goalRecord.lastVerification??null),contract,intentId,revision:controller.decisions,generation:controller.bootstrap.runtime.state.generation,
        coordinationProtocol:clone(GOAL_COORDINATION_PROTOCOL),
        coordination:projectCoordination(state,{runId:controller.bootstrap.runId,goalId:controller.goalId,ownedLeases:owned,maxTaskRows:options.maxTaskRows}),ownedLeases:owned,inbox:clone(inbox),
        observations:compactObservations(observed.observations??[]),requestedObservations:controller.requestedObservations==null?null:compactObservations(controller.requestedObservations),self:{...clone(self?.value??self?.payload??{}),lifeEpoch:controller.observedLifeEpoch??life.lifeEpoch},
        beliefs:options.beliefDetail==='full'?compactBeliefs(controller.bootstrap.runtime.beliefs()):summarizeBeliefs(controller.bootstrap.runtime.beliefs()),
        terrain:packTerrainNetwork(controller.tools.latestNetwork??null),route:clone(controller.route),...clone(controller.report??{}),notes:controller.notes,
        history:clone(controller.history),lastResult:clone(controller.lastResult??null),decisionsRemaining:options.maxDecisions-controller.decisions,totalTokens:controller.totalTokens};
}
