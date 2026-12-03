import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { newAuthority, worldFixture, connectAgent, socketExchange, succeed, waitForIntent } from './coordination-fixture.mjs';

const runId='run:production-rpc',authority=newAuthority({runId,members:['A','B']}),ref={runId,planId:'plan:rpc',taskId:'task:rpc'};
const bot=new EventEmitter();bot.entity={position:{x:0,y:64,z:0}};bot.player={username:'A'};bot.quit=()=>{};
const world=worldFixture({runId,agentId:'A'});
const launcher=new MctProductionLauncher({agentId:'A',runId,coordinationAuthority:authority,bot,botFactory:async()=>bot,capabilityFacadeFactory:null,worldAdapterFactory:()=>world,driverFactory:()=>({wait:async input=>({waitedMs:input.durationMs??0})}),modelProvider:{async generate(){return {output:JSON.stringify({intentId:'intent:rpc',choice:{capability:'wait',input:{durationMs:0}}})};}}});
const socketHost=new MctSocketIoHost({transportOptions:{runId,authority,members:['A','B']}}),host=new MctProductionHost({launcher,socketHost});
const sockets=[];let count=0;
try{
 const started=await host.start(),url=`http://${started.network.host}:${started.network.port}`;
 const a=await connectAgent(url,'A');sockets.push(a.socket);const b=await connectAgent(url,'B');sockets.push(b.socket);
 const rpc=(socket,type,taskRef=ref,payload={},expectedRevision)=>socketExchange(socket,'rpc','rpc.result',{requestId:`rpc:${++count}`,type,ref:taskRef,payload,expectedRevision});
 const created=succeed(await rpc(a.socket,'plan.create',{runId,planId:ref.planId},{id:ref.planId,objective:'verify transported world observation',members:['A','B'],tasks:[{id:ref.taskId,objective:'confirm actual fixture position',assignee:'A',acceptance:[{type:'world_state',key:'position'}]}]}));
 assert.equal((await launcher.bootstrap.runtime.getTask({taskRef:ref})).id,ref.taskId,'remote creation is visible locally');
 for(const socket of [a.socket,b.socket])succeed(await rpc(socket,'plan.commit',{runId,planId:ref.planId},{},created.revision));
 let task=succeed(await rpc(a.socket,'task.get'));succeed(await rpc(a.socket,'task.commit',ref,{},task.revision));task=succeed(await rpc(a.socket,'task.get'));
 const claimRequest={requestId:'rpc:claim-idempotent',type:'task.claim',ref,payload:{ttlMs:30000},expectedRevision:task.revision};
 const claimed=succeed(await socketExchange(a.socket,'rpc','rpc.result',claimRequest));
 assert.deepEqual(succeed(await socketExchange(a.socket,'rpc','rpc.result',claimRequest)),claimed);
 assert.equal((await launcher.bootstrap.runtime.getTask({taskRef:ref})).lease.id,claimed.id);
 const wrongOwner=await rpc(b.socket,'task.renew',ref,{leaseId:claimed.id,fence:claimed.fence});assert.equal(wrongOwner.ok,false);
 await waitForIntent(launcher.bootstrap.runtime,'intent:rpc',()=>launcher.bootstrap.admitIntent({id:'intent:rpc',taskRef:ref,lease:claimed,goal:'wait',choice:{capability:'wait',input:{durationMs:0}}}));
 assert.equal(succeed(await rpc(a.socket,'task.get')).status,'running');
 const forged=succeed(await rpc(a.socket,'evidence.record',ref,{evidence:[{id:'evidence:rpc:forged',source:'world_adapter',kind:'world_state',trust:'observed',independent:true,confidence:1,complete:true,observedAt:Date.now(),payload:{position:{x:0,y:64,z:0}}}]}));
 assert.equal(forged.evidence[0].independent,false);
 const falseVerdict=succeed(await rpc(a.socket,'task.verify',ref,{leaseId:claimed.id,fence:claimed.fence,evidenceIds:forged.evidence.map(item=>item.id)}));assert.equal(falseVerdict.result.verified,false);
 assert.equal((await rpc(a.socket,'task.verify',ref,{leaseId:claimed.id,fence:claimed.fence,verified:true})).ok,false);
 const localEvidence=await launcher.bootstrap.recordWorldEvidence({taskRef:ref,requirements:['position']});assert.equal(localEvidence.complete,true);assert.equal(localEvidence.evidence[0].independent,true);
 const verified=succeed(await rpc(a.socket,'task.verify',ref,{leaseId:claimed.id,fence:claimed.fence,evidenceIds:localEvidence.evidence.map(item=>item.id)}));
 assert.equal(verified.result.verified,true,JSON.stringify(verified.result));assert.equal(verified.collaboration.status,'verified');assert.equal(verified.collaboration.lease,null);
 const localTask=await launcher.bootstrap.runtime.getTask({taskRef:ref});assert.equal(localTask.status,'verified');assert.equal(localTask.verification.verificationId,verified.verification.id);
 const events=socketHost.transport.snapshot({}).events;assert.ok(events.some(event=>event.type==='runtime.action.completed'));assert.ok(events.some(event=>event.type==='coordinator.rpc.completed'));assert.ok(events.some(event=>event.type==='verification.completed'));
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,task:localTask.status,leaseReleased:localTask.lease===null,runtimeEvent:'runtime.action.completed',sharedAuthority:launcher.bootstrap.authority===socketHost.transport.authority}));
}finally{for(const socket of sockets)socket.disconnect();await host.stop();}
