const clone = value => value === undefined ? undefined : structuredClone(value);
export const COORDINATION_COMMANDS = Object.freeze(['plan.create','plan.revise','plan.commit','task.commit','task.claim','task.renew','task.release','task.retry','task.block','task.fail','task.cancel','task.verify','message.send']);
export const COORDINATION_QUERIES = Object.freeze(['goal.get','goal.list','plan.get','plan.list','task.get','task.list','message.inbox','events','command.status','coordinator.state']);
export const BODY_TOOLS = Object.freeze(['collect','dig','craft','place','wait','navigate','swim']);
export const QUERY_SCOPES = Object.freeze({query_sight:'sight',query_resources:'resources',query_collection:'collection',query_crafting:'crafting',query_placement:'placement'});
const protectedFields = new Set(['owner','actor','actorId','authority','lease','leaseId','fence','epoch','verification','verified','evidence','evidenceIds','roles','identity','runtimeGeneration','capability']);
export function toolError(code, message, details = {}) { return Object.assign(new Error(message), { code, details }); }
export function rejectProtected(input, path = 'input') {
    if (!input || typeof input !== 'object') return;
    for (const [key, value] of Object.entries(input)) {
        if (protectedFields.has(key)) throw toolError('PROTECTED_COORDINATION_FIELD', `${path}.${key} is host-controlled.`, { field: `${path}.${key}` });
        if (value && typeof value === 'object') rejectProtected(value, `${path}.${key}`);
    }
}
export function coordinationInput(input = {}, {runId, goalId, query = false} = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw toolError('INVALID_COORDINATION_INPUT','coordination input must be an object.');
    const allowed = query ? COORDINATION_QUERIES : COORDINATION_COMMANDS;
    if (!allowed.includes(input.type)) throw toolError('COORDINATION_TOOL_NOT_ALLOWED', `Tool type ${input.type} is not exposed.`, { allowed });
    const keys = query ? ['type','ref','filter'] : ['type','ref','payload','expectedRevision'];
    for (const key of Object.keys(input)) if (!keys.includes(key)) throw toolError('INVALID_COORDINATION_FIELD',`Unexpected coordination field ${key}.`);
    rejectProtected(input.payload ?? {});
    rejectProtected(input.ref ?? {},'ref');
    const ref = { ...clone(input.ref ?? {}), runId };
    if (input.ref?.runId !== undefined && input.ref.runId !== runId) throw toolError('RUN_MISMATCH','Model task reference belongs to another run.');
    if (input.ref?.goalId !== undefined && input.ref.goalId !== goalId) throw toolError('GOAL_MISMATCH','Model goal reference differs from this controller goal.');
    ref.goalId = goalId;
    return { type: input.type, ref, ...(query ? {filter:clone(input.filter ?? {})} : {payload:clone(input.payload ?? {}),expectedRevision:input.expectedRevision}) };
}
export function bodyTaskRef(choice, runId, goalId = null) {
    rejectProtected(choice);
    const supplied = choice.taskRef ?? choice.input?.taskRef ?? {planId:choice.input?.planId,taskId:choice.input?.taskId,goalId:choice.input?.goalId};
    if (goalId && supplied?.goalId !== undefined && supplied.goalId !== goalId) throw toolError('GOAL_MISMATCH','Body TaskRef belongs to another root goal.');
    if (supplied?.runId !== undefined && supplied.runId !== runId) throw toolError('RUN_MISMATCH','Body TaskRef belongs to another run.');
    if (typeof supplied?.planId !== 'string' || !supplied.planId.trim() || typeof supplied?.taskId !== 'string' || !supplied.taskId.trim()) throw toolError('TASK_REF_REQUIRED','Every body action requires explicit planId and taskId.');
    return {runId,...(goalId?{goalId}:{}),planId:supplied.planId,taskId:supplied.taskId};
}
export const GOAL_COORDINATION_PROTOCOL = Object.freeze({
    envelope: { kind: 'coordination', input: { type: 'COMMAND_NAME', ref: { planId: 'PLAN_ID', taskId: 'TASK_ID_IF_REQUIRED' }, payload: {}, expectedRevision: 'current revision when required' } },
    taskDefinition: { id: 'stable ID', description: 'your observable subgoal', assignee: 'participant ID or null', dependencies: ['other task IDs in this plan'], acceptance: ['typed criteria'], preconditions: ['typed current conditions before body actions'], holds: ['typed facts protected only after this task is verified'], verificationMode: 'historical or hold' },
    payloads: {
        'plan.create': '{objective:string,members:[participant IDs],tasks:[taskDefinition]}; choose ref.planId. The controller binds the current root goal.',
        'plan.revise': '{tasks:[complete revised task definitions],objective?,members?}; expectedRevision is the current PLAN revision. No active leases or draining SDK operations may exist.',
        'plan.commit': '{accepted?:boolean,note?:string}; each plan member explicitly commits the current PLAN revision with expectedRevision.',
        'task.commit': '{accepted?:boolean,note?:string,expectedPlanRevision?:number}; expectedRevision is the current TASK revision.',
        'task.claim': '{ttlMs?:integer,expectedPlanRevision?:number}; only ready, explicitly committed tasks with verified dependencies can be claimed. Use current TASK expectedRevision. Lease TTL default is 30000ms, maximum 600000ms; elapsed model/API time also consumes this wall-clock lease. Expired leases are not automatically renewed.',
        'task.renew': '{ttlMs?:integer}; explicitly renew before expiry if wanted. No automatic renewal occurs.',
        'task.release': '{}; release only your own lease, without erasing historical completion.',
        'task.retry': '{expectedPlanRevision?:number}; expectedRevision is the blocked/failed TASK revision. Retry changes state but does NOT claim or execute.',
        'task.block': '{reason:string}; blocks your claimed task. Inspect partial world effects before deciding recovery.',
        'task.fail': '{reason:string}; marks your claimed task failed, without a scripted fallback.',
        'task.cancel': '{reason?:string}; only creator, assignee, own lease holder or admin may cancel, never another agent owned lease; verified history is immutable.',
        'task.verify': '{} only; controller supplies its actual lease. Authority reads fresh world facts; no goalSatisfied/verified/evidence/proof fields.',
        'message.send': '{id:string,recipientIds:[participant IDs],content:string,taskRefs?:[{runId,planId,taskId}]}; choose a unique message ID. No PlanRef is required (ref:{} is valid before a plan exists). Sender and delivery/ACK state are host bound.',
    },
    predicates: {
        common: 'All criteria require type, dimension and subject. subject can be one participant ID, each, any, or aggregate (inventory only). IDs are local to each task criterion array; root acceptance/constraints IDs are globally unique. Inventory min/max/maxDamage are non-negative safe integers; health/food require at least one finite min or max. Position target x/y/z must be finite numbers, never null; block position x/y/z must be safe integers. Use exact item/block names.',
        inventory: '{type:"inventory",subject,dimension,item:string,min?:number,max?:number,maxDamage?:number}',
        position: '{type:"position",subject,dimension,target:{x,y,z},radius:number}',
        health: '{type:"health",subject,dimension,min?:number,max?:number}',
        food: '{type:"food",subject,dimension,min?:number,max?:number}',
        block: '{type:"block",subject,dimension,position:{x,y,z},block:string}',
    },
    revisions: 'Plan revision versions graph/spec; Task revision versions task state; specRevision versions task definition. Query current state after stale/CAS errors; never guess, auto-retry or replace a goal.',
});
export const GOAL_TOOLS = Object.freeze({
    coordination:'input:{type,ref:{planId,taskId?},payload,expectedRevision?}. Allowlist: '+COORDINATION_COMMANDS.join(', ')+'. plan.create/revise tasks use acceptance/preconditions/holds typed criteria; verificationMode historical|hold. Create/revise your own DAG, dependencies, assignments and criteria. Commit and claim explicitly. Only controller-owned leases are used; never send owner/actor/lease/fence/evidence/verdict. Historical verified is a completed past event; hold means current delivery/invariant must remain true. Actions do not auto-retry or verify tasks.',
    coordination_query:'input:{type,ref?,filter?}. Read-only allowlist: '+COORDINATION_QUERIES.join(', ')+'. Paginate facts explicitly; task.get preserves complete definition. No query grants execution.',
    observe:'input:{scope:self|full|nearby|blocks,blocks?:[{x,y,z}]}. Fresh observations. No resource/recipe strategy is supplied.',
    query_sight:'input:{target:{x,y,z},maxDistance?:4.5}. One eye-to-target-center ray, max8. FirstHit/position/name/intersection facts at context.sight; you decide whether to inspect or clear.',
    query_resources:'input:{center?,radius?,minDy?,maxDy?,blockNames?:[exact names] OR nameIncludes?:literal substring string,visibleOnly?,maxResults?,offset?}. Inclusive square scan; (2*radius+1)^2*(maxDy-minDy+1) must be <=8192 block reads; maxResults<=64. Loaded block discovery with explicit bounds and paging; no silent clamping. Drop entities are not inventory. Context.resources contains actual report.',
    query_collection:'input:{target:{x,y,z},operation?:collect|dig,tool?:hand|held|item name,toolSlot?,handSlot?}. One integer block and all reach/visibility/tool/drop facts at context.collection.',
    query_crafting:'input:{item,crafts?,recipeId?,craftingTablePosition?,offset?,maxRecipes?}. Actual catalog including infeasible recipes, inputs and workstations at context.crafting. Choose exact recipeId; crafts is repetitions, not output count.',
    query_placement:'input:{target:{x,y,z},blockType,referencePosition?}. Air/support/held item/reach/collision facts at context.placement. No location is selected for you.',
    terrain_query:'input:{bbox:{minX,maxX,minZ,maxZ},resolution?}. Loaded surface facts; unknown is not physical impossibility. Ground y is foot y minus one.',
    route_plan:'input:{waypoints:[{x,z,y:number|null,tolerance?:number}]}. Store YOUR route proposal, without movement.',
    route_edit:'input:{baseRevision,operations:[{op:insert,after,waypoint}|{op:replace,index,waypoint}|{op:remove,index}]}. Explicit edit, no route replacement or movement by program.',
    route_preview:'input:{target:{x,y,z}|index,range?,timeoutMs?}. Fresh real local Pathfinder preview. No movement; y is foot height, null needs queried terrain.',
     navigate:'taskRef:{planId,taskId},input:{target:{x,y,z}|index,range?,timeoutMs?,previewTimeoutMs?}. Your target, gated by fresh preview; no fallback. range is arrival radius, not travel distance.',
     swim:'taskRef:{planId,taskId},input:{target:{x,y,z},mode?:target|surface|exit,range?,timeoutMs?,floatAfterMs?,minOxygen?,minHealth?,requireWater?}. Surface swimming only: surface rises vertically in place (target is not arrival); target swims toward your foot-position target; exit also requires dry grounded arrival. No diving, shore search, pathfinding, digging or retry. Target within 64 blocks; range (0,8]; floatAfterMs 0..60000 default30000, minOxygen 3..19 default6, minHealth 1..20 default4. Risk interrupts forward motion, tries vertical surfacing and returns failed with facts. Successful wet arrival can hold only jump during the bounded float budget; self.locomotionSupport shows it. Next body/stop/pause takes over. An action success is not Task or Root verification.',
    collect:'taskRef:{planId,taskId},input:{target,block,tool OR toolSlot REQUIRED,handSlot?,pickup:{item,minCount},pickupWaitMs?,timeoutMs?}. Explicitly choose hand, held, a tool name or observed toolSlot. ONE block, no search or automatic drop chase. Partial failure may have changed world; inspect then decide.',
    dig:'taskRef:{planId,taskId},input:{target,block,tool OR toolSlot REQUIRED,handSlot?,timeoutMs?}. Explicitly choose hand, held, a tool name or observed toolSlot. Break exactly the selected block; no pickup promise.',
    craft:'taskRef:{planId,taskId},input:{item,recipeId,crafts,craftingTablePosition?,timeoutMs?}. Choose recipe and station yourself. No dependency/recipe expansion.',
    place:'taskRef:{planId,taskId},input:{target,blockType,referencePosition?,timeoutMs?}. One selected placement with current physical checks.',
    wait:'taskRef:{planId,taskId},input:{durationMs,timeoutMs?}. Bounded body wait using your explicitly claimed task.',
    verify_goal:'input:{} only. Request Authority current-world acceptance for the immutable ROOT contract. Child task history or your reports do not prove root completion.',
    report_blocked:'input:{reason}. End as blocked, never as success.',
    stop:'input:{reason}. End without declaring root success.',
});
export const TASK_TOOLS = GOAL_TOOLS;
