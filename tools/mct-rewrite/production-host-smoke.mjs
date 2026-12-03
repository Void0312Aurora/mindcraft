import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { newAuthority, openTask, waitForIntent, worldFixture, connectAgent, socketExchange, succeed } from './coordination-fixture.mjs';

const runId='run:production-host',authority=newAuthority({runId,members:['A','B']});
const bot=new EventEmitter();bot.entity={position:{x:0,y:64,z:0}};bot.player={username:'A'};bot.quit=()=>{};
const world=worldFixture({runId,agentId:'A'});
const launcher=new MctProductionLauncher({agentId:'A',runId,coordinationAuthority:authority,bot,botFactory:async()=>bot,capabilityFacadeFactory:null,worldAdapterFactory:()=>world,driverFactory:()=>({wait:async input=>({waitedMs:input.durationMs??0})}),modelProvider:{async generate(){return {output:JSON.stringify({intentId:'intent:host',choice:{capability:'wait',input:{durationMs:0}},status:'accepted'})};}}});
const socketHost=new MctSocketIoHost({transportOptions:{runId,authority,members:['A','B']}}),host=new MctProductionHost({launcher,socketHost});
const sockets=[];
try{
 const started=await host.start(),url=`http://${started.network.host}:${started.network.port}`;assert.equal(started.launchers.length,1);assert.equal(host.launcher,host.launchers[0]);assert.equal(host.controllers.size,0);assert.equal(typeof host.startNavigationGoal,'undefined');assert.equal(typeof host.stopNavigationGoal,'undefined');
 const a=await connectAgent(url,'A');sockets.push(a.socket);const b=await connectAgent(url,'B');sockets.push(b.socket);
 assert.equal(a.value.session.agentId,'A');assert.equal(b.value.session.agentId,'B');
 const message=succeed(await socketExchange(a.socket,'message','message.result',{requestId:'message:host:command',message:{id:'message:host:1',recipientIds:['B'],body:{kind:'coordination',data:{ready:true}}}}));
 assert.equal(message.senderId,'A');assert.equal(message.delivery,undefined,'stored does not imply LLM consumption');
 const inbox=succeed(await socketExchange(b.socket,'inbox','inbox.result',{}));assert.equal(inbox[0].id,message.id);
 const task=await openTask({authority,agentId:'A'});
 await waitForIntent(launcher.bootstrap.runtime,'intent:host',()=>launcher.bootstrap.admitIntent({id:'intent:host',taskRef:task.taskRef,lease:task.lease,goal:'wait',choice:{capability:'wait',input:{durationMs:0}}}));
 const events=socketHost.transport.snapshot({}).events;
 assert.ok(events.some(event=>event.type==='message.stored'));assert.ok(events.some(event=>event.type==='runtime.action.completed'));
 const projected=events.find(event=>event.type==='runtime.action.completed');assert.equal(projected.payload.agentId,'A');assert.equal(projected.payload.event.type,'runtime.action.completed');
 assert.equal(launcher.bootstrap.authority,authority);assert.equal(socketHost.transport.authority,authority);
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,message:message.id,inbox:inbox.length,runtimeEvent:projected.type,sharedAuthority:true}));
}finally{for(const socket of sockets)socket.disconnect();await host.stop();}
