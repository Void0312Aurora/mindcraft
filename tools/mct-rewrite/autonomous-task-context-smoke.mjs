// Offline integration through the actual Bootstrap, WorldAdapter and default ModelGateway.
// Only the provider, bot world and independent server acceptance are fixtures.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import data from 'minecraft-data';
import { ProductionBootstrap } from '../../src/mct/runtime/production-bootstrap.js';
import { UnifiedGoalController } from '../../src/mct/runtime/unified-goal-controller.js';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { inspectResources } from '../../src/mct/adapters/minecraft/resource-inspection.js';
import { newAuthority } from './coordination-fixture.mjs';

const copy=value=>JSON.parse(JSON.stringify(value));
const registry=data('1.20.1');
const target={x:1,y:64,z:0};
const entityPosition={x:3.25,y:65.5,z:-2.75};
const stop={kind:'stop',input:{reason:'Offline fixture observation assertions complete.'}};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
const results=[];
async function scenario(name,work){
    try {await work();results.push({name,ok:true});}
    catch(error){results.push({name,ok:false,message:error.message});console.error(JSON.stringify({scenario:name,ok:false,message:error.message}));}
}
function fixture(name,choices) {
    const bot=new EventEmitter();
    const calls={blockReads:0,body:0};
    const forbidden=()=>{calls.body++;throw new Error('No body strategy or real world operation expected.');};
    Object.assign(bot,{registry,entity:{id:7,position:new Vec3(.5,64,.5),onGround:true,effects:{},eyeHeight:1.62},
        game:{dimension:'overworld',gameMode:'survival'},health:20,food:20,time:{age:1},
        inventory:{items:()=>[],slots:Array(46).fill(null)},
        entities:{90:{id:90,type:'mob',name:'cow',displayName:'Cow',position:new Vec3(entityPosition.x,entityPosition.y,entityPosition.z),health:10}},
        blockAt(position){assert.ok(position instanceof Vec3.Vec3);calls.blockReads++;const log=position.x===target.x&&position.y===target.y&&position.z===target.z;const definition=registry.blocksByName[log?'oak_log':'air'];return {name:definition.name,type:definition.id,stateId:definition.defaultState,diggable:definition.diggable,position,properties:log?{axis:'y'}:{}};},
        canSeeBlock:()=>true,findBlocks:forbidden,findBlock:forbidden,equip:forbidden,dig:forbidden,placeBlock:forbidden,
        pathfinder:{goto:forbidden,stop(){}}});
    const agentId='agent:task-context:'+name,runId='run:task-context:'+name;
    const world=new MineflayerWorldAdapter({bot,agentId,runId});
    const requests=[],events=[];let turn=0;
    const authority=newAuthority({runId,members:[agentId]});
    const goal={id:'goal:'+name,objective:'Inspect fixture facts with no movement or production plan.',participants:[agentId],acceptance:[{type:'health',subject:agentId,min:1,dimension:'overworld'}],maxAgeMs:5000};
    authority.openGoal(goal);
    const bootstrap=new ProductionBootstrap({coordinationAuthority:authority,agentId,runId,worldAdapter:world,autoObserveWorld:false,
        drivers:{collect:forbidden,dig:forbidden,navigate:forbidden,craft:forbidden,place:forbidden},
        modelProvider:{async generate(request){requests.push(copy(request));const choice=choices[turn++];if(!choice)throw new Error('Fixture decision list exhausted.');return {output:JSON.stringify({intentId:request.context.intentId,choice}),usage:{inputTokens:3,outputTokens:2,totalTokens:5}};}}});
    bootstrap.start();
    assert.ok(bootstrap.modelGateway instanceof ModelGateway);
    assert.equal(bootstrap.modelGateway.maxDepth,6,'Do not relax production depth to make this regression pass.');
    const loop=new UnifiedGoalController({bootstrap,goalId:goal.id,maxDecisions:6,maxDurationMs:5000,modelTimeoutMs:1000,toolTimeoutMs:1000,actionTimeoutMs:1000,maxTotalTokens:10000,maxTerrainCells:512,onEvent:event=>events.push(copy(event))});
    return {bot,world,bootstrap,loop,requests,events,calls,goal,
        async cleanup(){await loop.stop('offline fixture cleanup');await bootstrap.stop();bootstrap.dispose();world.close();}};
}
function observationsIn(context){
    assert.ok(Object.hasOwn(context,'requestedObservations'),'Explicit observations must be a top-level context field, not historical tool summary.');
    const value=context.requestedObservations;
    const rows=Array.isArray(value)?value:value?.observations;
    assert.ok(Array.isArray(rows),'The explicit observation rows must remain structured.');
    return rows;
}
function requestedValue(context,kind){const row=observationsIn(context).find(value=>value.kind===kind||value.type===kind);assert.ok(row,'Expected explicit observation '+kind);return row.value??row.payload;}
function rawContext(f,index){return f.events.filter(value=>value.type==='autonomy.goal.context')[index].payload.context;}

