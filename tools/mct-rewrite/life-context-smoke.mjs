// Offline lifecycle regressions use the real Controller -> Bootstrap -> default
// ModelGateway -> provider chain and actual Mineflayer observation adapter.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { UnifiedGoalController } from '../../src/mct/runtime/unified-goal-controller.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { MinecraftObservationAdapter } from '../../src/mct/adapters/minecraft/observation-adapter.js';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { createBootstrapFixture, newAuthority, worldFixture, portFor, command, query, withTimeout } from './coordination-fixture.mjs';
const copy=value=>structuredClone(value),scenarios=[];
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
const stop={kind:'stop',input:{reason:'Offline lifecycle assertions complete.'}};
const predicate={type:'health',subject:'A',min:1,dimension:'overworld'};
const ref={planId:'plan:life',taskId:'task:life'};
const coord=(type,payload={},task=true)=>({kind:'coordination',input:{type,ref:task?ref:{planId:ref.planId},payload}});
const open=[coord('plan.create',{id:ref.planId,objective:'Explicit fixture task',members:['A'],tasks:[{id:ref.taskId,objective:'Explicit model action',assignee:'A',acceptance:[predicate]}]},false),coord('plan.commit',{},false),coord('task.commit'),coord('task.claim',{ttlMs:10000})];
let sequence=0;
async function fixture(name,choices,{drivers={},options={},world=null,autoObserveWorld=false,usage=7,isBodyDrained=null}={}) {
    const runId='run:life:'+name+':'+ ++sequence; let at=10000,eventIndex=0;
    const now=()=>at,authority=newAuthority({runId,members:['A','B'],now});
    const goal={id:'goal:life:'+name,objective:'Observe lifecycle facts and choose explicit work.',participants:['A'],acceptance:[predicate],maxAgeMs:5000};
    await authority.openGoal(goal);
    world??=worldFixture({runId,agentId:'A',now});
    if(world.observer){world.observer.runId=runId;world.observer.agentId='A';world.observer.clock=now;}
    const contexts=[],requests=[],events=[],calls=[];
    world.previewNavigation??=async({target})=>({status:'reachable',pathfinderStatus:'success',path:[{x:0,y:64,z:0},target],endpointDistance:0,target});
    const {bootstrap,port}=createBootstrapFixture({agentId:'A',runId,coordinationAuthority:authority,worldAdapter:world,now,autoObserveWorld,...(isBodyDrained?{isBodyDrained}:{}),
        drivers:{wait:async(input,context)=>{calls.push({kind:'wait',input});return drivers.wait?drivers.wait(input,context):{waitedMs:input.durationMs};},navigate:async(input,context)=>{calls.push({kind:'navigate',input});return drivers.navigate?drivers.navigate(input,context):{arrived:true};}},
        modelProvider:{async generate(request,requestOptions){const saved=JSON.parse(JSON.stringify(request));requests.push(saved);contexts.push(saved.context);const next=choices.shift();assert.ok(next,'No implicit extra model strategy should be requested.');const choice=typeof next==='function'?await next(saved.context,requestOptions):next;return {output:JSON.stringify({intentId:request.context.intentId,choice}),usage:{inputTokens:usage-1,outputTokens:1,totalTokens:usage}};}}});
    bootstrap.start(); assert.ok(bootstrap.modelGateway instanceof ModelGateway);assert.equal(bootstrap.modelGateway.maxDepth,6);
    const controller=new UnifiedGoalController({bootstrap,goalId:goal.id,now,maxDecisions:24,maxDurationMs:5000,modelTimeoutMs:2000,toolTimeoutMs:2000,actionTimeoutMs:2000,onEvent:event=>events.push(copy(event)),...options});
    const observe=(event,value={},id=null)=>bootstrap.runtime.observe({id:id??`${runId}:life:${++eventIndex}`,runId,agentId:'A',kind:'world_event',observedAt:at,worldTick:eventIndex,value:{event,...value}});
    const death=()=>{if(world.current)world.current.health=0;return observe('death',{health:0,position:{x:9,y:59,z:-4},dimension:'overworld'});};
    const respawn=()=>{observe('respawn',{health:0,position:{x:0,y:64,z:0},dimension:'overworld'});if(world.current)world.current.health=20;observe('health_changed',{health:20});observe('spawn',{health:20});};
    return {bootstrap,port,authority,world,goal,controller,contexts,requests,events,calls,observe,death,respawn,advance(ms){at+=ms;},async cleanup(){await controller.stop('lifecycle cleanup');await bootstrap.stop();bootstrap.dispose();world.close?.();}};
}
async function scenario(name,work){try{await work();scenarios.push({name,ok:true});}catch(error){scenarios.push({name,ok:false,message:error.message});console.error(JSON.stringify({name,stack:error.stack}));}}
function botFixture({oxygenLevel=undefined,air=undefined,inWater=undefined,blockAt=()=>null,eyeHeight=1.62}={}){
    const bot=new EventEmitter();Object.assign(bot,{entity:{id:1,name:'player',position:{x:.5,y:64,z:.5},eyeHeight,metadata:air===undefined?{}:{1:air},isInWater:inWater},oxygenLevel,health:20,food:20,game:{dimension:'overworld'},inventory:{items:()=>[]},registry:{entitiesByName:{player:{metadataKeys:['shared_flags','air_supply']}}},blockAt});return bot;
}

