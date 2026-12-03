import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { MctProductionHost } from '../../src/mct/runtime/production-host.js';
import { MctProductionLauncher } from '../../src/mct/runtime/production-launcher.js';
import { MctSocketIoHost } from '../../src/mct/transport/socketio-host.js';
import { newAuthority, openTask, waitForIntent, worldFixture } from './coordination-fixture.mjs';

const requests=[];
const modelServer=createServer(async(request,response)=>{
 let body='';for await(const chunk of request)body+=chunk;requests.push(JSON.parse(body));
 response.writeHead(200,{'content-type':'application/json'});
 response.end(JSON.stringify({id:'integrated-model-request',model:'fixture-integrated',choices:[{message:{content:JSON.stringify({intentId:'intent:model-host',choice:{capability:'wait',input:{durationMs:0}},status:'accepted',confidence:0.95})}}],usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}}));
});
await new Promise(resolve=>modelServer.listen(0,'127.0.0.1',resolve));
const modelAddress=modelServer.address(),runId='run:model-host',authority=newAuthority({runId,members:['A']});
const bot=new EventEmitter();bot.entity={position:{x:0,y:64,z:0}};bot.player={username:'A'};bot.quit=()=>{};
const world=worldFixture({runId,agentId:'A'});
const launcher=new MctProductionLauncher({agentId:'A',runId,coordinationAuthority:authority,bot,botFactory:async()=>bot,capabilityFacadeFactory:null,worldAdapterFactory:()=>world,driverFactory:()=>({wait:async input=>({waitedMs:input.durationMs??0})}),modelProviderUrl:`http://127.0.0.1:${modelAddress.port}`,modelApiKeyEnv:null,modelName:'fixture-integrated'});
const socketHost=new MctSocketIoHost({transportOptions:{runId,authority,members:['A']}}),host=new MctProductionHost({launcher,socketHost});
try{
 await host.start();
 const task=await openTask({authority,agentId:'A'});
 const decision=await launcher.bootstrap.decide({intentId:'intent:model-host',intents:[{id:'intent:model-host',goal:'wait through integrated model'}]});
 assert.equal(decision.status,'accepted');assert.equal(decision.decision.choice.capability,'wait');
 await waitForIntent(launcher.bootstrap.runtime,'intent:model-host',()=>launcher.bootstrap.admitIntent({id:'intent:model-host',taskRef:task.taskRef,lease:task.lease,goal:'wait through integrated model',choice:decision.decision.choice}));
 const executed=launcher.bootstrap.runtime.state.intents['intent:model-host'];assert.equal(executed.status,'completed');
 assert.equal(requests.length,1);assert.equal(requests[0].model,'fixture-integrated');assert.equal(requests[0].response_format.type,'json_object');
 assert.equal(decision.usage.totalTokens,30);
 const events=socketHost.transport.snapshot({}).events;assert.ok(events.some(event=>event.type==='runtime.action.completed'));
 assert.equal(launcher.bootstrap.authority,socketHost.transport.authority);
 console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,modelFixtureRequests:requests.length,decision:decision.status,action:executed.status,runtimeEvent:'runtime.action.completed'}));
}finally{await host.stop();await new Promise(resolve=>modelServer.close(resolve));}
