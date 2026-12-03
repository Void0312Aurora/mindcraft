import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import Vec3 from 'vec3';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { summarizeBeliefs, compactObservations } from '../../src/mct/runtime/navigation-context.js';
import { bodyActionsFor } from '../../src/mct/adapters/minecraft/crafting-session.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { openProbeTask } from './probe-task.mjs';
const agentId='MCT_MineLLM',target={x:-6,y:102,z:35};
const runId='run:collection-feedback-'+new Date().toISOString().replace(/[:.]/g,'-');
const directory=resolve('run/evidence',runId.replaceAll(':','_'));await mkdir(directory,{recursive:true});
const summary={runId,agentId,target,startedAt:new Date().toISOString(),realMinecraft:true,realLlmInvoked:false,maxDecisions:6,maxDurationMs:150000,maxTotalTokens:24000,requests:0,decisions:[],queries:[],actions:[],verified:false,verificationScope:'primitive_fixture_acceptance',rootGoalVerified:false};
const profile=JSON.parse(await readFile('config/mct-mvp/model.local.json','utf8')).model;
const props=await readFile('run/ordinary-survival-1.20.1/server.properties','utf8');const password=props.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();if(!password)throw new Error('local RCON configuration required');
const rcon=new RconClient({port:25576,password});const command=async text=>{let timer;try{return (await Promise.race([rcon.command(text),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('RCON timeout')),5000);})])).body;}finally{clearTimeout(timer);}};
const controller=new AbortController(),deadline=setTimeout(()=>controller.abort('probe deadline'),summary.maxDurationMs);
let entry,probe,totalTokens=0,collection=null,lastResult=null,fixtureCreated=false;
try{
 await rcon.connect();summary.playersBefore=await command('list');
 entry=await createProductionEntry({config:{agentId,runId,minecraft:{host:'127.0.0.1',port:25587,auth:'offline',version:'1.20.1',username:agentId,plugins:true},model:{providerName:'configured:'+profile.api,profile:{...profile,params:{...(profile.params??{}),max_tokens:4096}}},runtime:{autoObserveWorld:true,requiredCapabilities:['collect','dig','observe']}},transportOptions:{host:'127.0.0.1',port:30887,members:[agentId]}});
 await entry.host.start();const bot=entry.launcher.bot,bootstrap=entry.launcher.bootstrap,world=entry.launcher.worldAdapter??bootstrap.worldAdapter;
 probe=await openProbeTask(bootstrap,{objective:'Bounded primitive collection probe; model owns tool selection and recovery, not a root goal.',ttlMs:summary.maxDurationMs+10000});
 summary.probeTask={taskRef:probe.taskRef,leaseId:probe.lease.id,fence:probe.lease.fence,rootGoalVerified:false};
 summary.setup={clear:await command('clear '+agentId),tool:await command('give '+agentId+' minecraft:wooden_pickaxe 1'),pose:await command('tp '+agentId+' -5.5 100 35.5')};
 summary.setup.initialAir=await command('execute if block '+target.x+' '+target.y+' '+target.z+' minecraft:air');if(!summary.setup.initialAir.includes('Test passed'))throw new Error('fixture cell is occupied; existing blocks preserved');
 summary.setup.stone=await command('setblock '+target.x+' '+target.y+' '+target.z+' minecraft:stone keep');fixtureCreated=summary.setup.stone.includes('Changed the block');if(!fixtureCreated)throw new Error('fixture stone not created');
 await new Promise((resolve,reject)=>{let timer;const cleanup=()=>{clearTimeout(timer);bot.removeListener('move',done);bot.removeListener('blockUpdate',done);bot.inventory.removeListener('updateSlot',done);};const done=()=>{const items=bot.inventory.items(),p=bot.entity?.position;if(p&&Math.hypot(p.x+5.5,p.y-100,p.z-35.5)<.25&&items.length===1&&items[0].name==='wooden_pickaxe'&&bot.blockAt(new Vec3(target.x,target.y,target.z))?.name==='stone'){cleanup();resolve();}};timer=setTimeout(()=>{cleanup();reject(new Error('mining fixture not observed'));},7000);bot.on('move',done);bot.on('blockUpdate',done);bot.inventory.on('updateSlot',done);done();});
 const contract={instructions:'You own this collection task. Return one JSON {intentId,choice:{kind,input?,reason?},rationale?}. Kinds: query_collection, collect, verify, report_blocked. Query the explicit target before acting; choose a tool yourself from real facts. Tool name must be unambiguous, otherwise select toolSlot. Do not assume the first tool. Collect requires explicit target, expected block, tool or toolSlot and pickup.item/minCount. No movement, alternative targets, tool creation or block placement. Block removed, dropped item and inventory pickup are distinct observations. If an action fails after block removal, verify or query rather than blindly repeating. Goal verification is independent of local SDK observations.',tools:{query_collection:'input:{target,tool?,toolSlot?,operation?:collect|dig}. Returns block, reach, visibility, static drop candidates and tool facts at context.collection.',collect:'input:{target,block,tool?,toolSlot?,pickup:{item,minCount},pickupWaitMs?}. One specified block; no auto-search or movement.',verify:'Read fresh local block/inventory and independent server conditions for air and cobblestone pickup.',report_blocked:'Explain factual obstruction.'},toolLimits:{maxDecisions:6,actionTimeoutMs:10000,blocksPerAction:1},limits:{maxTotalTokens:summary.maxTotalTokens},dataEncoding:'Collection report is kept at context.collection; raw observations and full action evidence are retained separately.'};
 const history=[];
 for(let index=0;index<summary.maxDecisions&&!controller.signal.aborted;index++){
  const observed=await bootstrap.observe({scope:'self'}),intentId='intent:collection:'+index;summary.requests++;summary.realLlmInvoked=true;
  const response=await bootstrap.decide({runId,agentId,intentId,revision:index,contract,goal:{objective:'Collect exactly one cobblestone item by mining the fixture stone, then request independent verification. Preserve other blocks and items.',target},collection,observations:compactObservations(observed.observations??[]),beliefs:summarizeBeliefs(bootstrap.runtime.beliefs()),lastResult,history,decisionsRemaining:summary.maxDecisions-index},{signal:controller.signal});
  totalTokens+=response.usage?.totalTokens??0;summary.totalTokens=totalTokens;const record={choice:response.decision?.choice??null,rationale:response.decision?.rationale??null,usage:response.usage,dispatched:false};summary.decisions.push(record);
  if(totalTokens>summary.maxTotalTokens)throw new Error('token budget exceeded before dispatch');if(response.status!=='accepted')throw new Error('decision not accepted: '+response.status);const choice=response.decision.choice;record.dispatched=true;console.log(JSON.stringify({event:'collection.decision',index:index+1,choice}));
  if(choice.kind==='report_blocked'){lastResult={status:'blocked',reason:choice.reason};break;}
  if(choice.kind==='query_collection'||choice.kind==='collect'){
   if(!choice.input?.target||!['x','y','z'].every(key=>choice.input.target[key]===target[key])){lastResult={status:'rejected',error:{code:'FIXTURE_TARGET_LIMIT',message:'Select the one explicit fixture target.'}};}
   else if(choice.kind==='query_collection'){const observed=world.observe({...choice.input,scope:'collection'});summary.queries.push(observed);collection=observed.value;lastResult={status:'observed',kind:observed.kind,observedAt:collection.observedAt};}
   else{const action=await probe.execute({status:'accepted',intentId,choice:{capability:'collect',input:{...choice.input,timeoutMs:10000}}});summary.actions.push(action);const error=action.result.error?{...action.result.error}:null;if(error?.inspection){collection=error.inspection;delete error.inspection;}lastResult={status:action.result.status,error,output:action.result.result?.result??action.result.result};console.log(JSON.stringify({event:'collection.action',status:lastResult.status,error}));}
  }else if(choice.kind==='verify'){
   const localBlock=bot.blockAt(new Vec3(target.x,target.y,target.z));const count=bot.inventory.items().filter(item=>item.name==='cobblestone').reduce((sum,item)=>sum+item.count,0);
   const serverCondition='execute if block '+target.x+' '+target.y+' '+target.z+' minecraft:air if entity @a[name='+agentId+',nbt={Inventory:[{id:"minecraft:cobblestone",Count:1b}]}]';const server=await command(serverCondition),nbt=await command('data get entity '+agentId+' Inventory');
   summary.verification={localBlock:localBlock?.name??null,localCobblestone:count,serverCondition,server,nbt};summary.verified=summary.actions.length>0&&localBlock?.name==='air'&&count===1&&server.includes('Test passed');lastResult={status:summary.verified?'verified':'not_verified',...summary.verification};if(summary.verified)break;
  }else lastResult={status:'rejected',error:{code:'UNKNOWN_TOOL',received:choice.kind}};
  history.push({choice,result:lastResult});
 }
 summary.lastResult=lastResult;summary.health=await command('data get entity '+agentId+' Health');summary.food=await command('data get entity '+agentId+' foodLevel');
}catch(error){summary.error={code:error.code??'PROBE_FAILED',message:error.message};summary.usageAccountingIncomplete=summary.requests>summary.decisions.length;}
finally{
 clearTimeout(deadline);controller.abort('probe finished');summary.totalTokens=totalTokens;
 try{await entry?.launcher.bootstrap?.stop();await probe?.release();summary.probeLeaseReleased=Boolean(probe);}catch(error){summary.probeLeaseCleanupError={code:error.code??'PROBE_RELEASE_FAILED',message:error.message};}
 try{if(entry&&bodyActionsFor(entry.launcher.bot).length===0){summary.fixtureCleanup=await command('clear '+agentId);if(fixtureCreated)summary.blockCleanup=await command('execute if block '+target.x+' '+target.y+' '+target.z+' minecraft:stone run setblock '+target.x+' '+target.y+' '+target.z+' minecraft:air');}else if(entry)summary.cleanupDeferred='Mining SDK is still draining; fixture was preserved.';}catch(error){summary.cleanupError=error.message;}
 try{await entry?.host.stop('collection_probe_complete');summary.hostStopped=Boolean(entry);}catch(error){summary.cleanupError=error.message;}
 rcon.close();summary.finishedAt=new Date().toISOString();await writeFile(join(directory,'summary.json'),JSON.stringify(summary,null,2));
}
console.log(JSON.stringify({event:'collection.finished',verificationScope:summary.verificationScope,rootGoalVerified:false,verified:summary.verified,decisions:summary.decisions.length,queries:summary.queries.length,actions:summary.actions.length,totalTokens,summaryPath:join(directory,'summary.json'),error:summary.error??null}));if(!summary.verified)process.exitCode=1;
