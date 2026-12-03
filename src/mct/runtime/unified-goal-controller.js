import { createId } from '../core/ids.js';
import { NavigationTools } from '../planning/navigation-tools.js';
import { validateSurfaceRouteDecision } from '../planning/surface-route-decision.js';
import { normalizeUsage } from '../adapters/model/model-gateway.js';
import { requireCoordinationResult } from '../coordination/task-ref.js';
import { goalIdentity, normalizeGoalOptions } from './goal-options.js';
import { GOAL_TOOLS, BODY_TOOLS, QUERY_SCOPES, coordinationInput, bodyTaskRef, rejectProtected, toolError } from './goal-tools.js';
import { goalDecisionContext, projectCoordination, boundedToolResult } from './goal-context.js';
const clone=value=>value===undefined?undefined:structuredClone(value);
const key=ref=>JSON.stringify([ref.runId,ref.planId,ref.taskId]);
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const unwrap=event=>{let item=event;while(item?.payload?.event?.type)item=item.payload.event;return item;};
const failure=(code,message,details={})=>({ok:false,status:'failed',reason:code,error:{code,message,...details}});

/** One agent session for one immutable authority-owned root goal. Every task,
 * dependency, claim, retry and body target is an explicit model decision. */
export class UnifiedGoalController {
    constructor({bootstrap,goalId=null,now=()=>Date.now(),onEvent=null,tools=null,groupBudget=null,...options}={}) {
        if(!bootstrap?.decide||!bootstrap?.admitIntent||!bootstrap?.runtime?.coordination)throw new TypeError('Explicit production decision/runtime/coordination ports are required.');
        this.bootstrap=bootstrap;this.port=bootstrap.runtime.coordination;this.goalId=goalId;this.now=now;this.onEvent=onEvent;
        this.options=normalizeGoalOptions(options);this.tools=tools??new NavigationTools({worldAdapter:bootstrap.worldAdapter,now,maxCells:this.options.maxTerrainCells});
        this.groupBudget=groupBudget;this.status='created';this.listeners=new Set();this.events=[];this.history=[];this.notes='';this.route={revision:0,waypoints:[]};this.report={};this.leases=new Map();this.ownedIntentIds=new Set();this.decisions=0;this.totalTokens=0;this.elapsedActiveMs=0;this.pendingClaims=new Set();
    }
    subscribe(listener){this.listeners.add(listener);return()=>this.listeners.delete(listener);}
    _event(type,payload={}){const event={id:createId('goal-event'),type:'autonomy.goal.'+type,at:this.now(),runId:this.bootstrap.runId,source:'mct.unified-goal-controller',payload:clone(payload)};this.events.push(event);if(this.events.length>256)this.events.shift();this.bootstrap.recordDecisionEvent?.(event.type,event.payload);try{this.onEvent?.(clone(event));}catch{}for(const listener of this.listeners){try{listener(clone(event));}catch{}}return event;}
    snapshot(){return clone({goalId:this.goalId,status:this.status,goal:this.goal,notes:this.notes,route:this.route,history:this.history,lastResult:this.lastResult,result:this.result,decisions:this.decisions,totalTokens:this.totalTokens,ownedLeases:[...this.leases.values()].map(({taskRef,lease})=>({taskRef,expiresAt:lease.expiresAt,version:lease.version}))});}
    run(goal=this.goalId,{signal}={}) {
        if(this.status==='running'||this.status==='pausing')throw new Error('This goal controller already has a running session.');
        if(this.pendingClaims.size)throw toolError('CLAIM_DRAINING','Previous session claim receipts are still being drained.');
        const id=goalIdentity(goal,this.goalId);
        if(this.goalId&&id!==this.goalId)throw toolError('GOAL_IMMUTABLE','A controller session stays on its original root goal.');
        if(this.bootstrap.runtime.state.status!=='running')throw new Error('Goal controller requires a running Runtime.');
        this.goalId=id;this.controller=new AbortController();this.pauseRequested=false;this.startedAt=this.now();this.deadlineAt=this.startedAt+Math.max(1,this.options.maxDurationMs-this.elapsedActiveMs);this.status='running';
        const abort=()=>this.controller.abort(signal.reason??'cancelled');if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
        const timer=setTimeout(()=>this.controller.abort('duration_budget_exhausted'),Math.max(1,this.deadlineAt-this.now()));
        const off=this.bootstrap.runtime.subscribe(event=>{const item=unwrap(event);if(['runtime.pause_requested','runtime.paused'].includes(item?.type)){this.pauseRequested=true;this.controller.abort('runtime_paused');}else if(['runtime.stop_requested','runtime.stopped'].includes(item?.type))this.controller.abort('runtime_stopped');});
        const offLife=this.bootstrap.subscribe?.(event=>{if(event.type==='bootstrap.life_changed'){this.decisionAbort?.abort('life_changed');this._cancelOwned('life_changed');}});
        this.completion=this._run().finally(()=>{clearTimeout(timer);off();offLife?.();signal?.removeEventListener('abort',abort);this.elapsedActiveMs+=this.now()-this.startedAt;});return this.completion;
    }
    async pause(reason='pause_requested'){this.pauseRequested=true;if(this.status==='running'){this.status='pausing';this.controller.abort(reason);this._cancelOwned(reason);return this.completion;}this.status='paused';return this.snapshot();}
    resume({signal}={}){if(this.status!=='paused')throw toolError('NOT_PAUSED','Resume requires a paused goal session.');return this.run(this.goalId,{signal});}
    async stop(reason='stop_requested'){this.pauseRequested=false;this.controller?.abort(reason);this._cancelOwned(reason);return this.completion??this.snapshot();}
    _cancelOwned(reason){for(const id of this.ownedIntentIds)this.bootstrap.runtime.cancelIntent(id,reason);}
    _life(){return this.bootstrap.lifeSnapshot?.()??{lifeEpoch:0,phase:'unknown'};}
    _assertLife(epoch=this.decisionLifeEpoch,{body=false}={}){const life=this._life();if(epoch!==undefined&&epoch!==life.lifeEpoch)throw toolError('STALE_LIFE_DECISION','Life changed after the decision context was captured.',{expectedLifeEpoch:epoch,actualLifeEpoch:life.lifeEpoch});if(body&&['dead','respawning'].includes(life.phase))throw toolError('LIFE_NOT_READY','Body and coordination changes require a living stage.',{phase:life.phase});}
    _check(){if(this.controller.signal.aborted)throw toolError('CANCELLED',String(this.controller.signal.reason??'cancelled'));if(this.now()>=this.deadlineAt){this.controller.abort('duration_budget_exhausted');throw toolError('CANCELLED','duration_budget_exhausted');}if(this.bootstrap.runtime.state.status!=='running')throw toolError('CANCELLED','runtime_not_running');this._assertLife();}
    _call(operation,timeoutMs,code='TOOL_TIMEOUT'){
        this._check();const signal=this.controller.signal,lifeSignal=this.decisionAbort?.signal,child=new AbortController();return new Promise((resolve,reject)=>{
            let settled=false;const finish=(fn,value)=>{if(settled)return;settled=true;clearTimeout(timer);signal.removeEventListener('abort',abort);lifeSignal?.removeEventListener('abort',lifeAbort);fn(value);};
            const abort=()=>{child.abort(signal.reason);finish(reject,toolError('CANCELLED',String(signal.reason??'cancelled')));};
            const lifeAbort=()=>{child.abort('life_changed');finish(reject,toolError('STALE_LIFE_DECISION','Life changed while the selected operation was in flight.'));};
            const remaining=this.deadlineAt-this.now();const timer=setTimeout(()=>{if(remaining<=timeoutMs){this.controller.abort('duration_budget_exhausted');return;}child.abort(code);finish(reject,toolError(code,code));},Math.max(1,Math.min(timeoutMs,remaining)));
            signal.addEventListener('abort',abort,{once:true});lifeSignal?.addEventListener('abort',lifeAbort,{once:true});if(lifeSignal?.aborted){lifeAbort();return;}Promise.resolve().then(()=>{this._check();return operation(child.signal);}).then(value=>finish(resolve,value),error=>finish(reject,error));
        });
    }
    async _query(type,ref,filter={}){return requireCoordinationResult(await this.port.query({type,ref:{...ref,goalId:this.goalId},filter}));}
    async _command(type,ref,payload={},expectedRevision){return requireCoordinationResult(await this.port.command({commandId:createId('goal-command'),type,ref:{...ref,goalId:this.goalId},payload,expectedRevision}));}
    async _ack(messageId,stage){await this._command('message.ack',{runId:this.bootstrap.runId},{messageId,stage});if(stage==='consumed')this.inboxPending?.delete(messageId);else if(this.inboxPending?.has(messageId))this.inboxPending.get(messageId).acknowledgements[this.bootstrap.agentId]={stage};}
    async _mail(){
        this.inboxPending??=new Map();this.inboxCursor??=0;
        for(let page=0;page<8&&this.inboxPending.size<this.options.maxInboxMessages;page++){
            const limit=this.options.maxInboxMessages-this.inboxPending.size;
            const value=await this._query('message.inbox',{runId:this.bootstrap.runId},{afterSequence:this.inboxCursor,limit});
            const batch=Array.isArray(value)?value:value.messages??[];if(!batch.length)break;
            for(const message of batch){this.inboxCursor=Math.max(this.inboxCursor,message.sequence??0);if(message.acknowledgements?.[this.bootstrap.agentId]?.stage!=='consumed')this.inboxPending.set(message.id,clone(message));}
            if(batch.length<limit)break;
        }
        return [...this.inboxPending.values()].slice(0,this.options.maxInboxMessages);
    }
    async _context(intentId){
        const [goalRecord,state,messages]=await Promise.all([this._query('goal.get',{runId:this.bootstrap.runId,goalId:this.goalId}),this._query('coordinator.state',{runId:this.bootstrap.runId}),this._mail()]);this._check();
        this.goal=clone(goalRecord.contract??goalRecord);
        for(const [id,owned]of this.leases){const task=state.tasks?.find(item=>item.id===owned.taskRef.taskId&&item.planId===owned.taskRef.planId);if(!task?.lease||task.lease.id!==owned.lease.id||task.lease.fence!==owned.lease.fence){this.leases.delete(id);this._event('lease_lost',{taskRef:owned.taskRef});}}
        const inbox=(Array.isArray(messages)?messages:messages.messages??[]).filter(message=>message.acknowledgements?.[this.bootstrap.agentId]?.stage!=='consumed');
        for(const message of inbox)if(!message.acknowledgements?.[this.bootstrap.agentId])await this._ack(message.id,'received');
        this._check();if(this.observedLifeEpoch!==this._life().lifeEpoch)await this._observe();return goalDecisionContext(this,{intentId,goalRecord,state,inbox});
    }
    async _observe(){const epoch=this._life().lifeEpoch,result=await this._call(signal=>this.bootstrap.observe({scope:'self',signal}),this.options.toolTimeoutMs);this._check();this.observed=result;this.observedLifeEpoch=epoch;return result;}
    _remember(decision,result){this.lastResult=boundedToolResult(result);this.history.push({decisionId:decision.id,choice:clone(decision.choice),result:clone(this.lastResult)});this.history=this.history.slice(-this.options.historyLimit);}
    async _charge(usage,requestId=null){const normalized=normalizeUsage(usage);if(!Number.isFinite(normalized.totalTokens)||normalized.totalTokens<0)return false;this.totalTokens+=normalized.totalTokens;if(this.groupBudget?.charge)await this.groupBudget.charge(normalized.totalTokens,{agentId:this.bootstrap.agentId,goalId:this.goalId,requestId,chargeId:requestId});return true;}
    async _run(){
        this._event('started',{goalId:this.goalId,session:true});let result;
        try{
            await this._observe();
            while(this.decisions<this.options.maxDecisions){
                this._check();if(this.totalTokens>=this.options.maxTotalTokens||this.groupBudget?.exhausted===true){result={status:'budget_exhausted',reason:'token_budget_exhausted'};break;}
                const intentId=createId('intent'),context=await this._call(()=>this._context(intentId),this.options.toolTimeoutMs);this._event('context',{context});let response;
                try{response=await this._call(signal=>this.bootstrap.decide(context,{signal}),this.options.modelTimeoutMs,'MODEL_TIMEOUT');}
                catch(error){if(error.code==='CANCELLED')throw error;const usageKnown=await this._charge(error.usage,error.requestId);result={status:'model_unavailable',reason:error.code??'MODEL_ERROR',usageAccountingIncomplete:!usageKnown};this._event('model_failed',{...result,error:{code:error.code??'MODEL_ERROR',message:error.message}});break;}
                this._check();this.decisions++;if(!await this._charge(response.usage,response.requestId)){result={status:'usage_unavailable',reason:'provider_token_usage_missing'};break;}
                if(response.status==='accepted'&&response.decision){for(const message of response.context?.inbox??[]){const original=context.inbox.find(item=>item.id===message.id);if(!original)continue;const withoutAck=value=>{const copy=clone(value);delete copy.acknowledgements;return copy;};if(JSON.stringify(withoutAck(original))===JSON.stringify(withoutAck(message)))await this._ack(message.id,'consumed');}}
                this._check();if(this.totalTokens>=this.options.maxTotalTokens||this.groupBudget?.exhausted===true){result={status:'budget_exhausted',reason:'token_budget_exhausted'};break;}
                if(response.status!=='accepted'||!response.decision){this.lastResult=failure('INVALID_DECISION','Structured decision was not accepted',{details:response.reason??null});continue;}
                const decision=response.decision;this._event('decision',{decision,usage:response.usage});let toolResult;
                this.decisionLifeEpoch=context.self?.lifeEpoch??context.life?.lifeEpoch??0;this.decisionAbort=new AbortController();
                try{this._assertLife();toolResult=await this._dispatch(decision);}catch(error){if(error.code==='CANCELLED')throw error;toolResult=failure(error.code??'TOOL_FAILED',error.message??String(error),{details:error.details??null,...(error.result!==undefined?{result:clone(error.result)}:{})});}
                finally{this.decisionLifeEpoch=undefined;this.decisionAbort=null;}
                this._check();this._remember(decision,toolResult);this._event('tool_result',{intentId,choice:decision.choice,result:toolResult});if(toolResult.terminal){result=toolResult;break;}await this._observe();
            }
            result??={status:'budget_exhausted',reason:'decision_budget_exhausted'};
        }catch(error){const reason=String(this.controller.signal.reason??error.code??error.message);result={status:this.pauseRequested?'paused':reason==='duration_budget_exhausted'?'budget_exhausted':error.code==='CANCELLED'?'cancelled':'failed',reason};}
        finally{this._cancelOwned('goal_session_finished');await this.bootstrap.runtime.flush();for(const owned of [...this.leases.values()])await this._release(owned);this.ownedIntentIds.clear();}
        this.status=result.status;this.result={...result,goalId:this.goalId,decisions:this.decisions,totalTokens:this.totalTokens,durationMs:this.elapsedActiveMs+this.now()-this.startedAt};this._event('finished',this.result);return clone(this.result);
    }
    async _release(owned){try{await this._command('task.release',owned.taskRef,{leaseId:owned.lease.id,fence:owned.lease.fence});}catch(error){this._event('lease_release_failed',{taskRef:owned.taskRef,code:error.code??'LEASE_RELEASE_FAILED'});}finally{if(this.leases.get(key(owned.taskRef))?.lease.id===owned.lease.id)this.leases.delete(key(owned.taskRef));}}
    _owned(ref){const value=this.leases.get(key(ref));if(!value)throw toolError('TASK_LEASE_REQUIRED','Explicitly claim this task before acting on it.');if(value.lease.expiresAt<=this.now()){this.leases.delete(key(ref));throw toolError('LEASE_EXPIRED','Explicitly claim or retry after current authority state is inspected.');}return value;}
    async _assertPlanGoal(ref){if(!ref?.planId)return;const plan=await this._query('plan.get',{...ref,runId:this.bootstrap.runId,goalId:this.goalId});if(plan.goalId!==this.goalId)throw toolError('GOAL_BINDING_MISMATCH','Task plan is not bound to this controller root goal.');return plan;}
    async _coordinate(input){
        this._assertLife(undefined,{body:true});
        const request=coordinationInput(input,{runId:this.bootstrap.runId,goalId:this.goalId});const {type,ref}=request,payload={...request.payload};
        if(type!=='plan.create')await this._assertPlanGoal(ref);
        if(type==='plan.create'){if(payload.goalId!==undefined&&payload.goalId!==this.goalId)throw toolError('GOAL_MISMATCH','Plan belongs to a different goal.');payload.goalId=this.goalId;}
        if(['task.renew','task.release','task.block','task.fail','task.verify'].includes(type)){const owned=this._owned(ref);payload.leaseId=owned.lease.id;payload.fence=owned.lease.fence;}
        if(type==='task.cancel'){const task=await this._query('task.get',ref);if(task.lease?.owner&&task.lease.owner!==this.bootstrap.agentId)throw toolError('FOREIGN_TASK_LEASE','Each controller manages only its own active leases.');}
        this._check();
        const session=this.controller,lifeEpoch=this.decisionLifeEpoch;
        const pending=this._command(type,ref,payload,request.expectedRevision).then(async value=>{
            if(type==='task.claim'||type==='task.renew'){
                const lease=value.lease??value;if(lease.owner!==this.bootstrap.agentId||!lease.id||lease.fence===undefined)throw toolError('INVALID_LEASE_RECEIPT','Authority lease receipt is missing owner/fence.');
                const owned={taskRef:clone(ref),lease:clone(lease)};this.leases.set(key(ref),owned);if(session.signal.aborted||lifeEpoch!==this._life().lifeEpoch)await this._release(owned);
            }
            if(['task.release','task.block','task.fail','task.cancel'].includes(type)||type==='task.verify'&&(value.result?.verified||value.verified))this.leases.delete(key(ref));
            return value;
        });
        if(type==='task.claim'){this.pendingClaims.add(pending);void pending.finally(()=>this.pendingClaims.delete(pending)).catch(()=>{});}
        const value=await this._call(()=>pending,this.options.toolTimeoutMs);return {ok:true,status:'coordinated',type,value};
    }
    async _readCoordination(input){
        const request=coordinationInput(input,{runId:this.bootstrap.runId,goalId:this.goalId,query:true});await this._assertPlanGoal(request.ref);
        let value=await this._call(()=>this._query(request.type,request.ref,request.filter),this.options.toolTimeoutMs);
        if(request.type==='coordinator.state')value=projectCoordination(value,{runId:this.bootstrap.runId,goalId:this.goalId,ownedLeases:[...this.leases.values()],maxTaskRows:this.options.maxTaskRows,offset:request.filter.offset??0});
        if(request.type==='plan.list')value=value.filter(plan=>plan.goalId===this.goalId);
        if(request.type==='task.list'){const plans=await this._query('plan.list',{runId:this.bootstrap.runId,goalId:this.goalId});const ids=new Set(plans.filter(plan=>plan.goalId===this.goalId).map(plan=>plan.id));value=value.filter(task=>ids.has(task.planId));}
        return {ok:true,status:'queried',type:request.type,value};
    }
    _route(input,kind){const value={...input,kind};const validation=validateSurfaceRouteDecision(value,{revision:kind==='route_edit'?this.route.revision:null});if(!validation.ok)throw toolError(validation.code,'Invalid route declaration.',{validation});let waypoints=clone(this.route.waypoints);
        if(kind==='route_plan')waypoints=validation.waypoints;else{if(input.baseRevision!==this.route.revision)throw toolError('STALE_ROUTE_REVISION','Choose edits using the current route revision.');for(const operation of input.operations){const index=operation.index;if(operation.op==='insert'&&Number.isInteger(operation.after)&&operation.after>=-1&&operation.after<waypoints.length)waypoints.splice(operation.after+1,0,clone(operation.waypoint));else if(operation.op==='replace'&&Number.isInteger(index)&&index>=0&&index<waypoints.length)waypoints[index]=clone(operation.waypoint);else if(operation.op==='remove'&&Number.isInteger(index)&&index>=0&&index<waypoints.length)waypoints.splice(index,1);else throw toolError('ROUTE_EDIT_OPERATION_INVALID','Explicit route operation is invalid.');}}
        this.route={revision:this.route.revision+1,waypoints};return {ok:true,status:'route_stored',route:clone(this.route),moved:false};}
    _target(input){if(input.target)return input.target;if(!Number.isInteger(input.index)||!this.route.waypoints[input.index])throw toolError('WAYPOINT_INDEX_INVALID','Select a target or existing route waypoint.');return this.route.waypoints[input.index];}
    async _dispatch(decision){
        const choice=decision.choice;if(!record(choice)||!record(choice.input??{}))throw toolError('INVALID_CHOICE','choice and input must be objects.');const input=choice.input??{};
        if(choice.note!==undefined){if(typeof choice.note!=='string'||choice.note.length>this.options.maxNoteCharacters)throw toolError('NOTE_TOO_LONG','note exceeds the durable note budget.');this.notes=choice.note;}
        if(choice.kind==='coordination')return this._coordinate(input);
        if(choice.kind==='coordination_query')return this._readCoordination(input);
        if(choice.kind==='observe'||QUERY_SCOPES[choice.kind]){const scope=QUERY_SCOPES[choice.kind]??input.scope??'full';const observed=await this._call(signal=>this.bootstrap.observe({...input,scope,signal}),this.options.toolTimeoutMs);this._check();if(choice.kind==='observe'){this.requestedObservations=clone(observed.observations??[]);return {ok:true,status:'observed',observations:observed.observations};}const value=observed.observations?.find(row=>row.kind===scope+'_preview'||row.kind==='resource_discovery')?.value??observed.observations?.[0]?.value;this.report={[scope]:clone(value)};return {ok:value?.ok!==false,status:'observed',scope,error:value?.error??null,observedAt:value?.observedAt??null};}
        if(choice.kind==='terrain_query')return this._call(signal=>this.tools.terrainQuery(input,{signal}),this.options.toolTimeoutMs);
         if(choice.kind==='route_plan'||choice.kind==='route_edit')return this._route(input,choice.kind);
         if(choice.kind==='swim'){
             bodyTaskRef(choice,this.bootstrap.runId,this.goalId);this._owned(bodyTaskRef(choice,this.bootstrap.runId,this.goalId));
             const timeout=input.timeoutMs??this.options.actionTimeoutMs;
             if(!Number.isSafeInteger(timeout)||timeout<1||timeout>this.options.actionTimeoutMs)throw toolError('INVALID_ACTION_TIMEOUT','Swim timeout is outside the configured budget.');
             return this._body(decision,{...input,timeoutMs:timeout});
         }
        if(choice.kind==='route_preview'||choice.kind==='navigate'){
            if(choice.kind==='navigate'){bodyTaskRef(choice,this.bootstrap.runId,this.goalId);this._owned(bodyTaskRef(choice,this.bootstrap.runId,this.goalId));}
            const timeout=input.timeoutMs??this.options.actionTimeoutMs;if(choice.kind==='navigate'&&(!Number.isSafeInteger(timeout)||timeout<1||timeout>this.options.actionTimeoutMs))throw toolError('INVALID_ACTION_TIMEOUT','Choose an action timeout within the advertised budget.');
            const preview=await this._call(signal=>this.tools.preview({target:this._target(input),range:input.range??2,position:this.observed?.observations?.find(row=>row.kind==='self_state')?.value?.position,timeoutMs:choice.kind==='route_preview'?input.timeoutMs:input.previewTimeoutMs},{signal}),this.options.toolTimeoutMs);this._check();this._event('preview',{result:preview});if(choice.kind==='route_preview'||preview.status!=='reachable')return preview;
            return this._body(decision,{...input,target:preview.target,range:preview.range??input.range??2,timeoutMs:timeout});
        }
        if(BODY_TOOLS.includes(choice.kind))return this._body(decision,input);
        if(choice.kind==='verify_goal'){if(Object.keys(input).length)throw toolError('ROOT_VERDICT_NOT_ACCEPTED','Root verification accepts no model facts or predicates.');const value=await this._call(()=>this._command('goal.verify',{runId:this.bootstrap.runId,goalId:this.goalId},{}),this.options.toolTimeoutMs);this._check();this._event('verification',{result:value});return {ok:value.verified===true,terminal:value.verified===true,status:value.verified?'succeeded':'not_verified',verification:value};}
        if(choice.kind==='stop'||choice.kind==='report_blocked'){if(typeof input.reason!=='string'||!input.reason.trim())throw toolError('REASON_REQUIRED','Supply an explicit terminal reason.');return {ok:true,terminal:true,status:choice.kind==='stop'?'stopped':'blocked',reason:input.reason};}
        throw toolError('UNKNOWN_TOOL','Choose one registered goal tool.',{availableTools:Object.keys(GOAL_TOOLS)});
    }
    async _body(decision,input){
        this._assertLife(undefined,{body:true});
        const ref=bodyTaskRef(decision.choice,this.bootstrap.runId,this.goalId),owned=this._owned(ref);
        await this._assertPlanGoal(ref);await this._query('task.get',ref);this._check();
        const timeoutMs=input.timeoutMs??this.options.actionTimeoutMs;
        if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>this.options.actionTimeoutMs)throw toolError('INVALID_ACTION_TIMEOUT','Action timeout is outside the configured limit.');
        if(decision.choice.kind==='wait'&&(!Number.isFinite(input.durationMs)||input.durationMs<0||input.durationMs>this.options.maxWaitMs))throw toolError('INVALID_WAIT','durationMs is outside the advertised wait limit.');
        const physical=clone(input);for(const field of ['taskRef','taskId','planId'])delete physical[field];physical.timeoutMs=timeoutMs;
        let off;const completion=new Promise(resolve=>{off=this.bootstrap.runtime.subscribe(event=>{const item=unwrap(event);if(!['action.completed','action.failed','runtime.action.completed','runtime.action.failed'].includes(item?.type)||item.payload?.intentId!==decision.intentId)return;const result=clone(item.payload.result),error=result?.error??item.payload.error??null;const ok=item.type.endsWith('.completed')&&result?.ok!==false&&result?.status!=='failed';resolve({ok,status:ok?'succeeded':'failed',actionId:item.payload.actionId,result,error});});});
        try{
            this._check();this.ownedIntentIds.add(decision.intentId);
            const admitted=await this._call(signal=>this.bootstrap.admitIntent({id:decision.intentId,goal:this.goal.objective,taskRef:ref,lease:owned.lease,metadata:{goalId:this.goalId,decisionId:decision.id,lifeEpoch:this.decisionLifeEpoch},choice:{capability:decision.choice.kind,input:physical,lifeEpoch:this.decisionLifeEpoch}},{signal}),this.options.toolTimeoutMs);
            this._check();if(!admitted.accepted)throw toolError('INTENT_REJECTED',String(admitted.reason));const value=await this._call(()=>completion,timeoutMs+1000,'ACTION_TIMEOUT');this._check();this._event('action',{taskRef:ref,capability:decision.choice.kind,result:value});
            if(value.error?.inspection)this.report={[decision.choice.kind==='craft'?'crafting':decision.choice.kind==='place'?'placement':'collection']:clone(value.error.inspection)};
            return value;
        }catch(error){this.bootstrap.runtime.cancelIntent(decision.intentId,error.code??'action_cancelled');throw error;}finally{off?.();this.ownedIntentIds.delete(decision.intentId);}
    }
}
export default UnifiedGoalController;
