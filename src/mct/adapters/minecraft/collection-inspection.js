// Read-only facts for one caller-selected block and caller-selected tool.
import { createHash } from 'node:crypto';
import Vec3 from 'vec3';
import { bodyActionsFor } from './crafting-session.js';
const AIR=new Set(['air','cave_air','void_air']);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value??{},key);
const name=value=>typeof value==='string'?value.trim().replace(/^minecraft:/,''):'';
const point=value=>object(value)&&['x','y','z'].every(key=>typeof value[key]==='number'&&Number.isFinite(value[key]))?{x:value.x,y:value.y,z:value.z}:null;
const fact=block=>block?{name:block.name??null,type:block.type??null,stateId:block.stateId??null,diggable:typeof block.diggable==='boolean'?block.diggable:null,hardness:block.hardness??null,material:block.material??null}:null;
export function collectionLimits(){return {maxReach:4.5,maxTools:16,maxDigTimeMs:20000,maxPickupWaitMs:2000,blocksPerAction:1,selection:'Explicit integer target, expected block name, and tool (hand/held/name or toolSlot). No automatic search, route, tool choice, placement or retry.',drops:'Registry candidates are not guaranteed quantities or pickup. Collect requires pickup.item/minCount plus correlated self pickup and local inventory gain.',digTime:'SDK estimate, including its inWater=false limitation. Local block disappearance does not prove server acceptance.'};}
export function toolFingerprint(item){if(!item)return 'hand';try{return createHash('sha256').update(JSON.stringify({type:item.type,metadata:item.metadata??null,nbt:item.nbt??null,components:item.components??null,componentMap:item.componentMap??null,removedComponents:item.removedComponents??null},(_key,value)=>typeof value==='bigint'?{bigint:String(value)}:value instanceof Map?{map:[...value.entries()].sort(([a],[b])=>String(a).localeCompare(String(b)))}:value)).digest('hex').slice(0,24);}catch{return null;}}
function enchants(item){try{return Array.isArray(item?.enchants)?item.enchants.map(value=>({name:value.name,lvl:value.lvl})):[];}catch{return null;}}
function toolFact(bot,block,item,slot){
 const enchantments=enchants(item);let harvest=null,time=null,timeStatus='unknown';
 if(block&&typeof block.canHarvest==='function'){try{const value=block.canHarvest(item?.type??null);harvest=value==null?false:typeof value==='boolean'?value:Boolean(value);}catch{}}
 if(block&&typeof block.digTime==='function'&&enchantments&&typeof bot.entity?.onGround==='boolean'&&typeof bot.game?.gameMode==='string'){
  try{const copy=Object.assign(Object.create(Object.getPrototypeOf(block)),block);if(copy.material==='incorrect_for_wooden_tool')copy.material='mineable/pickaxe';const headSlot=bot.getEquipmentDestSlot?.('head');const helmet=headSlot===undefined?null:bot.inventory?.slots?.[headSlot];const head=enchants(helmet);const duration=copy.digTime(item?.type??null,bot.game.gameMode==='creative',false,!bot.entity.onGround,[...enchantments,...(head??[])],bot.entity.effects??{});if(duration===Infinity)timeStatus='infinite';else if(Number.isFinite(duration)&&duration>=0){time=duration;timeStatus='estimated';}}catch{}
 }
 return {tool:item?.name??'hand',toolSlot:slot??null,itemId:item?.type??null,count:item?.count??0,metadata:item?.metadata??null,fingerprint:toolFingerprint(item),enchants:enchantments,durabilityUsed:item?.durabilityUsed??null,canHarvest:harvest,digTimeMs:time,digTimeStatus:timeStatus};
}
export function resolveCollectionRequest({bot,input={},now=()=>Date.now(),executionOwner=null}={}){
 const limits=collectionLimits(),failures=[];
 const issue=(code,field,received,allowed,message)=>{const error={code,field,received:received??null,allowed,message};failures.push(error);return error;};
 const target=point(input?.target??input?.position),position=point(bot?.entity?.position),dimension=name(bot?.game?.dimension??bot?.dimension)||null;
 const report={ok:false,status:'not_ready',observedAt:now(),target,position,dimension,limits,operation:input?.operation??'collect',block:null,distance:null,visibility:null,staticDrops:[],tools:[],selectedTool:null,selectionRequired:true,totalTools:0,nextToolOffset:null,failures};
 const finish=()=>({inspection:{...report,ok:failures.length===0,status:failures.length?'not_ready':report.selectionRequired?'queried':'ready',...(failures.length?{error:failures[0]}:{})},block:null,toolItem:null});
 if(!object(input)){issue('INVALID_INPUT','input',null,'object','Expected a collection query object.');return finish();}
 if(!target||!Object.values(target).every(Number.isSafeInteger)){issue('INVALID_TARGET','target',point(input.target??input.position),'integer x/y/z','Choose an explicit block coordinate; coordinates are not rounded.');return finish();}
 if(!['collect','dig'].includes(report.operation))issue('INVALID_OPERATION','operation',report.operation,['collect','dig'],'Choose the operation to inspect.');
 for(const field of ['count','amount'])if(own(input,field)&&input[field]!==1)issue('INVALID_COUNT',field,input[field],1,'One specified block per action; no target search or batch.');
 if(input.stateId!==undefined&&(!Number.isSafeInteger(input.stateId)||input.stateId<0))issue('INVALID_STATE_ID','stateId',input.stateId,'non-negative integer','Invalid expected block state.');
 if(!position)issue('POSITION_UNKNOWN','position',null,'observed player position','Player position is unknown.');
 if(!dimension)issue('DIMENSION_UNKNOWN','dimension',null,'observed dimension','World dimension is unknown.');
 if(input.dimension!==undefined&&name(input.dimension)!==dimension)issue('DIMENSION_MISMATCH','dimension',dimension,input.dimension,'Observed dimension differs.');
 report.window=bot.currentWindow?{type:bot.currentWindow.type??null}:null;
 if(bot.currentWindow)issue('WINDOW_BUSY','currentWindow',report.window,'closed window','Another window is open; it was not closed automatically.');
 if(bot.inventory?.selectedItem)issue('CURSOR_BUSY','inventory.selectedItem',null,'empty cursor','An inventory cursor stack is present; no automatic rearrangement.');
 const active=bodyActionsFor(bot).filter(value=>value!==executionOwner);report.execution={busy:active.length>0,actions:active.map(value=>({actionId:value.actionId,capability:value.capability}))};
 if(active.length)issue('BODY_ACTION_IN_PROGRESS','execution',null,'idle body','Another body action is running or draining.');
 if(typeof bot?.blockAt!=='function'){issue('BLOCK_QUERY_UNAVAILABLE','blockAt',null,'world block reader','Block facts are unavailable.');return finish();}
 const block=bot.blockAt(new Vec3(target.x,target.y,target.z));report.block=fact(block);
 if(!block){issue('TARGET_UNLOADED','target',target,'loaded block','Target block is unknown; it is not assumed air.');return finish();}
 const expected=name(input.block??input.blockType??input.expectedBlock);
 if(expected&&block.name!==expected)issue('TARGET_CHANGED','block',block.name,expected,'Observed block differs from the selected type.');
 if(input.stateId!==undefined&&block.stateId!==input.stateId)issue('TARGET_CHANGED','stateId',block.stateId,input.stateId,'Observed block state changed.');
 if(AIR.has(block.name))issue('NO_BLOCK','target',target,'non-air block','No block remains at this target.');
 if(block.diggable!==true)issue(block.diggable===false?'BLOCK_NOT_DIGGABLE':'DIGGABILITY_UNKNOWN','block.diggable',block.diggable,true,'Diggability is not established.');
 const eyeHeight=Number.isFinite(bot.entity?.eyeHeight)?bot.entity.eyeHeight:1.62;report.eyeHeight={value:eyeHeight,source:Number.isFinite(bot.entity?.eyeHeight)?'observed':'nominal_player_default'};
 if(position){report.distance=Math.hypot(target.x+.5-position.x,target.y+.5-position.y-eyeHeight,target.z+.5-position.z);if(report.distance>limits.maxReach)issue('OUT_OF_REACH','target',report.distance,{maxReach:limits.maxReach},'Target is outside the configured reach; no movement was started.');}
 if(typeof bot.canSeeBlock==='function'){try{const seen=bot.canSeeBlock(block);if(typeof seen==='boolean')report.visibility=seen;}catch{}}
 if(report.visibility!==true)issue(report.visibility===false?'BLOCK_OBSTRUCTED':'VISIBILITY_UNKNOWN','visibility',report.visibility,true,'Visibility is not established; query or change position yourself.');
 report.staticDrops=Array.isArray(block.drops)?block.drops.slice(0,32).map(value=>typeof value==='number'?{itemId:value,item:bot.registry?.items?.[value]?.name??null}:value):[];
 const inventory=typeof bot.inventory?.items==='function'?bot.inventory.items():null;
 const hotbarStart=Number.isSafeInteger(bot.inventory?.hotbarStart)?bot.inventory.hotbarStart:36;
 const slots=bot.inventory?.slots;report.emptyHandSlots=Array.isArray(slots)&&slots.length>=hotbarStart+9?Array.from({length:9},(_,index)=>index).filter(index=>slots[hotbarStart+index]===null):null;
 const options=[{item:null,slot:null,value:toolFact(bot,block,null,null)},...(Array.isArray(inventory)?inventory.filter(Boolean).map(item=>({item,slot:item.slot,value:toolFact(bot,block,item,item.slot)})):[])];
 report.inventoryKnown=Array.isArray(inventory);report.totalTools=options.length;
 const offset=input.toolOffset??0,maxTools=input.maxTools??limits.maxTools;
 if(!Number.isSafeInteger(offset)||offset<0||offset>=options.length||!Number.isSafeInteger(maxTools)||maxTools<1||maxTools>limits.maxTools)issue('INVALID_TOOL_PAGE','toolOffset/maxTools',{offset,maxTools},{minimumOffset:0,maximumOffset:options.length-1,maxTools:limits.maxTools},'Choose explicit tool page bounds.');
 else {report.tools=options.slice(offset,offset+maxTools).map(value=>value.value);report.nextToolOffset=offset+maxTools<options.length?offset+maxTools:null;}
 report.heldItemKnown='heldItem' in bot && (bot.heldItem===null || object(bot.heldItem));
 let selected=null;
 if(input.toolSlot!==undefined){if(!Number.isSafeInteger(input.toolSlot)||input.toolSlot<0)issue('INVALID_TOOL_SLOT','toolSlot',input.toolSlot,'observed inventory slot','Invalid tool slot.');else selected=options.find(value=>value.item&&value.slot===input.toolSlot)??null;if(!selected)issue('TOOL_UNAVAILABLE','toolSlot',input.toolSlot,'current inventory slot','Selected tool is no longer present.');if(selected&&input.tool!==undefined&&name(input.tool)!==selected.value.tool)issue('TOOL_MISMATCH','tool',input.tool,selected.value.tool,'Tool name and slot disagree.');}
 else if(input.tool==='hand')selected=options[0];
 else if(input.tool==='held')selected={item:bot.heldItem??null,slot:bot.heldItem?.slot??null,value:toolFact(bot,block,bot.heldItem??null,bot.heldItem?.slot)};
 else if(input.tool!==undefined){const matches=options.filter(value=>value.item&&value.value.tool===name(input.tool));if(matches.length===1)selected=matches[0];else issue(matches.length?'TOOL_AMBIGUOUS':'TOOL_UNAVAILABLE','tool',input.tool,{toolSlots:matches.map(value=>value.slot)},'Select an observed exact tool slot; no better tool was chosen.');}
 if(selected){report.selectionRequired=false;report.selectedTool=selected.value;
  if(!report.heldItemKnown)issue('HELD_ITEM_UNKNOWN','heldItem',null,'observed held item or explicit empty hand','Current hand state is unknown.');
  if(!selected.value.fingerprint)issue('TOOL_IDENTITY_UNKNOWN','tool',null,'known tool identity','Tool identity is unknown.');
  if(selected.value.digTimeStatus!=='estimated')issue(selected.value.digTimeStatus==='infinite'?'INFINITE_DIG_TIME':'DIG_TIME_UNKNOWN','digTime',selected.value.digTimeStatus,'finite SDK estimate','Dig time cannot be established.');
  else if(selected.value.digTimeMs>limits.maxDigTimeMs)issue('DIG_TIME_LIMIT','digTimeMs',selected.value.digTimeMs,{maxDigTimeMs:limits.maxDigTimeMs},'Selected tool exceeds the per-action dig budget.');
  if(report.operation==='collect'&&selected.value.canHarvest!==true)issue(selected.value.canHarvest===false?'TOOL_CANNOT_HARVEST':'HARVEST_UNKNOWN','tool.canHarvest',selected.value.canHarvest,true,'Selected tool does not establish harvest capability.');
  if(input.tool==='hand'&&bot.heldItem){if(report.emptyHandSlots===null)issue('HAND_SLOT_UNKNOWN','handSlot',null,'observed empty hotbar slot','Empty hotbar state is unknown; no automatic unequip.');else if(!report.emptyHandSlots.length)issue('HAND_UNEQUIP_NO_SPACE','handSlot',null,{emptyHandSlots:[]},'No observed empty hotbar slot; no tool was tossed or inventory rearranged.');else if(!Number.isSafeInteger(input.handSlot)||!report.emptyHandSlots.includes(input.handSlot))issue('HAND_SLOT_REQUIRED','handSlot',input.handSlot,{emptyHandSlots:report.emptyHandSlots},'Choose an observed empty hotbar index 0..8 for bare-hand mining.');}
 }
 const result=finish();return {...result,block,toolItem:selected?.item??null};
}
export function inspectCollection(options){return resolveCollectionRequest(options).inspection;}
