import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createProductionEntry } from '../../src/mct/runtime/production-entry.js';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import { summarizeBeliefs, compactObservations } from '../../src/mct/runtime/navigation-context.js';
import { openProbeTask } from './probe-task.mjs';

// Bounded live capability probe. Only the LLM chooses placements/recovery.
// Fixture setup gives this probe's bot two stones and a known starting pose.
const agentId = 'MCT_PlaceLLM';
const runId = `run:placement-feedback-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const directory = resolve('run/evidence', runId.replaceAll(':', '_'));
await mkdir(directory, { recursive: true });
const summary = { runId, agentId, realMinecraft: true, realLlmInvoked: false, maxDecisions: 5, maxDurationMs: 150000, maxTotalTokens: 24000, decisions: [], actions: [], previews: [], verified: false, verificationScope: 'primitive_fixture_acceptance', rootGoalVerified: false };
const properties = await readFile('run/ordinary-survival-1.20.1/server.properties', 'utf8');
const password = properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();
if (!password) throw new Error('local RCON configuration required');
const profile = JSON.parse(await readFile('config/mct-mvp/model.local.json', 'utf8')).model;
const rcon = new RconClient({ port: 25576, password });
const command = async text => { let timer; try { return (await Promise.race([rcon.command(text), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('RCON timeout')), 5000); })])).body; } finally { clearTimeout(timer); } };
const candidates = [{x:-5,y:99,z:35},{x:-4,y:100,z:35},{x:-6,y:100,z:35},{x:-5,y:100,z:34},{x:-5,y:100,z:36}];
const same = (a,b) => a && b && ['x','y','z'].every(key=>a[key]===b[key]);
let entry, probe, placedTarget=null, totalTokens=0;
const controller = new AbortController(); const deadline = setTimeout(()=>controller.abort('probe deadline'), summary.maxDurationMs);
try {
 await rcon.connect(); summary.playersBefore = await command('list');
 entry = await createProductionEntry({ config: { agentId, runId, minecraft: {host:'127.0.0.1',port:25587,auth:'offline',version:'1.20.1',username:agentId,plugins:true}, model:{providerName:`configured:${profile.api}`,profile:{...profile,params:{...(profile.params??{}),max_tokens:4096}}}, runtime:{autoObserveWorld:true,requiredCapabilities:['place','observe']} }, transportOptions:{host:'127.0.0.1',port:30887,members:[agentId]} });
 await entry.host.start(); const bot=entry.launcher.bot, bootstrap=entry.launcher.bootstrap;
 summary.setup={teleport:await command(`tp ${agentId} -5.5 100 35.5`),inventory:await command(`give ${agentId} minecraft:stone 2`)};
 await new Promise((resolve,reject)=>{let timer; const ready=()=>{const p=bot.entity?.position;if(p&&Math.hypot(p.x+5.5,p.y-100,p.z-35.5)<0.25&&bot.inventory.items().some(item=>item.name==='stone'&&item.count>=2)){clearTimeout(timer);bot.removeListener('move',ready);bot.removeListener('windowUpdate',ready);bot.inventory.removeListener('updateSlot',ready);resolve();}};timer=setTimeout(()=>{bot.removeListener('move',ready);bot.inventory.removeListener('updateSlot',ready);reject(new Error('setup not observed'));},7000);bot.on('move',ready);bot.on('windowUpdate',ready);bot.inventory.on('updateSlot',ready);ready();});
 const world=entry.launcher.worldAdapter??bootstrap.worldAdapter;
 probe=await openProbeTask(bootstrap,{objective:'Bounded primitive placement probe; model selects candidate and recovery, independent fixture acceptance only.',ttlMs:summary.maxDurationMs+10000});
 summary.probeTask={taskRef:probe.taskRef,leaseId:probe.lease.id,fence:probe.lease.fence,rootGoalVerified:false};
 summary.initialPreviews=candidates.map(target=>world.previewPlacement({block:'stone',target}));
 if(!summary.initialPreviews.some(p=>p.ok)) throw new Error('fixture has no observed ready destination');
 const contract={instructions:'You decide placement and recovery from real observations. Return one JSON {intentId,choice:{kind,target?,reason?},rationale?}. Kinds: observe_placement (read one candidate), place (place one stone at a candidate), verify (ask independent goal check), report_blocked. Choose the destination yourself. Occupied or unknown cells must be preserved. Do not navigate or dig. A failed action requires your next decision; no automatic retry. After placement choose verify. Never invent a success.',tools:{observe_placement:'Read scope=placement for a target.',place:'One stone at explicit integer target, optional adjacent referencePosition.',verify:'Read live target block and external RCON; callback success alone is insufficient.',report_blocked:'Explicit terminal reason.'},toolLimits:{maxDecisions:5,timeoutMs:10000},limits:{maxTotalTokens:summary.maxTotalTokens},dataEncoding:'Previews are read-only facts, readiness is not an execution permit.'};
 const history=[]; let lastResult=null;
 for(let index=0;index<summary.maxDecisions&&!controller.signal.aborted;index++){
  const observed=await bootstrap.observe({scope:'self'});
  const intentId=`intent:placement:${index}`; const response=await bootstrap.decide({runId,agentId,intentId,revision:index,contract,goal:{objective:'Place exactly one stone in an initially empty candidate cell, preserve all pre-existing blocks, then request independent verification.',candidates},previews:summary.initialPreviews.map(p=>({target:p.target,status:p.status,targetBlock:p.targetBlock,inventory:p.inventory,failures:p.failures,selectedReference:p.selectedReference,selfCollision:p.selfCollision,observedAt:p.observedAt})),observations:compactObservations(observed.observations??[]),beliefs:summarizeBeliefs(bootstrap.runtime.beliefs()),history,lastResult,decisionsRemaining:summary.maxDecisions-index},{signal:controller.signal});
  summary.realLlmInvoked=true; totalTokens+=response.usage?.totalTokens??0; summary.totalTokens=totalTokens;
  const record={choice:response.decision?.choice??null,rationale:response.decision?.rationale??null,usage:response.usage,dispatched:false}; summary.decisions.push(record);
  if(totalTokens>summary.maxTotalTokens) throw new Error('token budget exceeded before dispatch');
  if(response.status!=='accepted') throw new Error(`decision not accepted: ${response.status}`);
  const choice=response.decision.choice; record.dispatched=true; console.log(JSON.stringify({event:'placement.decision',index:index+1,choice}));
  if(choice.kind==='report_blocked'){lastResult={status:'blocked',reason:choice.reason};break;}
  if(choice.kind==='verify'){
   if(!placedTarget){lastResult={status:'not_verified',reason:'no confirmed placement'};}
   else {const p=world.previewPlacement({block:'stone',target:placedTarget}); const text=await command(`execute if block ${placedTarget.x} ${placedTarget.y} ${placedTarget.z} minecraft:stone`); summary.verification={target:placedTarget,worldBlock:p.targetBlock,rcon:text}; summary.verified=p.targetBlock?.name==='stone'&&text.includes('Test passed'); lastResult={status:summary.verified?'verified':'not_verified',...summary.verification}; if(summary.verified)break;}
  } else {
   if(!candidates.some(p=>same(p,choice.target)))throw new Error('choice outside fixture candidates');
   if(choice.kind==='observe_placement'){const p=world.observe({scope:'placement',block:'stone',target:choice.target});summary.previews.push(p);lastResult={status:'observed',observation:p};}
   else if(choice.kind==='place'){
    if(placedTarget){lastResult={status:'rejected',reason:'one-block fixture limit'};}
    else {const action=await probe.execute({status:'accepted',intentId,choice:{capability:'place',input:{block:'stone',target:choice.target,referencePosition:choice.referencePosition,timeoutMs:10000}}}); summary.actions.push(action); lastResult={status:action.result.status,error:action.result.error,output:action.result.result?.result??action.result.result}; console.log(JSON.stringify({event:'placement.action',status:lastResult.status,error:lastResult.error})); if(action.result.ok)placedTarget=choice.target;}
   } else throw new Error('unsupported choice kind');
  }
  history.push({choice,result:lastResult});
 }
 summary.totalTokens=totalTokens; summary.lastResult=lastResult; summary.health=await command(`data get entity ${agentId} Health`); summary.food=await command(`data get entity ${agentId} foodLevel`);
} catch(error){summary.error={code:error.code??'PROBE_FAILED',message:error.message};}
finally{
 clearTimeout(deadline);controller.abort('probe finished');
 try{await entry?.launcher.bootstrap?.stop();await probe?.release();summary.probeLeaseReleased=Boolean(probe);}catch(error){summary.probeLeaseCleanupError={code:error.code??'PROBE_RELEASE_FAILED',message:error.message};}
 if(placedTarget){const initial=summary.initialPreviews?.find(p=>same(p.target,placedTarget));if(['air','cave_air','void_air'].includes(initial?.targetBlock?.name)){try{summary.fixtureCleanup=await command(`execute if block ${placedTarget.x} ${placedTarget.y} ${placedTarget.z} minecraft:stone run setblock ${placedTarget.x} ${placedTarget.y} ${placedTarget.z} minecraft:${initial.targetBlock.name}`);}catch(error){summary.cleanupError=error.message;}}}
 try{await entry?.host.stop('placement_probe_complete');summary.hostStopped=Boolean(entry);}catch(error){summary.cleanupError=error.message;}rcon.close();summary.finishedAt=new Date().toISOString();await writeFile(join(directory,'summary.json'),JSON.stringify(summary,null,2));
}
console.log(JSON.stringify({event:'placement.finished',verificationScope:summary.verificationScope,rootGoalVerified:false,verified:summary.verified,decisions:summary.decisions.length,actions:summary.actions.length,totalTokens,summaryPath:join(directory,'summary.json'),error:summary.error??null}));
if(!summary.verified)process.exitCode=1;