await scenario('real-resources-scope-and-literal-string-filter-reach-default-model-gateway',async()=>{
    const input={radius:1,minDy:0,maxDy:0,nameIncludes:'_log',maxResults:8};
    const f=fixture('resources',[{kind:'query_resources',input},stop]);
    try {
        const expected=inspectResources({bot:f.bot,input});
        assert.equal(expected.blocks.length,1);assert.deepEqual(expected.blocks[0].position,target);
        const result=await f.loop.run(f.goal);
        assert.equal(result.status,'stopped');assert.equal(f.requests.length,2);
        const seen=f.requests[1].context.resources;
        assert.equal(seen.ok,true);assert.deepEqual(seen.blocks,expected.blocks);
        assert.deepEqual(seen.filters,{blockNames:null,nameIncludes:'_log',visibleOnly:false});
        assert.equal(seen.coverage.readCount,9);assert.equal(seen.totalMatches,1);
        assert.match(f.requests[0].instruction,/nameIncludes\?:literal substring string/);
        assert.equal(f.calls.body,0);
        assert.ok(f.events.some(event=>event.type==='autonomy.goal.tool_result'&&event.payload.choice.kind==='query_resources'));
    } finally {await f.cleanup();}
});

await scenario('explicit-block-position-survives-actual-default-depth-six-provider-request',async()=>{
    const f=fixture('blocks',[{kind:'observe',input:{scope:'blocks',blocks:[target]}},stop]);
    try {
        const result=await f.loop.run(f.goal);assert.equal(result.status,'stopped');
        const raw=requestedValue(rawContext(f,1),'blocks').blocks[0];
        assert.deepEqual(raw.position,target,'Source evidence must be intact before the gateway.');
        const block=requestedValue(f.requests[1].context,'blocks').blocks[0];
        assert.equal(block.name,'oak_log');assert.deepEqual(block.position,target,'A clipped coordinate is not an actionable block observation.');
        assert.deepEqual(block.properties,{axis:'y'});assert.equal(f.calls.body,0);
    } finally {await f.cleanup();}
});

await scenario('explicit-nearby-position-survives-actual-default-depth-six-provider-request',async()=>{
    const f=fixture('nearby',[{kind:'observe',input:{scope:'nearby'}},stop]);
    try {
        const result=await f.loop.run(f.goal);assert.equal(result.status,'stopped');
        const raw=requestedValue(rawContext(f,1),'nearby').entities.find(value=>value.id==='90');
        assert.deepEqual(raw.position,entityPosition,'Unclipped source fixture coordinate is known.');
        const seen=requestedValue(f.requests[1].context,'nearby').entities.find(value=>value.id==='90');
        assert.ok(seen);assert.equal(seen.name,'Cow');assert.deepEqual(seen.position,entityPosition,'Nearby entity coordinates must not turn into [clipped].');
        assert.equal(f.calls.body,0);
    } finally {await f.cleanup();}
});

await scenario('cancellation-during-independent-world-read-never-completes-controller-or-child',async()=>{
    const f=fixture('cancel-read',[{kind:'verify_goal',input:{}}]);
    const entered=deferred(),release=deferred();let reads=0,childVerifyCalls=0;
    const original=f.bootstrap.worldEvidenceAdapter.read.bind(f.bootstrap.worldEvidenceAdapter);
    f.bootstrap.worldEvidenceAdapter.read=async(...args)=>{reads++;entered.resolve();await release.promise;return original(...args);};
    const verify=f.bootstrap.verifyTask.bind(f.bootstrap);f.bootstrap.verifyTask=(...args)=>{childVerifyCalls++;return verify(...args);};
    const controller=new AbortController(),pending=f.loop.run(f.goal.id,{signal:controller.signal});
    try{
        await Promise.race([entered.promise,pending.then(value=>{throw new Error('Goal ended before fresh-world await: '+JSON.stringify(value));})]);
        controller.abort('offline cancellation during independent world read');assert.equal((await pending).status,'cancelled');
        release.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(reads,1);assert.equal(childVerifyCalls,0);
        assert.equal(f.loop.status,'cancelled');assert.equal(f.bootstrap.authority.snapshot().tasks.length,0);assert.equal(f.bootstrap.authority.bodySlots.size,0);assert.equal(f.calls.body,0);
    }finally{release.resolve();controller.abort('cleanup');await pending;await f.cleanup();}
});

