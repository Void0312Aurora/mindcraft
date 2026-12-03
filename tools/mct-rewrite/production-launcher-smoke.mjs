import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { newAuthority, openTask, query, portFor, withTimeout, waitForIntent, worldFixture } from './coordination-fixture.mjs';

const runId='run:launcher', agentId='agent:launcher', authority=newAuthority({runId,members:[agentId]});
const bot=new EventEmitter();bot.entity={position:{x:0,y:64,z:0}};bot.player={username:agentId};bot.quit=reason=>{bot.quitReason=reason;};
const calls=[],world=worldFixture({runId,agentId});world.subscribe=listener=>{listener(world.snapshot());return {unsubscribe(){}};};world.close=()=>calls.push('world.close');
const launcher=new MctProductionLauncher({agentId,runId,coordinationAuthority:authority,bot,botFactory:async()=>bot,capabilityFacadeFactory:null,worldAdapterFactory:()=>world,driverFactory:()=>({wait:async input=>{calls.push(['wait',input]);return {waitedMs:input.durationMs??0};},stop:async reason=>{calls.push(['stop',reason]);return {stopped:true};}}),modelProvider:{async generate(){return {output:JSON.stringify({intentId:'intent:launcher',choice:{capability:'wait',input:{durationMs:0}},status:'accepted'})};}}});
try{
 const started=await launcher.start();assert.equal(started.state,'running');assert.equal(started.agentId,agentId);assert.equal(started.runId,runId);assert.ok(started.runtime.runtime.observations.events.length>=1);
 assert.equal(launcher.authority,authority);assert.equal(launcher.bootstrap.authority,authority);
 const task=await openTask({authority,agentId});
 const decision=await launcher.bootstrap.decide({intentId:'intent:launcher',intents:[{id:'intent:launcher',goal:'wait briefly'}]});assert.equal(decision.status,'accepted');
 const executed=await withTimeout(launcher.bootstrap.execute(decision,task));assert.equal(executed.result.status,'succeeded');assert.equal(executed.result.ok,true);assert.equal(calls[0][0],'wait');
 await waitForIntent(launcher.bootstrap.runtime,'intent:admitted',()=>launcher.bootstrap.admitIntent({id:'intent:admitted',taskRef:task.taskRef,lease:task.lease,goal:'wait through runtime',choice:{capability:'wait',input:{durationMs:0}}}));
 assert.equal(launcher.bootstrap.runtime.state.intents['intent:admitted'].status,'completed');assert.equal(calls.filter(item=>Array.isArray(item)&&item[0]==='wait').length,2);
 assert.equal((await query(portFor(authority,agentId),'task.get',task.taskRef)).status,'running');
 const stopped=await launcher.stop();assert.equal(stopped.state,'stopped');assert.equal(bot.quitReason,'launcher_stopped');assert.ok(calls.includes('world.close'));
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,state:stopped.state,observations:started.runtime.runtime.observations.events.length,action:executed.result.status,calls:calls.length}));
}finally{await launcher.stop();}
