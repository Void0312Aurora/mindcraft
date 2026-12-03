import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { openTask, worldFixture, waitForIntent, query, portFor } from './coordination-fixture.mjs';
const runId='run:entry-smoke';
const bot=new EventEmitter();bot.entity={position:{x:0,y:64,z:0}};bot.player={username:'A'};bot.quit=()=>{};
const world=worldFixture({runId,agentId:'A'});
const entry=await createProductionEntry({config:{agentId:'A',runId,minecraft:{host:'127.0.0.1',port:25587,username:'A'},runtime:{autoObserveWorld:true}},launcherOverrides:{bot,botFactory:async()=>bot,capabilityFacadeFactory:null,worldAdapterFactory:()=>world,driverFactory:()=>({wait:async input=>({waitedMs:input.durationMs??0})}),modelProvider:{async generate(){return {output:JSON.stringify({intentId:'intent:entry',choice:{capability:'wait',input:{durationMs:0}},status:'accepted'})};}}}});
try{
 const started=await entry.host.start();assert.equal(started.launcher.state,'running');assert.equal(started.launchers.length,1);assert.equal(entry.launchers[0],entry.launcher);assert.equal(entry.host.controllers.size,0);assert.equal(entry.authority.listGoals().length,0);assert.equal(typeof entry.host.startNavigationGoal,'undefined');
 const authority=entry.launcher.authority;assert.ok(authority);assert.equal(entry.socketHost.transport.authority,authority);assert.equal(entry.launcher.bootstrap.authority,authority);
 const task=await openTask({authority,agentId:'A'});
 await waitForIntent(entry.launcher.bootstrap.runtime,'intent:entry',()=>entry.launcher.bootstrap.admitIntent({id:'intent:entry',taskRef:task.taskRef,lease:task.lease,goal:'wait',choice:{capability:'wait',input:{durationMs:0}}}));
 assert.equal(entry.launcher.bootstrap.runtime.state.intents['intent:entry'].status,'completed');
 const remoteState=await entry.socketHost.transport.authority.query({type:'task.get',ref:task.taskRef},{actorId:'A',roles:['agent']});
 assert.equal(remoteState.ok,true);assert.deepEqual(remoteState.value,await query(portFor(authority,'A'),'task.get',task.taskRef));
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,entry:'new-mct-production',action:'completed',sharedAuthority:true}));
}finally{await entry.host.stop();}
