// Read-only synthesis of this phase's real evidence, not an execution/verifier port.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
const directory=resolve('run/evidence/full-unification-audit-20261109');
const load=async path=>{try{return JSON.parse(await readFile(path,'utf8'));}catch(error){if(error.code==='ENOENT')return null;throw error;}};
const dirs=await readdir(resolve('run/evidence'),{withFileTypes:true});
const summaries=[];
for(const dir of dirs.filter(entry=>entry.isDirectory()&&entry.name.startsWith('run_unified-'))){
    const path=join(resolve('run/evidence'),dir.name,'summary.json'),value=await load(path);
    if(value)summaries.push({path,value});
}
const paid=summaries.filter(row=>row.value.realMinecraft===true&&row.value.realLlmInvoked===true&&['single','multi','stone'].includes(row.value.mode)).sort((a,b)=>a.value.startedAt.localeCompare(b.value.startedAt));
const fixtures=summaries.filter(row=>row.value.realMinecraft===true&&row.value.realLlmInvoked===false&&row.value.autonomousLlmProof===false).sort((a,b)=>a.value.startedAt.localeCompare(b.value.startedAt));
const rows=paid.map(({path,value})=>({path,runId:value.runId,mode:value.mode,scenario:value.scenario??'full',startedAt:value.startedAt,finishedAt:value.finishedAt,status:value.result?.status??'failed',success:value.success===true,
    rootVerified:value.result?.verification?.verified===true,independentServerVerified:value.independentAcceptance?.verified===true,planningAcceptance:value.planningAcceptance??null,planningObserved:value.planningObserved??null,
    planCount:value.authority?.plans?.length??0,taskStateCounts:(value.authority?.tasks??[]).reduce((counts,task)=>{counts[task.status]=(counts[task.status]??0)+1;return counts;},{}),
    messageEvents:{stored:(value.authority?.events??[]).filter(event=>event.type==='message.stored').length,consumed:(value.authority?.events??[]).filter(event=>event.type==='message.consumed').length},
    model:value.model??{note:'The preserved local configured profile was used; see invocation and provider usage events.'},requests:value.result?.budget?.decisions??null,acceptedDecisions:value.decisions?.length??0,
    actionAttempts:value.result?.budget?.actions??value.actions?.length??0,tokens:value.result?.budget?.totalTokens??null,tokenLimit:value.result?.budget?.maxTotalTokens??value.limits?.maxTotalTokens??null,
    outputTokenLimit:value.result?.budget?.maxOutputTokens??value.limits?.maxOutputTokens??null,budgetStopReason:value.result?.budget?.reason??null,
    usageAccountingIncomplete:value.result?.budget?.accountingIncomplete??null,pendingReservations:value.result?.budget?.pendingReservations??null,
    agentTerminals:value.result?.agentResults?.map(agent=>({agentId:agent.agentId,status:agent.status,reason:agent.reason??null}))??[],hostStopped:value.hostStopped===true,recorderFailure:value.recorderFailure??null,error:value.error??null}));