await scenario('decision-instruction-includes-real-navigation-tool-budgets',async()=>{
    const f=fixture('navigation-contract',[stop]);
    try {
        assert.equal((await f.loop.run(f.goal)).status,'stopped');
        const request=f.requests[0],marker='Navigation contract (JSON): ';
        assert.ok(request.instruction.includes(marker));
        const contract=JSON.parse(request.instruction.slice(request.instruction.indexOf(marker)+marker.length));
        const limits=f.loop.tools.describeLimits();
        assert.equal(contract.toolLimits.route_preview.timeoutMs.maximum,limits.route_preview.timeoutMs.maximum);
        assert.equal(contract.toolLimits.route_preview.timeoutMs.maximum,10000);
        assert.equal(contract.toolLimits.terrain_query.maxCells,512);
        assert.equal(contract.toolLimits.terrain_query.maxQueryArea,65536);
        assert.equal(contract.limits.toolTimeoutMs,f.loop.options.toolTimeoutMs);
        assert.equal(contract.limits.actionTimeoutMs,f.loop.options.actionTimeoutMs);
        assert.equal(request.context.contract.toolLimits.route_preview.timeoutMs.maximum,10000);
        assert.equal(f.calls.body,0);
    } finally {await f.cleanup();}
});

await scenario('query-sight-first-hit-survives-world-adapter-and-default-gateway',async()=>{
    const sightTarget={x:2,y:64,z:0},hitPosition={x:1,y:65,z:0},intersection={x:1,y:65.34,z:.5};
    const f=fixture('sight',[{kind:'query_sight',input:{target:sightTarget,maxDistance:4.5}},stop]);
    const rays=[];
    const scopeReads=[],snapshot=f.world.snapshot.bind(f.world);
    f.world.snapshot=request=>{const before=f.calls.blockReads,result=snapshot(request);scopeReads.push({scope:request.scope,reads:f.calls.blockReads-before});return result;};
    f.bot.world={raycast(origin,direction,range){assert.ok(origin instanceof Vec3.Vec3);assert.ok(direction instanceof Vec3.Vec3);rays.push({origin:copy(origin),direction:copy(direction),range});return {position:new Vec3(hitPosition.x,hitPosition.y,hitPosition.z),intersect:new Vec3(intersection.x,intersection.y,intersection.z),name:'oak_leaves',type:registry.blocksByName.oak_leaves.id,face:4};}};
    try {
        const result=await f.loop.run(f.goal);assert.equal(result.status,'stopped');assert.equal(f.requests.length,2);
        const raw=rawContext(f,1).sight,seen=f.requests[1].context.sight;
        assert.ok(raw);assert.ok(seen,'query_sight result must be a top-level model context fact.');
        assert.deepEqual(raw.firstHit.position,hitPosition);assert.deepEqual(seen.firstHit.position,hitPosition);
        assert.deepEqual(seen.firstHit.point,intersection);assert.deepEqual(seen.target,sightTarget);
        assert.equal(seen.firstHit.name,'oak_leaves');assert.equal(seen.firstHit.type,registry.blocksByName.oak_leaves.id);
        assert.equal(seen.targetHit,false);assert.equal(seen.source,'world.raycast:observed_eye_to_target_center');
        assert.equal(seen.firstHit.distance,Math.hypot(.5,intersection.y-65.62,0));
        assert.deepEqual(seen,raw,'The actual default gateway must preserve the complete sight report.');
        assert.equal(rays.length,1);assert.deepEqual(rays[0].origin,{x:.5,y:65.62,z:.5});
        assert.equal(f.calls.body,0);
        assert.deepEqual(scopeReads.filter(row=>row.scope==='sight'),[{scope:'sight',reads:0}],'Sight must use its raycast, with zero replacement block reads.');
        assert.deepEqual(scopeReads.filter(row=>row.scope==='self'),[{scope:'self',reads:2},{scope:'self',reads:2}],'Each self snapshot reads only its feet and eye liquid cells.');
        assert.equal(f.calls.blockReads,4,'Only the two bounded self liquid samples per snapshot may read blocks.');
        assert.ok(f.events.some(event=>event.type==='autonomy.goal.tool_result'&&event.payload.choice.kind==='query_sight'));
        assert.ok(f.requests[0].context.contract.tools.query_sight);
    } finally {await f.cleanup();}
});

console.log(JSON.stringify({ok:results.every(value=>value.ok),offline:true,realMinecraft:false,realLlmInvoked:false,defaultGatewayDepth:6,checks:results.length,scenarios:results}));
assert.equal(results.filter(value=>!value.ok).length,0,'Task context regression: '+results.filter(value=>!value.ok).map(value=>value.name).join(', '));
