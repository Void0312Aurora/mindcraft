import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { summarizeBeliefs, compactObservations } from '../../src/mct/runtime/navigation-context.js';
import { craftingSessionFor } from '../../src/mct/adapters/minecraft/crafting-session.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import Vec3 from 'vec3';
import { openProbeTask } from './probe-task.mjs';

// Real LLM chooses queries, recipe IDs, repetitions and verification.
// Setup changes only this probe player's inventory. No recipe is preselected.
const mode=process.env.MCT_CRAFTING_MODE??'hand';
if(!['hand','workbench'].includes(mode))throw new Error('unknown crafting probe mode');
const bench=mode==='workbench';
const fixture=bench?{item:'wooden_pickaxe',outputCount:1,materials:{birch_planks:3,stick:2},tablePosition:{x:-5,y:100,z:34}}:{item:'stick',outputCount:4,materials:{birch_planks:2},tablePosition:null};
const agentId=bench?'MCT_TableLLM':'MCT_CraftLLM';
const runId='run:crafting-'+mode+'-feedback-'+new Date().toISOString().replace(/[:.]/g,'-');
const directory=resolve('run/evidence',runId.replaceAll(':','_'));
await mkdir(directory,{recursive:true});
const summary={runId,agentId,startedAt:new Date().toISOString(),realMinecraft:true,realLlmInvoked:false,mode,fixture,windows:[],maxDecisions:bench?8:6,maxDurationMs:150000,maxTotalTokens:bench?36000:24000,requests:0,decisions:[],queries:[],actions:[],verified:false,verificationScope:'primitive_fixture_acceptance',rootGoalVerified:false};
const profile=JSON.parse(await readFile('config/mct-mvp/model.local.json','utf8')).model;
const properties=await readFile('run/ordinary-survival-1.20.1/server.properties','utf8');
const password=properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
if(!password)throw new Error('local RCON configuration required');
const rcon=new RconClient({port:25576,password});
const command=async text=>{let timer;try{return (await Promise.race([rcon.command(text),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('RCON timeout')),5000);})])).body;}finally{clearTimeout(timer);}};
const controller=new AbortController();const deadline=setTimeout(()=>controller.abort('probe deadline'),summary.maxDurationMs);
let entry,probe,totalTokens=0,localCraftSucceeded=false,crafting=null,lastResult=null,fixtureTableCreated=false;
try{
 await rcon.connect();summary.playersBefore=await command('list');
 entry=await createProductionEntry({config:{agentId,runId,minecraft:{host:'127.0.0.1',port:25587,auth:'offline',version:'1.20.1',username:agentId,plugins:true},model:{providerName:'configured:'+profile.api,profile:{...profile,params:{...(profile.params??{}),max_tokens:4096}}},runtime:{autoObserveWorld:true,requiredCapabilities:['craft','observe']}},transportOptions:{host:'127.0.0.1',port:30887,members:[agentId]}});
 await entry.host.start();const bot=entry.launcher.bot,bootstrap=entry.launcher.bootstrap,world=entry.launcher.worldAdapter??bootstrap.worldAdapter;
 probe=await openProbeTask(bootstrap,{objective:'Bounded primitive crafting probe; model selects recipe and repetitions, independent fixture acceptance only.',ttlMs:summary.maxDurationMs+10000});
 summary.probeTask={taskRef:probe.taskRef,leaseId:probe.lease.id,fence:probe.lease.fence,rootGoalVerified:false};
 summary.setup={clear:await command('clear '+agentId),materials:[]};
 bot.on('windowOpen',window=>summary.windows.push({kind:'open',type:window.type,id:window.id,inventoryStart:window.inventoryStart,slots:window.slots.length}));
 bot.on('windowClose',window=>summary.windows.push({kind:'close',type:window?.type??null,id:window?.id??null}));
 for(const [item,count] of Object.entries(fixture.materials))summary.setup.materials.push(await command('give '+agentId+' minecraft:'+item+' '+count));
 if(bench){summary.setup.teleport=await command('tp '+agentId+' -5.5 100 35.5');const p=fixture.tablePosition;summary.setup.initialAir=await command('execute if block '+p.x+' '+p.y+' '+p.z+' minecraft:air');if(!summary.setup.initialAir.includes('Test passed'))throw new Error('fixture cell is not air; existing world preserved');summary.setup.table=await command('setblock '+p.x+' '+p.y+' '+p.z+' minecraft:crafting_table keep');fixtureTableCreated=summary.setup.table.includes('Changed the block');if(!fixtureTableCreated)throw new Error('fixture table was not created');}
 await new Promise((resolve,reject)=>{let timer;const cleanup=()=>{clearTimeout(timer);bot.inventory.removeListener('updateSlot',done);bot.removeListener('move',done);bot.removeListener('blockUpdate',done);};const done=()=>{const items=bot.inventory.items();const counts=name=>items.filter(item=>item.name===name).reduce((s,item)=>s+item.count,0);const p=fixture.tablePosition;const pose=bot.entity?.position;const ready=Object.entries(fixture.materials).every(([name,count])=>counts(name)===count)&&items.length===Object.keys(fixture.materials).length&&(!bench||(pose&&Math.hypot(pose.x+5.5,pose.y-100,pose.z-35.5)<.25&&bot.blockAt(new Vec3(p.x,p.y,p.z))?.name==='crafting_table'));if(ready){cleanup();resolve();}};timer=setTimeout(()=>{cleanup();reject(new Error('inventory/workstation fixture not observed'));},7000);bot.inventory.on('updateSlot',done);bot.on('move',done);bot.on('blockUpdate',done);done();});
 summary.initialInventory=bot.inventory.items().map(item=>({item:item.name,count:item.count}));
 const contract={instructions:'You control this resource task. Return one JSON {intentId,choice:{kind,input?,reason?},rationale?}. Kinds: query_crafting, craft, verify, report_blocked. Query the real catalog before selecting an explicit recipeId. Select a feasible recipe yourself using current materials; do not assume the first recipe. crafts means repetitions, not output count. Only one successful batch is allowed in this fixture. After a local inventory-delta result, independently verify; never infer server acceptance or Task completion from SDK success. Failure, partial execution and unknown state require your next decision, with no automatic retries.',tools:{query_crafting:'input:{item,crafts?,offset?,maxRecipes?,recipeId?,craftingTablePosition?}. Read complete recipe/material/table facts. The returned crafting report is supplied at context.crafting.',craft:'input:{item,recipeId,crafts,craftingTablePosition?}. Explicitly supply the selected workstation when required. No gathering, movement or workstation creation.',verify:'Read fresh local inventory, independent server NBT, and real 3x3 window evidence when required.',report_blocked:'Explicit terminal reason.'},toolLimits:{maxDecisions:summary.maxDecisions,actionTimeoutMs:10000,maxSuccessfulBatches:1},limits:{maxTotalTokens:summary.maxTotalTokens},dataEncoding:'Recipe report is at context.crafting to preserve material facts under the context depth bound. Detailed raw observations and action evidence are retained separately.'};
 const history=[];
 for(let index=0;index<summary.maxDecisions&&!controller.signal.aborted;index++){
  const observed=await bootstrap.observe({scope:'self'});const intentId='intent:crafting:'+index;
  summary.requests++;summary.realLlmInvoked=true;
  const response=await bootstrap.decide({runId,agentId,intentId,revision:index,contract,goal:{objective:'Produce exactly '+fixture.outputCount+' '+fixture.item+' from the starting inventory, then request independent verification. Preserve unrelated items.',workstations:bench?[{position:fixture.tablePosition,block:'crafting_table',source:'fixture'}]:[],localCraftSucceeded},crafting,observations:compactObservations(observed.observations??[]),beliefs:summarizeBeliefs(bootstrap.runtime.beliefs()),lastResult,history,decisionsRemaining:summary.maxDecisions-index},{signal:controller.signal});
  totalTokens+=response.usage?.totalTokens??0;summary.totalTokens=totalTokens;
  const record={choice:response.decision?.choice??null,rationale:response.decision?.rationale??null,usage:response.usage,dispatched:false};summary.decisions.push(record);
  if(totalTokens>summary.maxTotalTokens)throw new Error('token budget exceeded before dispatch');
  if(response.status!=='accepted')throw new Error('model decision not accepted: '+response.status);
  const choice=response.decision.choice;record.dispatched=true;console.log(JSON.stringify({event:'crafting.decision',index:index+1,choice}));
  if(choice.kind==='report_blocked'){lastResult={status:'blocked',reason:choice.reason};break;}
  if(choice.kind==='query_crafting'){
   const observation=world.observe({...choice.input,scope:'crafting'});summary.queries.push(observation);crafting=observation.value;
   lastResult={status:'observed',kind:observation.kind,observedAt:crafting.observedAt};
  }else if(choice.kind==='craft'){
   if(localCraftSucceeded){lastResult={status:'rejected',error:{code:'ONE_BATCH_LIMIT',message:'Observe or verify; another successful batch is outside this fixture.'}};}
   else if(choice.input?.item!==fixture.item){lastResult={status:'rejected',error:{code:'FIXTURE_OUTPUT_LIMIT',message:'This fixture permits only '+fixture.item+' output.'}};}
   else{
    const action=await probe.execute({status:'accepted',intentId,choice:{capability:'craft',input:{...choice.input,timeoutMs:10000}}});summary.actions.push(action);
    const error=action.result.error?{...action.result.error}:null;if(error?.inspection){crafting=error.inspection;delete error.inspection;}
    lastResult={status:action.result.status,error,output:action.result.result?.result??action.result.result};localCraftSucceeded=action.result.ok;
    console.log(JSON.stringify({event:'crafting.action',status:lastResult.status,error}));
   }
  }else if(choice.kind==='verify'){
   const items=bot.inventory.items();const count=name=>items.filter(item=>item.name===name).reduce((sum,item)=>sum+item.count,0);
   const serverCondition='execute if entity @a[name='+agentId+',nbt={Inventory:[{id:"minecraft:'+fixture.item+'",Count:'+fixture.outputCount+'b}]}]'+Object.keys(fixture.materials).map(name=>' unless entity @a[name='+agentId+',nbt={Inventory:[{id:"minecraft:'+name+'"}]}]').join('');
   const server=await command(serverCondition),nbt=await command('data get entity '+agentId+' Inventory');
   const p=fixture.tablePosition;const serverTable=bench?await command('execute if block '+p.x+' '+p.y+' '+p.z+' minecraft:crafting_table'):null;
   const realWorkbenchWindow=summary.windows.some(window=>window.kind==='open'&&window.type.startsWith('minecraft:crafting')&&window.inventoryStart===10);
   summary.verification={local:Object.fromEntries([fixture.item,...Object.keys(fixture.materials)].map(name=>[name,count(name)])),serverCondition,server,nbt,serverTable,realWorkbenchWindow};
   summary.verified=summary.actions.length>0&&count(fixture.item)===fixture.outputCount&&Object.keys(fixture.materials).every(name=>count(name)===0)&&server.includes('Test passed')&&(!bench||(realWorkbenchWindow&&serverTable.includes('Test passed')));
   lastResult={status:summary.verified?'verified':'not_verified',...summary.verification};if(summary.verified)break;
  }else{lastResult={status:'rejected',error:{code:'UNKNOWN_TOOL',received:choice.kind}};}
  history.push({choice,result:lastResult});
 }
 summary.lastResult=lastResult;summary.health=await command('data get entity '+agentId+' Health');summary.food=await command('data get entity '+agentId+' foodLevel');
}catch(error){summary.error={code:error.code??'PROBE_FAILED',message:error.message};summary.usageAccountingIncomplete=summary.requests>summary.decisions.length;}
finally{
 clearTimeout(deadline);controller.abort('probe finished');summary.totalTokens=totalTokens;
 try{await entry?.launcher.bootstrap?.stop();await probe?.release();summary.probeLeaseReleased=Boolean(probe);}catch(error){summary.probeLeaseCleanupError={code:error.code??'PROBE_RELEASE_FAILED',message:error.message};}
 try{if(entry&&!craftingSessionFor(entry.launcher.bot)){summary.fixtureCleanup=await command('clear '+agentId);if(fixtureTableCreated){const p=fixture.tablePosition;summary.tableCleanup=await command('execute if block '+p.x+' '+p.y+' '+p.z+' minecraft:crafting_table run setblock '+p.x+' '+p.y+' '+p.z+' minecraft:air');}}else if(entry)summary.cleanupDeferred='SDK crafting call is still draining; fixture was preserved.';}catch(error){summary.cleanupError=error.message;}
 try{await entry?.host.stop('crafting_probe_complete');summary.hostStopped=Boolean(entry);}catch(error){summary.cleanupError=error.message;}
 rcon.close();summary.finishedAt=new Date().toISOString();await writeFile(join(directory,'summary.json'),JSON.stringify(summary,null,2));
}
console.log(JSON.stringify({event:'crafting.finished',verificationScope:summary.verificationScope,rootGoalVerified:false,verified:summary.verified,decisions:summary.decisions.length,queries:summary.queries.length,actions:summary.actions.length,totalTokens,summaryPath:join(directory,'summary.json'),error:summary.error??null}));
if(!summary.verified)process.exitCode=1;