const single=rows.filter(row=>row.mode==='single'&&row.scenario==='full'&&row.success&&row.rootVerified&&row.independentServerVerified&&row.planningAcceptance?.explicitDependencies&&row.planningAcceptance?.verifiedHistoricalTask);
const cooperative=rows.filter(row=>row.mode==='multi'&&row.success&&row.rootVerified&&row.independentServerVerified&&row.planningAcceptance?.sharedCommittedPlan&&row.planningAcceptance?.messageConsumed&&row.planningAcceptance?.allParticipantsActed);
const multiResource=rows.filter(row=>row.mode==='multi'&&row.scenario==='full'&&row.success&&row.rootVerified&&row.independentServerVerified);
const regressions=[];
for(const dir of dirs.filter(entry=>entry.isDirectory()&&entry.name.startsWith('stone-set-regression-'))){const path=join(resolve('run/evidence'),dir.name,'regression-summary.json'),value=await load(path);if(value)regressions.push({path,value});}
regressions.sort((a,b)=>a.path.localeCompare(b.path));
const latestRegression=regressions.at(-1)??null;
const syntax=await load(join(directory,'syntax-and-scope.json'));
const cleanup=await load(join(directory,'cleanup.json'));
const latestFixture=fixtures.at(-1)??null;
const fixturePassed=latestFixture?.value.passed===true || latestFixture?.value.success===true;
const result={generatedAt:new Date().toISOString(),scope:'Full unified abstraction implementation and bounded actual single-agent resource/navigation plus multi-agent cooperation acceptance. This synthesis does not turn artifacts into trusted runtime evidence.',
    acceptance:{singleAgentResourcesAndDag:single.length>0,multiAgentCooperation:cooperative.length>0,multiAgentResourceDelivery:multiResource.length>0,
        multiAgentResourceDeliveryClaimed:multiResource.length>0,realExecutionFixturePassed:fixturePassed,latestRegressionPassed:latestRegression?.value.ok===true,
        syntaxPassed:syntax!==null&&syntax.syntaxFailures?.length===0,ownedEnvironmentStopped:cleanup?.ownedEnvironmentStopped===true},
    successfulSingleRuns:single.map(row=>row.runId),successfulCooperationRuns:cooperative.map(row=>row.runId),successfulMultiResourceRuns:multiResource.map(row=>row.runId),
    paidTotals:{requests:rows.reduce((sum,row)=>sum+(row.requests??0),0),acceptedDecisions:rows.reduce((sum,row)=>sum+row.acceptedDecisions,0),actionAttempts:rows.reduce((sum,row)=>sum+row.actionAttempts,0),reportedTokens:rows.reduce((sum,row)=>sum+(row.tokens??0),0),
        tokenLiabilityUpperBound:rows.every(row=>Number.isFinite(row.tokens)&&Number.isFinite(row.tokenLimit))?rows.reduce((sum,row)=>sum+(row.usageAccountingIncomplete===false?row.tokens:row.tokenLimit),0):null,
        usageAccountingNote:'reportedTokens includes returned usage only. Unknown usage after cancellation is not zero and is bounded conservatively by that run\'s original hard token limit; no later provider call is admitted after uncertainty.',
        allUsageKnown:rows.every(row=>row.usageAccountingIncomplete===false&&row.tokens!==null),allReservationsSettled:rows.every(row=>row.pendingReservations===0),allHostsStopped:rows.every(row=>row.hostStopped)},
    paidRuns:rows,latestExecutionFixture:latestFixture?{path:latestFixture.path,runId:latestFixture.value.runId,passed:fixturePassed,scenarios:latestFixture.value.scenarios,autonomousLlmProof:false}:null,
    latestRegression:latestRegression?{path:latestRegression.path,...latestRegression.value}:null,syntax,cleanup,
    limitations:['The separate multi-agent material-search/delivery scenario remains a negative unless listed as successful; it is never relabeled by the separate rendezvous scenario.','Paid tests use the dedicated ordinary Minecraft 1.20.1 peaceful world reused between runs, with empty inventories independently confirmed. They do not establish universal survival, every seed, every dimension or Tellus performance.','Runtime invariants are independent of LLM competence, output limits and search efficiency; failure/budget receipts are retained.']};
result.requiredObjectiveEvidenceComplete=result.acceptance.singleAgentResourcesAndDag&&result.acceptance.multiAgentCooperation&&result.acceptance.realExecutionFixturePassed&&result.acceptance.latestRegressionPassed&&result.acceptance.syntaxPassed&&result.acceptance.ownedEnvironmentStopped&&result.paidTotals.allHostsStopped&&result.paidTotals.allReservationsSettled;
await writeFile(join(directory,'completion-summary.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({path:join(directory,'completion-summary.json'),requiredObjectiveEvidenceComplete:result.requiredObjectiveEvidenceComplete,acceptance:result.acceptance,paidTotals:result.paidTotals}));
if(process.argv.includes('--require-complete')&&!result.requiredObjectiveEvidenceComplete)process.exitCode=1;
