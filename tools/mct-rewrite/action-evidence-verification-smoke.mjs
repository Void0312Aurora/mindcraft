import assert from 'node:assert/strict';
import { createBootstrapFixture, openTask, command, query, withTimeout } from './coordination-fixture.mjs';
let now=1000;
const world={
 snapshot(){return [
 {id:'observation:world:self',kind:'self_state',value:{position:{x:10,y:64,z:-4},dimension:'overworld',health:20,food:18,inventory:[{name:'oak_log',count:3,slot:0}]},observedAt:now,worldTick:20,confidence:1,source:'minecraft'},
 {id:'observation:world:nearby',kind:'nearby',value:{entities:[{id:'player:1',name:'A',type:'player',position:{x:11,y:64,z:-4}}]},observedAt:now,worldTick:20,confidence:1,source:'minecraft'},
 {id:'observation:world:blocks',kind:'blocks',value:{blocks:[{position:{x:10,y:63,z:-4},name:'stone',type:'stone'}]},observedAt:now,worldTick:20,confidence:1,source:'minecraft'}
 ];},subscribe(){return {unsubscribe(){}};},close(){}
};
const {bootstrap,authority,port}=createBootstrapFixture({agentId:'A',runId:'run:evidence',now:()=>now,worldAdapter:world,drivers:{wait:async input=>({waitedMs:input.durationMs??0})},modelProvider:{async generate(){return {output:'{}'};}}});
bootstrap.start();
try{
 const task=await openTask({authority,agentId:'A',planId:'plan:evidence',taskId:'task:world',acceptance:[{type:'world_state',key:'position'}],ttlMs:5000});
 const reported=await command(port,'evidence.record',task.taskRef,{evidence:[{id:'evidence:report:world',kind:'plan_report',trust:'observed',independent:true,source:'external_verifier',payload:{verified:true,task_id:task.taskRef.taskId},observedAt:now}]});
 assert.equal(reported.evidence[0].independent,false);
 const direct=await withTimeout(bootstrap.execute({intentId:'intent:evidence',choice:{capability:'wait',input:{durationMs:0}},status:'accepted'},task));
 assert.equal(direct.result.status,'succeeded');
 const actionEvidence=authority.snapshot().evidence.items.filter(item=>item.kind==='action_result');
 assert.equal(actionEvidence.length,1);assert.equal(actionEvidence[0].trust,'reported');assert.equal(actionEvidence[0].independent,false);
 const beforeWorld=await bootstrap.verifyTask({taskRef:task.taskRef,leaseId:task.lease.id,fence:task.lease.fence,evidenceIds:[reported.evidence[0].id,actionEvidence[0].id]});
 assert.equal(beforeWorld.result.verified,false);assert.ok(beforeWorld.result.reasons.includes('world_state_acceptance_missing'));
 assert.equal((await query(port,'task.get',task.taskRef)).status,'running');
 await assert.rejects(bootstrap.verifyTask({taskRef:task.taskRef,leaseId:task.lease.id,fence:task.lease.fence,verification:{verified:true}}),error=>error.code==='PROOF_NOT_ACCEPTED');
 const worldResult=await bootstrap.recordWorldEvidence({taskRef:task.taskRef,requirements:['position','inventory','entities','blocks']});
 assert.equal(worldResult.evidence.length,1);assert.equal(worldResult.evidence[0].trust,'observed');assert.equal(worldResult.evidence[0].independent,true);assert.equal(worldResult.evidence[0].data.task_id,'task:world');assert.equal(worldResult.complete,true);
 assert.equal(worldResult.evidence[0].metadata.taskSpecRevision,task.task.specRevision);
 assert.deepEqual(worldResult.evidence[0].taskRef,task.taskRef);
 const verified=await bootstrap.verifyTask({taskRef:task.taskRef,leaseId:task.lease.id,fence:task.lease.fence,evidenceIds:worldResult.evidence.map(item=>item.id)});
 assert.equal(verified.result.verified,true,JSON.stringify(verified.result));assert.equal(verified.verification.status,'verified');assert.equal(verified.collaboration.status,'verified');assert.equal(verified.collaboration.lease,null);assert.equal(verified.collaboration.verification.verificationId,verified.verification.id);
 const finalTask=await query(port,'task.get',task.taskRef);assert.equal(finalTask.status,'verified');assert.equal(finalTask.lease,null);
 assert.equal(bootstrap.snapshot().runtime.collaboration.tasks.find(item=>item.id===task.taskRef.taskId).status,finalTask.status);
 assert.equal(bootstrap.snapshot().runtime.evidence.items.filter(item=>item.kind==='action_result').length,1);
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,reported:beforeWorld.result.status,verified:verified.result.status,task:finalTask.status,leaseReleased:finalTask.lease===null,evidence:authority.snapshot().evidence.items.length}));
}finally{bootstrap.dispose();}
