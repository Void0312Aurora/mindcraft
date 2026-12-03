import { readFile, mkdir, writeFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { bodyActionsFor } from '../../src/mct/adapters/minecraft/crafting-session.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { STONE_SET_ITEMS, parseInventorySnbt, evaluateStoneSet } from './stone-set-acceptance.mjs';
import pathfinderModule from 'mineflayer-pathfinder';

// Live opt-in harness: host opens only the immutable root below. The configured
// model chooses every task DAG, resource site, quantity, recipe and retry. No
// delivery task, production order or verifier callback is constructed here.
const items=[...STONE_SET_ITEMS],agentId='MCT_StoneSet';
const runId='run:stone-set-'+new Date().toISOString().replace(/[:.]/g,'-'),directory=resolve('run/evidence',runId.replaceAll(':','_'));await mkdir(directory,{recursive:true});
const eventFile=await open(join(directory,'events.jsonl'),'a');let writeChain=Promise.resolve();
const summary={runId,agentId,startedAt:new Date().toISOString(),realMinecraft:true,realLlmInvoked:false,items,initialInventory:null,verified:false,decisions:[],actions:[],queries:[],scoreboard:[],setup:{resourceItemsGiven:0,resourceBlocksCreated:0,preselectedResourceCoordinates:false,recipeIdsProvided:false,productionOrderProvided:false},limits:{maxDecisions:160,maxDurationMs:1200000,maxTotalTokens:1200000}};
const profile=JSON.parse(await readFile('config/mct-mvp/model.local.json','utf8')).model;
const properties=await readFile('run/ordinary-survival-1.20.1/server.properties','utf8'),password=properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();if(!password)throw new Error('RCON configuration absent');
const rcon=new RconClient({port:25576,password});
const command=async text=>{let timer;try{return(await Promise.race([rcon.command(text),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('RCON timeout')),5000);})])).body;}finally{clearTimeout(timer);}};
const createdTables=[],scoreNames=[];let entry,previousDifficulty=null,recordingFailed=false,pendingPlacement=null;
const onEvent=event=>{
 writeChain=writeChain.then(()=>eventFile.appendFile(JSON.stringify(event)+'\n')).catch(error=>{recordingFailed=true;summary.recorderError=error.message;void entry?.host.stopGoal('evidence_recording_failed');});
 if(event.type==='autonomy.goal.decision'){summary.realLlmInvoked=true;summary.decisions.push(event.payload);const choice=event.payload.decision?.choice;pendingPlacement=choice?.kind==='place'?choice.input:null;console.log(JSON.stringify({event:'stone.decision',index:summary.decisions.length,choice,usage:event.payload.usage}));}
 if(event.type==='autonomy.goal.action'){summary.actions.push(event.payload);const result=event.payload.result;console.log(JSON.stringify({event:'stone.action',capability:event.payload.capability,ok:result?.ok,error:result?.error??null}));if(event.payload.capability==='place'&&result?.ok&&pendingPlacement&&(pendingPlacement.blockType??pendingPlacement.block)==='crafting_table'&&pendingPlacement.target)createdTables.push({...pendingPlacement.target});pendingPlacement=null;}
 if(event.type==='autonomy.goal.tool_result'){const choice=event.payload.choice;if(choice?.kind?.startsWith('query_')||choice?.kind==='observe'||choice?.kind==='terrain_query')summary.queries.push({choice,result:event.payload.result});if(event.payload.result?.error)console.log(JSON.stringify({event:'stone.feedback',choice:choice?.kind,result:event.payload.result}));}
};
try{
 await rcon.connect();summary.playersBefore=await command('list');const difficulty=await command('difficulty');previousDifficulty=difficulty.match(/difficulty is (peaceful|easy|normal|hard)/i)?.[1]?.toLowerCase()??null;if(!previousDifficulty)throw new Error('difficulty baseline unknown: '+difficulty);summary.setup.difficultyBefore=difficulty;summary.setup.difficulty=await command('difficulty peaceful');summary.setup.time=await command('time set day');
 entry=await createProductionEntry({config:{agentId,runId,minecraft:{host:'127.0.0.1',port:25587,version:'1.20.1',auth:'offline',username:agentId,plugins:true},model:{providerName:'configured:'+profile.api,profile:{...profile,params:{...(profile.params??{}),max_tokens:8192}}},runtime:{autoObserveWorld:true,requiredCapabilities:['navigate','collect','dig','craft','place','observe']}},transportOptions:{host:'127.0.0.1',port:30887,members:[agentId]}});
 await entry.host.start();const bot=entry.launcher.bot;
 bot.autoEat?.disable?.();if(!bot.mctMovements&&typeof bot.pathfinder?.setMovements==='function')bot.mctMovements=new pathfinderModule.Movements(bot);if(bot.mctMovements){bot.mctMovements.canDig=false;bot.mctMovements.scafoldingBlocks=[];bot.mctMovements.allow1by1towers=false;bot.pathfinder.setMovements(bot.mctMovements);}
 summary.setup.pluginPolicy={autoEatDisabled:bot.autoEat?.disabled,canDig:bot.mctMovements?.canDig,scafoldingBlocks:bot.mctMovements?.scafoldingBlocks,allow1by1towers:bot.mctMovements?.allow1by1towers,sameMovements:bot.pathfinder.movements===bot.mctMovements};
 if(!summary.setup.pluginPolicy.sameMovements||summary.setup.pluginPolicy.autoEatDisabled!==true||summary.setup.pluginPolicy.canDig!==false||summary.setup.pluginPolicy.scafoldingBlocks?.length!==0)throw new Error('pure movement policy not established');
 summary.setup.clear=await command('clear '+agentId);summary.setup.survival=await command('gamemode survival '+agentId);
 await new Promise((resolve,reject)=>{let timer;const done=()=>{if(bot.inventory.items().length===0&&!bot.currentWindow&&!bot.inventory.selectedItem){clearTimeout(timer);bot.inventory.removeListener('updateSlot',done);resolve();}};timer=setTimeout(()=>{bot.inventory.removeListener('updateSlot',done);reject(new Error('empty local inventory not observed'));},5000);bot.inventory.on('updateSlot',done);done();});
 summary.initialInventory=await command('data get entity '+agentId+' Inventory');const initial=parseInventorySnbt(summary.initialInventory);summary.initialInventoryParsed=initial;if(initial.status!=='known'||initial.inventory.length!==0)throw new Error('strict complete server inventory is not empty');summary.initialPosition={...bot.entity.position};
 const suffix=String(Date.now()).slice(-6);for(let i=0;i<items.length;i++){const objective='mcts'+suffix+'_'+i,add=await command('scoreboard objectives add '+objective+' minecraft.crafted:minecraft.'+items[i]);if(!add.includes('Created new objective'))throw new Error('crafted stat objective not established: '+add);scoreNames.push(objective);const set=await command('scoreboard players set '+agentId+' '+objective+' 0');if(!set.includes('to 0'))throw new Error('crafted baseline not established');summary.scoreboard.push({item:items[i],objective,baseline:0});}
 bot.on('windowOpen',window=>{summary.windows??=[];summary.windows.push({kind:'open',type:window.type,inventoryStart:window.inventoryStart});});
 // Host/Authority freeze this original current-world contract. Historical crafted
 // deltas are recorded below as a separate post-run check, never root predicates.
 summary.rootContract={id:'goal:stone-set',objective:'Starting empty, independently obtain materials and craft five brand-new stone tools. Finish alive with at least one stone sword, pickaxe, axe, shovel and hoe of Damage 0 simultaneously in your own inventory. Choose tasks, dependencies, resource sites, tools, quantities, workstation placement, movement, recipe IDs, production order and recovery yourself. Do not use commands. Request independent root verification when complete.',participants:[agentId],acceptance:[...items.map(item=>({id:'tool:'+item,type:'inventory',subject:agentId,item,min:1,maxDamage:0,dimension:'overworld'})),{id:'alive',type:'health',subject:agentId,min:Number.MIN_VALUE,dimension:'overworld'}],constraints:[],maxAgeMs:5000};
 await writeFile(join(directory,'setup.json'),JSON.stringify({...summary,processId:process.pid},null,2));
 const interrupt=()=>{void entry.host.stopGoal('manual_interrupt');};process.once('SIGINT',interrupt);process.once('SIGTERM',interrupt);
 try{summary.result=await entry.host.startGoal(summary.rootContract,{...summary.limits,modelTimeoutMs:90000,actionTimeoutMs:25000,toolTimeoutMs:30000,onEvent,onFinish:()=>writeChain});}finally{process.removeListener('SIGINT',interrupt);process.removeListener('SIGTERM',interrupt);}
 summary.finalInventory=await command('data get entity '+agentId+' Inventory');summary.finalHealth=await command('data get entity '+agentId+' Health');summary.finalFood=await command('data get entity '+agentId+' foodLevel');
 const stats=[];for(const score of summary.scoreboard){const response=await command('scoreboard players get '+agentId+' '+score.objective),match=response.match(/^\S+ has (-?\d+) \[[^\]\r\n]+\]$/),after=match?Number(match[1]):null;stats.push({...score,response,after,delta:Number.isSafeInteger(after)?after-score.baseline:null});}
 const strict=evaluateStoneSet({inventorySnbt:summary.finalInventory,healthResponse:summary.finalHealth,stats,initialEmpty:initial.inventory.length===0}),parsed=parseInventorySnbt(summary.finalInventory);
 const newTools=parsed.status==='known'&&items.every(item=>{const matching=parsed.inventory.filter(entry=>entry.id==='minecraft:'+item);return matching.reduce((sum,entry)=>sum+entry.count,0)>=1&&matching.every(entry=>entry.damagePresent&&entry.damage===0);});
 summary.independentCrossCheck={source:'strict_complete_server_snbt',legacyHistoricalDiagnostics:strict,allRequiredToolsDamageZero:newTools,rawInventory:summary.finalInventory,rawHealth:summary.finalHealth,craftedStatsRecordedSeparately:stats,verified:initial.inventory.length===0&&parsed.status==='known'&&strict.health.known&&strict.health.value>0&&newTools&&!recordingFailed};
 summary.localInventory=bot.inventory.items().map(item=>({item:item.name,count:item.count,damage:item.durabilityUsed??null}));
 summary.verified=summary.result.status==='succeeded'&&summary.result.verification?.verified===true&&summary.independentCrossCheck.verified;
 summary.controllers=entry.host.snapshot().controllers;summary.coordination=entry.launcher.bootstrap.runtime.coordination.snapshot();
}catch(error){summary.error={code:error.code??'PROBE_FAILED',message:error.message};}
finally{
 try{await entry?.host.stopGoal('probe_finalizing');}catch{}
 try{if(entry&&bodyActionsFor(entry.launcher.bot).length===0){summary.cleanupInventory=await command('clear '+agentId);summary.cleanupTables=[];for(const p of createdTables)summary.cleanupTables.push(await command('execute if block '+p.x+' '+p.y+' '+p.z+' minecraft:crafting_table run setblock '+p.x+' '+p.y+' '+p.z+' minecraft:air'));}else if(entry)summary.cleanupDeferred='SDK action still draining; world mutations preserved.';}catch(error){summary.cleanupError=error.message;}
 try{await entry?.host.stop('stone_probe_complete');summary.hostStopped=Boolean(entry);}catch(error){summary.cleanupError=error.message;}
 try{for(const objective of scoreNames)await command('scoreboard objectives remove '+objective);if(previousDifficulty)summary.restoreDifficulty=await command('difficulty '+previousDifficulty);}catch(error){summary.cleanupError=error.message;}
 rcon.close();await writeChain;await eventFile.close();summary.finishedAt=new Date().toISOString();await writeFile(join(directory,'summary.json'),JSON.stringify(summary,null,2));
}
console.log(JSON.stringify({event:'stone.finished',verified:summary.verified,status:summary.result?.status??'failed',decisions:summary.decisions.length,actions:summary.actions.length,totalTokens:summary.result?.budget?.totalTokens??null,summaryPath:join(directory,'summary.json'),error:summary.error??null}));if(!summary.verified)process.exitCode=1;
