import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { evaluateStoneSet } from './stone-set-acceptance.mjs';
const directory='run/evidence/run_stone-set-2026-11-08T15-39-21-991Z';
const raw=await readFile(directory+'/summary.json','utf8'),summary=JSON.parse(raw),evidence=summary.verification;
const independent=evaluateStoneSet({inventorySnbt:evidence.rawInventory,healthResponse:evidence.health,stats:evidence.stats,initialEmpty:evidence.initialEmpty});
const output={at:new Date().toISOString(),kind:'offline_structural_recheck_of_original_server_evidence',newWorldAccess:false,newLlmCalls:false,source:'summary.json',sourceSha256:createHash('sha256').update(raw).digest('hex'),originalRunVerified:summary.verified,taskVerified:summary.result?.verification?.verified===true,inventoryStableAcrossTerminalReads:summary.finalInventory===evidence.rawInventory,healthStableAcrossTerminalReads:summary.finalHealth===evidence.health,independent,verified:independent.verified&&summary.verified===true&&summary.result?.verification?.verified===true&&summary.finalInventory===evidence.rawInventory};
await writeFile(directory+'/independent-recheck.json',JSON.stringify(output,null,2));console.log(JSON.stringify(output));if(!output.verified)process.exitCode=1;
