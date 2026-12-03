import { readCraftInventory, craftItemCount } from './crafting-inspection.js';
// Correlate nearby new drop events, this bot's pickup event and inventory gain.
// This is evidence, not a promise about server loot tables or source identity.
export function createPickupTracker({bot,target,pickup,waitMs=2000,now=()=>Date.now()}){
 const itemId=bot.registry?.itemsByName?.[pickup.item]?.id;
 const before=craftItemCount(readCraftInventory(bot),{id:itemId,metadata:null});
 if(before===null)throw {code:'INVENTORY_UNKNOWN',message:'Initial pickup item count is unknown.'};
 if(typeof bot.on!=='function'||typeof bot.inventory?.on!=='function')throw {code:'PICKUP_OBSERVATION_UNAVAILABLE',message:'Drop, playerCollect and inventory events are required.'};
 const existingIds=new Set(Object.keys(bot.entities??{}).map(Number));
 const drops=new Map(),pickups=[];let truncated=false,timer=null,resolveWait=null,cancelled=false,closed=false;
 const snapshot=()=>{const after=craftItemCount(readCraftInventory(bot),{id:itemId,metadata:null});const gain=after===null?null:after-before;const matching=pickups.filter(value=>value.self&&value.nearbyNewDrop&&value.item===pickup.item);const unique=new Map(matching.map(value=>[value.entityId,value]));const eventCount=[...unique.values()].reduce((sum,value)=>sum+(value.count??0),0);return {item:pickup.item,minCount:pickup.minCount,before,after,gain,dropObserved:drops.size>0,selfPickupObserved:matching.length>0,selfPickupDeclaredCount:eventCount,confirmed:gain!==null&&gain>=pickup.minCount&&eventCount>=pickup.minCount,drops:[...drops.values()],pickups:[...pickups],eventsTruncated:truncated,source:'nearby_drop_plus_self_playerCollect_plus_local_inventory_delta'};};
 const finish=()=>{if(resolveWait){clearTimeout(timer);const resolve=resolveWait;resolveWait=null;resolve(snapshot());}};
 const check=()=>{if(snapshot().confirmed)finish();};
 const itemOf=entity=>{try{const item=entity?.getDroppedItem?.();return {item:item?.name??bot.registry?.items?.[item?.type]?.name??null,count:Number.isSafeInteger(item?.count)&&item.count>0?item.count:null};}catch{return {item:null,count:null};}};
 const dropped=entity=>{const p=entity?.position;if(existingIds.has(entity?.id)||!Number.isSafeInteger(entity?.id)||!p||!['x','y','z'].every(key=>Number.isFinite(p[key]))||Math.hypot(p.x-target.x-.5,p.y-target.y-.5,p.z-target.z-.5)>2)return;if(drops.size>=16){truncated=true;return;}drops.set(entity.id,{entityId:entity.id,position:{x:p.x,y:p.y,z:p.z},...itemOf(entity),observedAt:now()});check();};
 const collected=(collector,entity)=>{if(pickups.length>=16){truncated=true;return;}const drop=drops.get(entity?.id),current=itemOf(entity);pickups.push({entityId:entity?.id??null,collectorId:collector?.id??null,self:collector?.id!==undefined&&collector.id===bot.entity?.id,nearbyNewDrop:Boolean(drop),item:drop?.item??current.item,count:drop?.count??current.count,observedAt:now()});check();};
 bot.on('itemDrop',dropped);bot.on('playerCollect',collected);bot.inventory.on('updateSlot',check);
 const cleanup=()=>{if(closed)return;closed=true;clearTimeout(timer);bot.removeListener('itemDrop',dropped);bot.removeListener('playerCollect',collected);bot.inventory.removeListener('updateSlot',check);};
 return {snapshot,wait(){if(cancelled||snapshot().confirmed)return Promise.resolve(snapshot());return new Promise(resolve=>{resolveWait=resolve;timer=setTimeout(finish,waitMs);check();});},cancel(){cancelled=true;finish();cleanup();},cleanup};
}
