import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { UnifiedGoalController } from '../../src/mct/runtime/unified-goal-controller.js';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { createConfiguredModelProvider } from '../../src/mct/adapters/model/configured-provider.js';
import { createBootstrapFixture,newAuthority,openTask,runIntent,worldFixture,withTimeout } from './coordination-fixture.mjs';
// Purely offline lifecycle integration, including genuine authority admissions.
const ref={planId:'plan:owned',taskId:'task:owned'},criterion={type:'position',subject:'A',target:{x:10,y:64,z:4},radius:1,dimension:'overworld'};
const coord=(type,payload={},task=true)=>({kind:'coordination',input:{type,ref:task?ref:{planId:ref.planId},payload}});
const workChoices=()=>[coord('plan.create',{id:ref.planId,objective:'explicit model lifecycle work',members:['A'],tasks:[{id:ref.taskId,objective:'model selected bounded wait',assignee:'A',acceptance:[criterion]}]},false),coord('plan.commit',{},false),coord('task.commit'),coord('task.claim',{ttlMs:10000})];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return{promise,resolve};};
const drain=async()=>{await nextTurn();await nextTurn();};
const reply=(request,choice,usage=1)=>({output:JSON.stringify({intentId:request.context.intentId,choice}),usage:{prompt_tokens:usage,completion_tokens:0,total_tokens:usage}});
async function fixture(name,choices,{wait,modelProvider,autoStart=true,firstObservation}={}){
 const runId='run:lifecycle:'+name,authority=newAuthority({runId,members:['A']}),goal={id:'goal:'+name,objective:'Explicit lifecycle frozen root',participants:['A'],acceptance:[criterion],maxAgeMs:5000};authority.openGoal(goal);
 const world=worldFixture({runId,state:{position:{x:10,y:64,z:4},dimension:'overworld'}}),state={requests:[],waits:[]};let observation=0;
 const raw=world.snapshot.bind(world);world.snapshot=request=>{const index=++observation;if(firstObservation==='throw'&&index===1)throw Object.assign(new Error('fixture first observation failed'),{code:'FIXTURE_OBSERVATION'});return raw(request).map(item=>({...item,complete:true,value:{...item.value,dimension:firstObservation==='missing-dimension'&&index===1?null:item.value.dimension}}));};
 const {bootstrap}=createBootstrapFixture({runId,coordinationAuthority:authority,worldAdapter:world,autoObserveWorld:false,drivers:{wait:async(input,context)=>{state.waits.push({durationMs:input.durationMs,signal:context.signal});return wait?wait(input,context,state):{waitedMs:input.durationMs};}},modelProvider:modelProvider??{async generate(request,options){state.requests.push(structuredClone(request));const next=typeof choices==='function'?choices:choices.shift();if(!next)throw new Error('Explicit model choices exhausted');const value=typeof next==='function'?await next(request.context,state,request,options):next;return value?.output?value:reply(request,value);}}});
 if(autoStart)bootstrap.start();const loop=new UnifiedGoalController({bootstrap,goalId:goal.id,maxDecisions:16,maxDurationMs:2500,modelTimeoutMs:1500,actionTimeoutMs:1500,toolTimeoutMs:1000});
 return{state,bootstrap,authority,goal,loop,async dispose(){await loop.stop('fixture_cleanup');await bootstrap.stop();bootstrap.dispose();}};
}
function waitForIntent(bootstrap,predicate){const value=deferred();const unsubscribe=bootstrap.runtime.shell.subscribe(event=>{if(event.type==='intent.admitted'&&predicate(event.payload.intent)){unsubscribe();value.resolve(event.payload.intent.id);}});return{promise:value.promise,unsubscribe};}
const scenarios=[];async function check(name,work){try{const details=await work();scenarios.push({name,ok:true,...details});}catch(error){scenarios.push({name,ok:false,message:error.message});console.error(JSON.stringify({name,message:error.stack}));}}
for(const mode of ['pause','stop'])await check(mode==='pause'?'paused-goal-removes-own-queued-intent-before-resume':'stopping-goal-preserves-external-body-owner',async()=>{
 const entered=deferred(),modelRelease=deferred(),externalEntered=deferred(),externalRelease=deferred();let externalSignal;
 const f=await fixture('queued-'+mode,[...workChoices(),async()=>{entered.resolve();await modelRelease.promise;return{kind:'wait',taskRef:ref,input:{durationMs:17}};}],{wait(input,context){if(input.durationMs===9999){externalSignal=context.signal;externalEntered.resolve();return externalRelease.promise;}return{waitedMs:input.durationMs};}});
 const pending=waitForIntent(f.bootstrap,intent=>intent.id!=='intent:external');let running;
 try{
  running=f.loop.run(f.goal.id);await withTimeout(entered.promise);
  const external=await openTask({authority:f.authority,agentId:'A',planId:'plan:external',taskId:'task:external'});
  assert.equal((await f.bootstrap.admitIntent({id:'intent:external',taskRef:external.taskRef,lease:external.lease,goal:'external body owner',choice:{capability:'wait',input:{durationMs:9999}}})).accepted,true);await withTimeout(externalEntered.promise);
  modelRelease.resolve();const own=await withTimeout(pending.promise);assert.ok(f.bootstrap.runtime.state.pendingIntentIds.includes(own));const externalAction=f.bootstrap.runtime.state.activeAction.actionId;
  if(mode==='pause')await f.bootstrap.runtime.pause();else await f.loop.stop('stop_only_our_goal');
  const summary=await withTimeout(running);assert.equal(summary.status,mode==='pause'?'paused':'cancelled');assert.ok(!f.bootstrap.runtime.state.pendingIntentIds.includes(own));
  if(mode==='stop'){assert.equal(f.bootstrap.runtime.state.activeAction.actionId,externalAction);assert.equal(externalSignal.aborted,false);}else f.bootstrap.runtime.resume();
  externalRelease.resolve({released:true});await drain();assert.deepEqual(f.state.waits.map(item=>item.durationMs),[9999]);assert.equal(f.authority.snapshot().tasks.find(task=>task.id===ref.taskId).lease,null);return{ownedPendingRemoved:true,externalOwnerNotReassigned:true};
 }finally{pending.unsubscribe();modelRelease.resolve();externalRelease.resolve({released:true});await running;await f.dispose();}
});
await check('cancelled-running-body-releases-authority-slot-for-next-task',async()=>{
 const entered=deferred();const f=await fixture('running',[...workChoices(),{kind:'wait',taskRef:ref,input:{durationMs:17}}],{async wait(input,context,state){if(state.waits.length>1)return{waitedMs:input.durationMs};entered.resolve();await new Promise(resolve=>{if(context.signal.aborted)resolve();else context.signal.addEventListener('abort',resolve,{once:true});});throw Object.assign(new Error('fixture body cancelled'),{code:'CANCELLED'});}});
 try{const running=f.loop.run(f.goal.id);await withTimeout(entered.promise);assert.equal((await f.loop.stop()).status,'cancelled');await running;await f.bootstrap.runtime.flush();assert.equal(f.authority.bodySlots.size,0);assert.equal(f.authority.snapshot().tasks[0].lease,null);const next=await openTask({authority:f.authority,agentId:'A',planId:'plan:next',taskId:'task:next'});assert.equal((await runIntent(f.bootstrap,{id:'intent:next',choice:{capability:'wait',input:{durationMs:0}}},next)).result.status,'succeeded');assert.equal(f.authority.bodySlots.size,0);return{bodySlotReleased:true,nextTaskExecuted:true};}finally{await f.dispose();}
});
await check('legacy-model-usage-and-exact-token-budget',async()=>{
 let calls=0,usage;const model={async sendRequest(turns){calls++;const context=JSON.parse(turns[0].content).context;usage={prompt_tokens:700,completion_tokens:30};return JSON.stringify({intentId:context.intentId,choice:{kind:'observe',input:{scope:'self'}}});},takeUsage(){const value=usage;usage=null;return value;}};
 const gateway=new ModelGateway({provider:createConfiguredModelProvider({model})}),probe=await gateway.requestDecision({agentId:'probe',intentId:'intent:usage'});assert.equal(probe.usage.inputTokens,700);assert.equal(probe.usage.outputTokens,30);assert.equal(probe.usage.totalTokens,730);calls=0;
 const f=await fixture('exact',[],{modelProvider:createConfiguredModelProvider({model})});f.loop.options.maxTotalTokens=730;try{const result=await f.loop.run(f.goal.id);assert.equal(result.status,'budget_exhausted');assert.equal(result.reason,'token_budget_exhausted');assert.equal(result.totalTokens,730);assert.equal(calls,1);assert.equal(f.state.waits.length,0);assert.equal(f.authority.snapshot().tasks.length,0);return{totalTokens:730,providerRequests:1};}finally{await f.dispose();}
});
await check('dimension-must-be-explicit-and-fresh-world-recovery-is-model-driven',async()=>{
 for(const firstObservation of ['throw','missing-dimension']){
 const f=await fixture('dimension-'+firstObservation,[{kind:'observe',input:{scope:'self'}},{kind:'verify_goal',input:{}}],{firstObservation});
 try{let result=await f.loop.run(f.goal.id);if(firstObservation==='throw'){assert.equal(result.status,'failed');assert.equal(f.authority.snapshot().tasks.length,0);const retry=new UnifiedGoalController({bootstrap:f.bootstrap,goalId:f.goal.id,maxDurationMs:2500,maxDecisions:3});result=await retry.run(f.goal.id);}assert.equal(result.status,'succeeded',JSON.stringify(result));assert.equal(f.authority.getGoal(f.goal.id).contract.acceptance[0].dimension,'overworld');assert.equal(f.authority.snapshot().tasks.length,0);}finally{await f.dispose();}}
 return{explicitFrozenDimension:true,noInferredPredicate:true};
});
await check('autorepair-receives-abort-and-never-accepts-late-repair',async()=>{
 const entered=deferred(),release=deferred();let repairSignal;
 const gateway=new ModelGateway({provider:{async generate(){return{output:'{invalid JSON'};},async repair(request,options){repairSignal=options.signal;entered.resolve();await release.promise;return reply(request,{kind:'wait',taskRef:ref,input:{durationMs:1}});}}});
 const controller=new AbortController(),pending=gateway.requestDecision({agentId:'repair',intentId:'intent:repair'},{signal:controller.signal,autoRepair:true}).then(value=>({value}),error=>({error}));
 try{await withTimeout(entered.promise);controller.abort('cancel repair');release.resolve();const outcome=await withTimeout(pending);assert.equal(repairSignal,controller.signal);assert.equal(repairSignal.aborted,true);assert.notEqual(outcome.value?.status,'accepted');assert.ok(outcome.value?.status==='cancelled'||outcome.error?.name==='AbortError'||['CANCELLED','ABORTED','ABORT_ERR'].includes(outcome.error?.code));return{lateRepairExecutable:false};}finally{release.resolve();await pending;}
});
async function hostFixture(name,policy){const f=await fixture(name,policy,{autoStart:false}),bot=new EventEmitter();let stopped=false;const launcher={agentId:'A',runId:f.bootstrap.runId,authority:f.authority,bootstrap:f.bootstrap,bot,async start(){f.bootstrap.start();return{state:'running'};},subscribe:listener=>f.bootstrap.subscribe(listener),snapshot:()=>({state:f.bootstrap.runtime.state.status}),async stop(){stopped=true;await f.bootstrap.stop();f.bootstrap.dispose();}};const host=new MctProductionHost({launchers:[launcher],transportOptions:{host:'127.0.0.1',port:0,members:['A']}});return{...f,host,get launcherStopped(){return stopped;}};}
await check('network-pause-reaches-runtime-and-blocks-late-model-action',async()=>{
 const entered=deferred(),release=deferred();const f=await hostFixture('network',async()=>{entered.resolve();await release.promise;return{kind:'wait',taskRef:ref,input:{durationMs:17}};});let running;
 try{const started=await f.host.start();running=f.host.startGoal(f.goal,{maxDecisions:3,maxDurationMs:2500,modelTimeoutMs:1500});await withTimeout(entered.promise);const origin=`http://127.0.0.1:${started.network.port}`;const paused=await fetch(origin+'/lifecycle/pause',{method:'POST',headers:{'content-type':'application/json'},body:'{"reason":"fixture_pause"}'});assert.equal(paused.ok,true,await paused.text());assert.equal(f.bootstrap.runtime.state.status,'paused');assert.equal(f.host.socketHost.transport.status,'paused');release.resolve();const summary=await withTimeout(running);assert.ok(['paused','cancelled'].includes(summary.status));await drain();assert.equal(f.state.waits.length,0);const resumed=await fetch(origin+'/lifecycle/resume',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal(resumed.ok,true,await resumed.text());assert.equal(f.bootstrap.runtime.state.status,'running');await drain();assert.equal(f.state.waits.length,0);return{networkPausedRuntime:true,lateActions:0};}finally{release.resolve();await f.host.stop('cleanup');await running;}
});
await check('host-stop-waits-for-delayed-recorder-finish',async()=>{
 const entered=deferred(),release=deferred(),finishEntered=deferred(),flushRelease=deferred();let flushed=false,stopReturned=false;const f=await hostFixture('flush',async()=>{entered.resolve();await release.promise;return{kind:'wait',taskRef:ref,input:{durationMs:17}};});let running,stopping;
 try{await f.host.start();running=f.host.startGoal(f.goal,{maxDurationMs:2500,modelTimeoutMs:1500,async onFinish(){finishEntered.resolve();await flushRelease.promise;flushed=true;}});await withTimeout(entered.promise);stopping=f.host.stop('fixture_shutdown').then(value=>{stopReturned=true;return value;});await withTimeout(finishEntered.promise);await drain();assert.equal(stopReturned,false);assert.equal(f.launcherStopped,false);flushRelease.resolve();await withTimeout(stopping);assert.equal(flushed,true);assert.equal(stopReturned,true);assert.equal(f.launcherStopped,true);release.resolve();await running;return{finalizerAwaited:true,launcherStoppedAfterFlush:true};}finally{release.resolve();flushRelease.resolve();if(stopping)await stopping;else await f.host.stop('cleanup');await running;}
});
const failed=scenarios.filter(item=>!item.ok);console.log(JSON.stringify({ok:!failed.length,offline:true,realMinecraft:false,realLlmInvoked:false,checks:scenarios.length,scenarios}));assert.equal(failed.length,0,failed.map(item=>item.name).join(', '));
