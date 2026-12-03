import assert from 'node:assert/strict';
import { MineflayerCapabilityFacade } from '../../src/mct/adapters/minecraft/mineflayer-capability-facade.js';
import { MineflayerWorldAdapter } from '../../src/mct/adapters/minecraft/mineflayer-world-adapter.js';
import { RealCapabilityDrivers } from '../../src/mct/adapters/minecraft/real-capability-drivers.js';
import { ActionExecutor } from '../../src/mct/adapters/minecraft/action-executor.js';
import { ModelGateway } from '../../src/mct/adapters/model/model-gateway.js';
import { inspectPlacement } from '../../src/mct/adapters/minecraft/placement-inspection.js';

const key = p => `${p.x},${p.y},${p.z}`;
const target = { x: 2, y: 64, z: 0 };
function fixture() {
    const blocks = new Map(); let placed = 0, equipped = 0;
    const bot = {
        entity: { position: { x: 0.5, y: 64, z: 0.5 } }, game: { dimension: 'overworld' },
        health: 20, food: 20, time: { age: 100 },
        registry: { blocksByName: { stone: { id: 1 }, dirt: { id: 2 } } },
        inventory: { items: () => [{ name: 'stone', count: 3 }] },
        blockAt(p) { const name = blocks.has(key(p)) ? blocks.get(key(p)) : p.y === 63 ? 'dirt' : 'air'; return name === null ? null : { name, position: p, stateId: name === 'air' ? 0 : 1, boundingBox: name === 'air' ? 'empty' : 'block' }; },
        async equip() { equipped++; },
        async placeBlock(reference, face) { placed++; blocks.set(key({ x: reference.position.x + face.x, y: reference.position.y + face.y, z: reference.position.z + face.z }), 'stone'); },
        stopDigging() {},
    };
    const facade = new MineflayerCapabilityFacade({ bot, defaultTimeoutMs: 1000 });
    return { bot, blocks, facade, counts: () => ({ placed, equipped }) };
}
const checked=[];
async function check(name, work) { await work(); checked.push(name); }
await check('preview-is-read-only-and-bounded', () => { const f=fixture(); let reads=0; const original=f.bot.blockAt; f.bot.blockAt=p=>{ reads++; return original(p); }; const p=f.facade.inspectPlacement({ block:'stone',target }); assert.equal(p.status,'ready'); assert.equal(reads,7); assert.equal(p.supports.length,6); assert.equal(p.limits.maxReach,4.5); assert.deepEqual(f.counts(),{placed:0,equipped:0}); });
await check('occupied-no-equip-no-overwrite-with-diagnostics', async()=>{ const f=fixture(); f.blocks.set(key(target),'dirt'); const r=await f.facade.place({block:'stone',target}); assert.equal(r.error.code,'TARGET_OCCUPIED'); assert.equal(r.error.field,'target'); assert.equal(r.error.details.block.name,'dirt'); assert.ok(r.error.message); assert.deepEqual(f.counts(),{placed:0,equipped:0}); });
await check('invalid-coordinate-and-count-not-clamped', async()=>{ const f=fixture(); for (const p of [{...target,x:2.2},{...target,x:'2'},{...target,x:null}]) { const r=await f.facade.place({block:'stone',target:p}); assert.equal(r.error.code,'INVALID_TARGET'); } assert.equal((await f.facade.place({block:'stone',target,count:2})).error.code,'INVALID_COUNT'); assert.deepEqual(f.counts(),{placed:0,equipped:0}); });
await check('unknown-destination-is-not-air', async()=>{ const f=fixture(); f.blocks.set(key(target),null); const r=await f.facade.place({block:'stone',target}); assert.equal(r.error.code,'TARGET_UNLOADED'); assert.equal(f.counts().placed,0); });
await check('missing-item-vs-unknown-inventory', async()=>{ const f=fixture(); f.bot.inventory.items=()=>[]; assert.equal((await f.facade.place({block:'stone',target})).error.code,'MISSING_ITEM'); f.bot.inventory={}; assert.equal((await f.facade.place({block:'stone',target})).error.code,'INVENTORY_UNKNOWN'); });
await check('unloaded-support-vs-observed-no-support',()=>{ const f=fixture(); f.blocks.set('2,63,0',null); assert.equal(f.facade.inspectPlacement({block:'stone',target}).error.code,'SUPPORT_UNKNOWN'); f.blocks.set('2,63,0','air'); assert.equal(f.facade.inspectPlacement({block:'stone',target}).error.code,'NO_REFERENCE_BLOCK'); });
await check('reach-is-a-hard-configured-constraint',async()=>{ const f=fixture(); const r=await f.facade.place({block:'stone',target:{x:20,y:64,z:0},maxReach:1000}); assert.equal(r.error.code,'OUT_OF_REACH'); assert.equal(r.error.allowed.maxReach,4.5); assert.equal(f.counts().placed,0); });
await check('model-selected-reference-is-respected',async()=>{ const f=fixture(); const r=await f.facade.place({block:'stone',target,referencePosition:{x:2,y:65,z:0}}); assert.equal(r.error.code,'NO_REFERENCE_BLOCK'); assert.equal(f.counts().placed,0); const p=f.facade.inspectPlacement({block:'stone',target,referencePosition:{x:2,y:63,z:0}}); assert.equal(p.status,'ready'); });
await check('world-changed-after-preview-is-rejected',async()=>{ const f=fixture(); assert.equal(f.facade.inspectPlacement({block:'stone',target}).ok,true); f.blocks.set(key(target),'dirt'); assert.equal((await f.facade.place({block:'stone',target})).error.code,'TARGET_OCCUPIED'); assert.equal(f.counts().placed,0); });
await check('world-changed-during-equip-is-rejected',async()=>{ const f=fixture(); f.bot.equip=async()=>{f.blocks.set(key(target),'dirt');}; assert.equal((await f.facade.place({block:'stone',target})).error.code,'TARGET_OCCUPIED'); assert.equal(f.counts().placed,0); });
await check('dimension-change-during-equip-is-rejected',async()=>{ const f=fixture(); f.bot.equip=async()=>{f.bot.game.dimension='the_nether';}; assert.equal((await f.facade.place({block:'stone',target})).error.code,'DIMENSION_MISMATCH'); assert.equal(f.counts().placed,0); });
await check('callback-without-world-change-is-not-success',async()=>{ const f=fixture(); f.bot.placeBlock=async()=>{}; const r=await f.facade.place({block:'stone',target}); assert.equal(r.error.code,'PLACEMENT_NOT_CONFIRMED'); assert.equal(r.error.received.name,'air'); });
await check('observed-block-is-not-task-verification',async()=>{ const f=fixture(); const r=await f.facade.place({block:'stone',target}); assert.equal(r.status,'succeeded'); assert.equal(r.result.confirmation,'block_observed'); assert.equal(r.result.taskVerified,false); assert.equal(f.bot.blockAt(target).name,'stone'); assert.equal(f.counts().placed,1); });
await check('cancel-during-equip-blocks-late-placement',async()=>{ const f=fixture(); let resume, started; const begun=new Promise(resolve=>{started=resolve;}); f.bot.equip=()=>new Promise(resolve=>{resume=resolve;started();}); const c=new AbortController(); const pending=f.facade.place({block:'stone',target},{signal:c.signal}); await begun; c.abort('new command'); const r=await pending; assert.equal(r.status,'cancelled'); resume(); await new Promise(resolve=>setImmediate(resolve)); assert.equal(f.counts().placed,0); });
await check('timeout-during-equip-blocks-late-placement',async()=>{ const f=fixture(); let resume,started; const begun=new Promise(resolve=>{started=resolve;}); f.bot.equip=()=>new Promise(resolve=>{resume=resolve;started();}); const pending=f.facade.place({block:'stone',target,timeoutMs:10}); await begun; assert.equal((await pending).status,'timed_out'); resume(); await new Promise(resolve=>setImmediate(resolve)); assert.equal(f.counts().placed,0); });
await check('world-query-publishes-factual-preview',()=>{ const f=fixture(); const world=new MineflayerWorldAdapter({bot:f.bot,clock:()=>1234,agentId:'A'}); const observed=world.observe({scope:'placement',block:'stone',target}); assert.equal(observed.kind,'placement_preview'); assert.equal(observed.value.status,'ready'); assert.equal(observed.value.observedAt,1234); assert.equal(f.counts().placed,0); world.close(); });
await check('unknown-position-does-not-become-reach-proof',()=>{ const f=fixture(); delete f.bot.entity; const r=inspectPlacement({bot:f.bot,input:{block:'stone',target}}); assert.equal(r.error.code,'POSITION_UNKNOWN'); assert.ok(!r.failures.some(e=>['OUT_OF_REACH','NO_REFERENCE_BLOCK'].includes(e.code))); });
await check('observed-self-collision-and-unknown-shapes-stay-distinct',async()=>{
 const f=fixture(); f.bot.entity.width=0.6; f.bot.entity.height=1.8; f.bot.registry.blockCollisionShapes={blocks:{stone:1},shapes:{1:[[0,0,0,1,1,1]]}};
 const ownCell={x:0,y:64,z:0}; const p=f.facade.inspectPlacement({block:'stone',target:ownCell}); assert.equal(p.selfCollision,true); assert.equal(p.error.code,'TARGET_INTERSECTS_SELF');
 assert.equal((await f.facade.place({block:'stone',target:ownCell})).error.code,'TARGET_INTERSECTS_SELF'); assert.equal(f.counts().placed,0);
 assert.equal(f.facade.inspectPlacement({block:'stone',target}).selfCollision,false);
 f.bot.registry.blockCollisionShapes.blocks.stone=[1,2]; assert.equal(f.facade.inspectPlacement({block:'stone',target:ownCell}).selfCollision,null);
});
await check('model-chooses-correction-and-driver-preserves-evidence',async()=>{
 const f=fixture(); f.blocks.set(key(target),'dirt'); const alternate={x:3,y:64,z:0};
 const executor=new ActionExecutor({drivers:new RealCapabilityDrivers({bot:f.facade}).drivers});
 let turns=0; const gateway=new ModelGateway({provider:{async generate(request){
   turns++; if(turns===1) return {output:JSON.stringify({intentId:request.context.intentId,choice:{kind:'place',input:{block:'stone',target}}})};
   assert.equal(request.context.lastResult.error.code,'TARGET_OCCUPIED');
   assert.equal(request.context.lastResult.error.details.block.name,'dirt');
   assert.ok(request.context.lastResult.error.message);
   return {output:JSON.stringify({intentId:request.context.intentId,choice:{kind:'place',input:{block:'stone',target:alternate}}})};
 }}});
 let result=null; for(let i=0;i<2;i++){const decision=await gateway.requestDecision({runId:'run:placement',agentId:'A',intentId:`intent:${i}`,revision:i,lastResult:result}); assert.equal(decision.status,'accepted'); result=await executor.execute({id:`action:${i}`,capability:'place',input:decision.decision.choice.input}); if(i===0) assert.equal(f.counts().placed,0);}
 assert.equal(result.status,'succeeded'); assert.deepEqual(result.result.result.position,alternate); assert.equal(f.bot.blockAt(target).name,'dirt'); assert.equal(f.bot.blockAt(alternate).name,'stone'); assert.equal(f.counts().placed,1); executor.dispose();
});
console.log(JSON.stringify({ok:true,offline:true,realLlmInvoked:false,realMinecraft:false,checks:checked.length,scenarios:checked}));