await scenario('missing-oxygen-liquid-and-sdk-values-stay-unknown-without-throwing',async()=>{
    const adapter=new MinecraftObservationAdapter({bot:{},world:{}});const self=adapter.snapshot({scope:'self'})[0].value;
    for(const key of ['oxygenLevel','airSupply','inWater','submerged','feetLiquid','headLiquid'])assert.equal(self[key],null,key);
    assert.equal(self.liquidSamples.headYSource,'unknown');assert.equal(self.liquidSamples.head.name,null);
});
await scenario('raw-zero-oxygen-and-air-are-known-and-explicit-false-is-preserved',async()=>{
    let reads=0;const bot=botFixture({oxygenLevel:0,air:0,inWater:false,blockAt:()=>{reads++;return {name:'air',properties:{}};}});bot.submerged=false;
    const world=new MineflayerWorldAdapter({bot});try{const self=world.snapshot({scope:'self'})[0].value;
        assert.equal(self.oxygenLevel,0);assert.equal(self.airSupply,0);assert.equal(self.inWater,false);assert.equal(self.submerged,false);assert.equal(self.feetLiquid,false);assert.equal(self.headLiquid,false);assert.equal(reads,2);
    }finally{world.close();}
});
await scenario('underwater-feet-eye-samples-and-raw-air-survive-actual-default-provider-request',async()=>{
    let reads=0;const bot=botFixture({oxygenLevel:3,air:43,inWater:true,blockAt:position=>{reads++;return {position,name:'water',getProperties:()=>({level:0})};}});
    const world=new MineflayerWorldAdapter({bot,runId:'run:adapter:life',agentId:'A'}),f=await fixture('water',[stop],{world});
    try{assert.equal((await f.controller.run(f.goal.id)).status,'stopped');const self=f.contexts[0].self;
        assert.equal(self.oxygenLevel,3);assert.equal(self.airSupply,43);assert.equal(self.inWater,true);assert.equal(self.submerged,true);assert.equal(self.feetLiquid,true);assert.equal(self.headLiquid,true);
        assert.equal(self.liquidSamples.head.position.y,65);assert.equal(self.liquidSamples.head.fluidLevel,0);assert.equal(reads,2);assert.equal(f.calls.length,0);
    }finally{await f.cleanup();}
});
await scenario('shallow-water-feet-and-air-head-remain-separate-from-whole-body-inWater',async()=>{
    const bot=botFixture({inWater:true,blockAt:point=>({name:point.y===64?'water':'air',properties:{level:0}})}),world=new MineflayerWorldAdapter({bot});
    try{const self=world.snapshot({scope:'self'})[0].value;assert.equal(self.inWater,true);assert.equal(self.feetLiquid,true);assert.equal(self.headLiquid,false);assert.equal(self.submerged,false);}finally{world.close();}
});
await scenario('unloaded-eye-and-unknown-fluid-surface-never-turn-into-dry-or-submerged-false',async()=>{
    for(const mode of ['unloaded','surface']){const bot=botFixture({blockAt:point=>point.y===64?{name:'water',properties:{level:0}}:mode==='unloaded'?null:{name:'water',properties:{level:7}}}),world=new MineflayerWorldAdapter({bot});
        try{const self=world.snapshot({scope:'self'})[0].value;assert.equal(self.feetLiquid,true);assert.equal(self.headLiquid,mode==='unloaded'?null:true);assert.equal(self.submerged,null);}finally{world.close();}}
});
await scenario('default-live-world-subscription-includes-breath-and-preserves-raw-change',async()=>{
    const bot=botFixture({oxygenLevel:20,air:300}),world=new MineflayerWorldAdapter({bot,agentId:'A'}),f=await fixture('breath',[stop],{world,autoObserveWorld:true});
    try{assert.equal(bot.listenerCount('breath'),1);bot.oxygenLevel=0;bot.entity.metadata[1]=-1;bot.emit('breath');
         const breath=f.bootstrap.runtime.observations().find(row=>row.value?.event==='breath');assert.ok(breath);assert.equal(breath.value.oxygenLevel,0);assert.equal(breath.value.airSupply,null);
         assert.equal((await f.controller.run(f.goal.id)).status,'stopped');assert.equal(f.contexts[0].self.airSupply,null);
    }finally{await f.cleanup();}assert.equal(bot.listenerCount('breath'),0);
});
await scenario('death-and-respawn-100ms-apart-survive-health20-and-same-observation-reingestion',async()=>{
    const f=await fixture('persistent',[stop]);try{await f.bootstrap.observe({scope:'self'});const death=f.death();f.advance(100);f.respawn();
        f.bootstrap._ingestOne(death.observation);f.bootstrap._ingestOne(death.observation);assert.equal((await f.controller.run(f.goal.id)).status,'stopped');
        const life=f.contexts[0].life;assert.equal(f.contexts[0].self.health,20);assert.equal(life.phase,'alive');assert.equal(life.deathCount,1);assert.equal(life.respawnCount,1);assert.equal(life.lifeEpoch,2);assert.equal(life.eventSequence,2);
        assert.equal(life.lastDeath.observedAt,10000);assert.equal(life.lastRespawn.observedAt,10100);assert.deepEqual(life.recentEvents.map(row=>row.kind),['death','respawn']);assert.deepEqual(f.bootstrap.snapshot().life,life);
    }finally{await f.cleanup();}
});
await scenario('health-zero-then-death-and-respawn-then-spawn-are-one-transition-each',async()=>{
    const f=await fixture('sdk-order',[stop]);try{f.observe('health_changed',{health:20});f.observe('health_changed',{health:0});f.death();f.observe('respawn',{health:0});assert.equal(f.bootstrap.lifeSnapshot().phase,'respawning');assert.equal(f.bootstrap.lifeSnapshot().respawnCount,1);f.observe('health_changed',{health:0});assert.equal(f.bootstrap.lifeSnapshot().phase,'respawning');f.observe('health_changed',{health:20});f.observe('spawn',{health:20});
        const life=f.bootstrap.lifeSnapshot();assert.equal(life.deathCount,1);assert.equal(life.respawnCount,1);assert.equal(life.lifeEpoch,2);assert.equal(life.phase,'alive');
    }finally{await f.cleanup();}
});
await scenario('bounded-recent-life-history-keeps-monotonic-total-counts-and-last-death',async()=>{
    const f=await fixture('history',[stop]);try{for(let index=0;index<20;index++){f.death();f.advance(100);f.respawn();f.advance(100);}
        const life=f.bootstrap.lifeSnapshot();assert.equal(life.recentEvents.length,32);assert.equal(life.deathCount,20);assert.equal(life.respawnCount,20);assert.equal(life.eventSequence,40);assert.equal(life.lifeEpoch,40);assert.equal(life.eventsTruncatedBefore,8);assert.equal(life.lastDeath.sequence,39);
    }finally{await f.cleanup();}
});
await scenario('old-asynchronous-self-read-cannot-erase-a-later-observed-death',async()=>{
    const f=await fixture('old-self',[stop]);try{f.advance(100);f.death();f.bootstrap.runtime.observe({id:'old:self:result',kind:'self_state',runId:f.bootstrap.runId,agentId:'A',observedAt:10000,value:{health:20,position:{x:0,y:64,z:0}}});
        const life=f.bootstrap.lifeSnapshot();assert.equal(life.phase,'dead');assert.equal(life.deathCount,1);assert.equal(life.respawnCount,0);
    }finally{await f.cleanup();}
});
await scenario('slow-model-death-respawn-charges-old-response-but-never-dispatches-old-plan',async()=>{
    const entered=deferred(),release=deferred();const f=await fixture('slow-plan',[async()=>{entered.resolve();await release.promise;return open[0];},context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');assert.equal(context.life.deathCount,1);assert.equal(context.life.respawnCount,1);assert.equal(context.self.health,20);return stop;}]);
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();const result=await running;
        assert.equal(result.status,'stopped');assert.equal(result.totalTokens,14);assert.equal(f.authority.snapshot().plans.length,0);assert.equal(f.calls.length,0);assert.equal(f.requests.length,2);assert.equal(f.contexts[0].life.lifeEpoch,0);assert.equal(f.contexts[1].life.lifeEpoch,2);
    }finally{release.resolve();await f.cleanup();}
});
await scenario('old-model-body-after-death-is-discarded-before-any-sdk-or-preview',async()=>{
    const entered=deferred(),release=deferred();const f=await fixture('slow-body',[...open,async()=>{entered.resolve();await release.promise;return {kind:'wait',taskRef:ref,input:{durationMs:0}};},context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');return stop;}]);
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();const result=await running;assert.equal(result.status,'stopped');assert.equal(result.totalTokens,42);assert.equal(f.calls.length,0);assert.equal(f.authority.actions.size,0);}finally{release.resolve();await f.cleanup();}
});
await scenario('old-task-renew-after-death-does-not-extend-the-lease',async()=>{
    const entered=deferred(),release=deferred();let expiresAt;const f=await fixture('slow-renew',[...open,async()=>{expiresAt=(await query(f.port,'task.get',{runId:f.bootstrap.runId,...ref})).lease.expiresAt;entered.resolve();await release.promise;return coord('task.renew',{ttlMs:20000});},async context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');assert.equal((await query(f.port,'task.get',{runId:f.bootstrap.runId,...ref})).lease.expiresAt,expiresAt);return stop;}]);
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();assert.equal((await running).status,'stopped');assert.equal(f.calls.length,0);}finally{release.resolve();await f.cleanup();}
});
await scenario('message-consumed-means-included-accepted-provider-request-even-when-body-becomes-stale',async()=>{
    const entered=deferred(),release=deferred();let firstId,secondId;const f=await fixture('inbox',[async context=>{assert.equal(context.inbox.length,1);firstId=context.inbox[0].id;entered.resolve();await release.promise;return open[0];},async context=>{
        const first=f.authority.messages.get(firstId);assert.equal(first.acknowledgements.A.stage,'consumed');
        const second=f.authority.messages.get(secondId);assert.notEqual(second.acknowledgements.A.stage,'consumed');
        assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');assert.deepEqual(context.inbox.map(row=>row.id),[secondId]);return stop;}]);
    let messageIndex=0;const send=text=>command(portFor(f.authority,'B'),'message.send',{runId:f.bootstrap.runId},{id:'message:life:'+ ++messageIndex,recipientIds:['A'],content:text});
    try{await send('First included fact');const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);const second=await send('Arrived after captured context');secondId=second.id;f.death();f.advance(100);f.respawn();release.resolve();const result=await running;assert.equal(result.status,'stopped');assert.equal(result.totalTokens,14);assert.equal(f.authority.snapshot().plans.length,0);}finally{release.resolve();await f.cleanup();}
});
await scenario('death-during-real-navigation-preview-aborts-it-and-does-not-dispatch-sdk-body',async()=>{
    const entered=deferred(),release=deferred();let signal;const f=await fixture('preview',[...open,{kind:'navigate',taskRef:ref,input:{target:{x:5,y:64,z:0},range:1,timeoutMs:1000}},context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');return stop;}]);
    f.world.previewNavigation=async request=>{signal=request.signal;entered.resolve();await release.promise;return {status:'reachable',pathfinderStatus:'success',path:[{x:0,y:64,z:0},request.target],endpointDistance:0,target:request.target};};
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();assert.equal((await running).status,'stopped');assert.equal(signal.aborted,true);assert.equal(f.calls.length,0);assert.equal(f.authority.actions.size,0);}finally{release.resolve();await f.cleanup();}
});
await scenario('death-during-sdk-cancels-old-life-and-late-success-never-replays-or-verifies',async()=>{
    const entered=deferred(),release=deferred();let signal;const f=await fixture('sdk',[...open,{kind:'wait',taskRef:ref,input:{durationMs:10}},context=>{assert.equal(context.life.deathCount,1);return stop;}],{drivers:{wait:async(_input,context)=>{signal=context.signal;entered.resolve();await release.promise;return {ok:true,waitedMs:10};}}});
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();assert.equal(signal.aborted,true);release.resolve();const result=await running;await turn();await f.bootstrap.runtime.flush();
        assert.equal(result.status,'stopped');assert.equal(f.calls.length,1);assert.equal((await query(f.port,'task.get',{runId:f.bootstrap.runId,...ref})).status==='verified',false);assert.equal(f.authority.bodySlots.size,0);assert.equal(f.bootstrap.executionPort.activeAction,null);
    }finally{release.resolve();await f.cleanup();}
});
await scenario('death-during-authority-admission-cancels-late-permission-with-zero-body-calls',async()=>{
    const entered=deferred(),release=deferred();const f=await fixture('admission',[...open,{kind:'wait',taskRef:ref,input:{durationMs:10}},context=>{assert.equal(context.life.deathCount,1);return stop;}]);
    const port=f.bootstrap.runtime.coordination,original=port.command.bind(port);port.command=async request=>{const result=await original(request);if(request.type==='action.admit'){entered.resolve();await release.promise;}return result;};
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();assert.equal((await running).status,'stopped');await turn();await f.bootstrap.runtime.flush();assert.equal(f.calls.length,0);assert.equal(f.authority.bodySlots.size,0);}finally{release.resolve();port.command=original;await f.cleanup();}
});
await scenario('dead-stage-new-model-cannot-dispatch-body-or-coordination-but-can-query-fresh-facts',async()=>{
    const f=await fixture('dead',[open[0],{kind:'observe',input:{scope:'self'}},context=>{assert.equal(context.life.phase,'dead');assert.equal(context.lastResult.status,'observed');return stop;}]);
    try{f.death();assert.equal((await f.controller.run(f.goal.id)).status,'stopped');assert.equal(f.contexts[1].lastResult.error.code,'LIFE_NOT_READY');assert.equal(f.authority.snapshot().plans.length,0);assert.equal(f.calls.length,0);}finally{await f.cleanup();}
});

await scenario('actual-mineflayer-event-subscription-retains-death-autorespawn-even-with-health20',async()=>{
    const bot=botFixture(),world=new MineflayerWorldAdapter({bot}),f=await fixture('sdk-events',[stop],{world,autoObserveWorld:true});
    try{bot.health=0;bot.emit('health');bot.emit('death');f.advance(100);bot.emit('respawn');bot.health=20;bot.emit('health');bot.emit('spawn');
        assert.equal((await f.controller.run(f.goal.id)).status,'stopped');const life=f.contexts[0].life;
        assert.equal(life.phase,'alive');assert.equal(life.deathCount,1);assert.equal(life.respawnCount,1);assert.equal(life.lifeEpoch,2);assert.equal(f.contexts[0].self.health,20);
        assert.equal(life.lastDeath.observedAt,10000);assert.equal(life.lastRespawn.observedAt,10100);
    }finally{await f.cleanup();}
});
await scenario('death-during-block-query-rejects-old-result-and-does-not-automatically-rerun-query',async()=>{
    const entered=deferred(),release=deferred();let reads=0;const f=await fixture('query-life',[{kind:'observe',input:{scope:'blocks',blocks:[{x:8,y:59,z:1}]}},context=>{
        assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');assert.equal(context.requestedObservations,null);assert.equal(context.life.deathCount,1);return stop;}]);
    const original=f.world.snapshot.bind(f.world);f.world.snapshot=async request=>{if(request.scope!=='blocks')return original(request);reads++;entered.resolve();await release.promise;return [{id:'query:prior-life',kind:'blocks',observedAt:10000,value:{blocks:[{name:'water',position:{x:8,y:59,z:1}}]}}];};
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();assert.equal((await running).status,'stopped');assert.equal(reads,1);assert.equal(f.calls.length,0);}finally{release.resolve();await f.cleanup();}
});
await scenario('late-life-claim-receipt-is-released-instead-of-surviving-to-body-execution',async()=>{
    const entered=deferred(),release=deferred();const f=await fixture('late-claim-life',[...open,context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');return stop;}]);
    const port=f.bootstrap.runtime.coordination,original=port.command.bind(port);port.command=async request=>{const value=await original(request);if(request.type==='task.claim'){entered.resolve();await release.promise;}return value;};
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();release.resolve();assert.equal((await running).status,'stopped');await turn();assert.equal((await query(f.port,'task.get',{runId:f.bootstrap.runId,...ref})).lease,null);assert.equal(f.controller.leases.size,0);assert.equal(f.calls.length,0);}finally{release.resolve();port.command=original;await f.cleanup();}
});
await scenario('fresh-life-model-body-still-waits-for-independent-old-sdk-drain-fence',async()=>{
    const entered=deferred(),release=deferred();let sdkPending=false;
    const f=await fixture('sdk-drain',[...open,{kind:'wait',taskRef:ref,input:{durationMs:10}},()=>{assert.equal(sdkPending,true);return {kind:'wait',taskRef:ref,input:{durationMs:20}};},context=>{
        assert.ok(['SDK_DRAINING','PREVIOUS_ATTEMPT_NOT_DRAINED','BODY_BUSY'].includes(context.lastResult.error.code),JSON.stringify(context.lastResult));release.resolve();return stop;}],
        {isBodyDrained:()=>!sdkPending,drivers:{wait:async()=>{sdkPending=true;entered.resolve();try{await release.promise;return {waitedMs:10};}finally{sdkPending=false;}}}});
    try{const running=f.controller.run(f.goal.id);await withTimeout(entered.promise);f.death();f.advance(100);f.respawn();assert.equal((await running).status,'stopped');await turn();await f.bootstrap.runtime.flush();assert.equal(f.calls.length,1);assert.equal(sdkPending,false);assert.equal(f.authority.bodySlots.size,0);}finally{release.resolve();await f.cleanup();}
});

await scenario('mixed-life-self-refresh-cannot-authorize-a-current-epoch-body-or-plan',async()=>{
    let selfReads=0;const f=await fixture('mixed-self',[context=>{assert.equal(context.self.lifeEpoch,2);assert.equal(context.life.lifeEpoch,4);return open[0];},context=>{assert.equal(context.lastResult.error.code,'STALE_LIFE_DECISION');assert.equal(context.self.lifeEpoch,4);assert.equal(context.life.lifeEpoch,4);return stop;}]);
    const original=f.world.snapshot.bind(f.world);f.world.snapshot=request=>{const old=original(request);if(request.scope==='self'&&++selfReads<=2){f.death();f.advance(100);f.respawn();}return old;};
    try{assert.equal((await f.controller.run(f.goal.id)).status,'stopped');assert.equal(f.authority.snapshot().plans.length,0);assert.equal(f.calls.length,0);assert.equal(f.requests.length,2);assert.equal(f.controller.totalTokens,14);}finally{await f.cleanup();}
});

await scenario('long-move-stream-caps-dedup-at-4096-and-evicted-lifecycle-events-never-recount',async()=>{
    const f=await fixture('bounded-dedup',[stop]);try{
        const oldDeath=f.death().observation;f.advance(100);f.respawn();
        const oldRespawn=copy(f.bootstrap.runtime.observations().find(row=>row.value?.event==='respawn'));
        for(let index=0;index<5000;index++)f.bootstrap._trackSubscriberObservation({id:'move:bounded:'+index,agentId:'A',runId:f.bootstrap.runId,observedAt:10100,value:{event:'move',position:{x:index,y:64,z:0}}});
        assert.equal(f.bootstrap._lifeObservationIds.size,4096);assert.equal(f.bootstrap._lifeObservationIds.has(oldDeath.id),false);
        f.bootstrap._trackSubscriberObservation(oldDeath);f.bootstrap._trackSubscriberObservation(oldRespawn);
        assert.equal(f.bootstrap.lifeSnapshot().deathCount,1);assert.equal(f.bootstrap.lifeSnapshot().respawnCount,1);
        for(let index=0;index<20;index++){f.advance(100);f.death();f.advance(100);f.respawn();}
        const before=f.bootstrap.lifeSnapshot();assert.equal(before.recentEvents.length,32);assert.equal(before.recentEvents.some(row=>row.observationId===oldDeath.id),false);
        f.bootstrap._trackSubscriberObservation(oldDeath);f.bootstrap._trackSubscriberObservation(oldRespawn);
        assert.deepEqual(f.bootstrap.lifeSnapshot(),before);assert.equal(f.bootstrap._lifeObservationIds.size,4096);
    }finally{await f.cleanup();}
});

console.log(JSON.stringify({ok:scenarios.every(row=>row.ok),offline:true,realMinecraft:false,realLlmInvoked:false,realControllerGatewayProviderPath:true,checks:scenarios.length,scenarios}));
if(scenarios.some(row=>!row.ok))process.exitCode=1;
