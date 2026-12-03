// Bounded world facts only. The caller/LLM selects bounds, filters and the next action.
import Vec3 from 'vec3';
const AIR = new Set(['air', 'cave_air', 'void_air']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const point = value => record(value) && ['x','y','z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key])) ? {x:value.x,y:value.y,z:value.z} : null;
const name = value => typeof value === 'string' ? value.trim().replace(/^minecraft:/, '') : '';
export function resourceLimits() {
    return {maxBlockReads:8192,maxResults:64,maxDropEntities:64,
        defaults:{radius:6,minDy:-3,maxDy:4,maxResults:32,offset:0,visibleOnly:false,includeDrops:true},
        geometry:'Block-grid center=floor(center). Inclusive horizontal square (Chebyshev radius), vertical minDy..maxDy. No bounds are silently clamped.',
        ordering:'Blocks: ascending x, then y, then z. Drops: numeric entity ID. No ranking by usefulness or distance.',
        unknown:'Unloaded/read-failed/unnamed blocks are unknown, not air. Visibility unknown is not false. Matches are loaded named non-air blocks.',
        effects:'Only blockAt/canSeeBlock/getDroppedItem reads; no target choice, search, chunk loading, equipment, digging, placement or pursuit.'};
}
export function inspectResources({bot,input={},now=()=>Date.now(),signal=input?.signal}={}) {
    const limits=resourceLimits(),origin=point(bot?.entity?.position??bot?.position);
    const coverage={plannedReads:0,readCount:0,loadedCount:0,unloadedCount:0,readErrorCount:0,airCount:0,unnamedCount:0,
        visibleCount:0,notVisibleCount:0,visibilityUnknownCount:0,visitedAllCoordinates:false,scanComplete:false,visibilityComplete:false,matchesComplete:false,
        bounds:null,order:'x,y,z ascending',unknownSamples:[],unknownSamplesTruncated:false};
    const output={ok:false,status:'invalid_input',observedAt:now(),dimension:name(bot?.game?.dimension??bot?.dimension)||null,
        origin,center:null,gridCenter:null,filters:null,limits,blocks:[],totalMatches:0,offset:0,nextOffset:null,truncated:false,coverage,
        dropEntities:[],dropEntitiesTotal:0,dropEntitiesTruncated:false,dropCoverage:{source:'loaded_entity',scope:'all currently loaded entities; independent of block scan bounds and name filters',included:false,readCount:0,unknownCount:0,complete:false}};
    const fail=(code,field,received,allowed,message,status='invalid_input')=>({...output,status,error:{code,field,received:received??null,allowed,message}});
    if(!record(input))return fail('INVALID_INPUT','input',null,'object','Resource query requires an object.');
    if(signal?.aborted)return fail('CANCELLED','signal',null,'active request','Resource query cancelled.','cancelled');
    const center=input.center===undefined?origin:point(input.center);
    if(!center)return fail('CENTER_UNKNOWN','center',input.center,'finite x/y/z or observed bot position','Choose a center when player position is unknown.');
    output.center=center;
    const anchor=Object.fromEntries(Object.entries(center).map(([key,value])=>[key,Math.floor(value)]));
    if(!Object.values(anchor).every(Number.isSafeInteger))return fail('INVALID_CENTER','center',center,'safe block-grid coordinates','Center exceeds exact block-grid coordinates.');
    output.gridCenter=anchor;
    const radius=input.radius===undefined?6:input.radius,minDy=input.minDy===undefined?-3:input.minDy,maxDy=input.maxDy===undefined?4:input.maxDy;
    const maxResults=input.maxResults===undefined?32:input.maxResults,offset=input.offset===undefined?0:input.offset;
    const visibleOnly=input.visibleOnly===undefined?false:input.visibleOnly,includeDrops=input.includeDrops===undefined?true:input.includeDrops;
    if(!Number.isSafeInteger(radius)||radius<0)return fail('INVALID_RADIUS','radius',radius,'non-negative safe integer','Choose a whole horizontal block radius.');
    if(!Number.isSafeInteger(minDy)||!Number.isSafeInteger(maxDy)||minDy>maxDy)return fail('INVALID_VERTICAL_BOUNDS','minDy/maxDy',{minDy,maxDy},'ordered safe integers','Choose inclusive vertical offsets.');
    if(!Number.isSafeInteger(maxResults)||maxResults<1||maxResults>64)return fail('INVALID_RESULT_LIMIT','maxResults',maxResults,{minimum:1,maximum:64},'Result limit is not clamped.');
    if(!Number.isSafeInteger(offset)||offset<0)return fail('INVALID_OFFSET','offset',offset,'non-negative safe integer','Choose an explicit page offset.');
    if(typeof visibleOnly!=='boolean')return fail('INVALID_VISIBILITY_FILTER','visibleOnly',visibleOnly,'boolean','Visibility filter must be explicit.');
    if(typeof includeDrops!=='boolean')return fail('INVALID_DROP_FILTER','includeDrops',includeDrops,'boolean','Drop inclusion must be explicit.');
    if(input.blockNames!==undefined&&input.nameIncludes!==undefined)return fail('FILTER_CONFLICT','blockNames/nameIncludes',null,'one filter or neither','Choose exact names or a literal substring, not both.');
    let names=null,includes=null;
    if(input.blockNames!==undefined){
        if(!Array.isArray(input.blockNames)||!input.blockNames.length||input.blockNames.length>64||!input.blockNames.every(value=>name(value)))return fail('INVALID_BLOCK_NAMES','blockNames',input.blockNames,'1..64 nonempty name strings','Choose exact block names.');
        names=new Set(input.blockNames.map(name));
    }
    if(input.nameIncludes!==undefined){
        if(typeof input.nameIncludes!=='string'||!input.nameIncludes.length||input.nameIncludes.length>128)return fail('INVALID_NAME_SUBSTRING','nameIncludes',input.nameIncludes,'literal nonempty string up to 128 characters','Substring matching is literal and case-sensitive, not regex.');
        includes=input.nameIncludes;
    }
    output.offset=offset;output.filters={blockNames:names?[...names]:null,nameIncludes:includes,visibleOnly};
    const bounds={minX:anchor.x-radius,maxX:anchor.x+radius,minY:anchor.y+minDy,maxY:anchor.y+maxDy,minZ:anchor.z-radius,maxZ:anchor.z+radius};
    if(!Object.values(bounds).every(Number.isSafeInteger))return fail('INVALID_SCAN_BOUNDS','center/radius/minDy/maxDy',bounds,'safe block coordinates','Computed bounds exceed exact coordinates.');
    coverage.bounds=bounds;
    const reads=(2*radius+1)**2*(maxDy-minDy+1);coverage.plannedReads=Number.isSafeInteger(reads)?reads:null;
    if(!Number.isSafeInteger(reads)||reads>8192)return fail('RESOURCE_SCAN_BUDGET_EXCEEDED','radius/minDy/maxDy',{radius,minDy,maxDy},{maxBlockReads:8192,estimatedReads:coverage.plannedReads},'Choose smaller bounds; no block read was attempted.');
    if(typeof bot?.blockAt!=='function')return fail('BLOCK_QUERY_UNAVAILABLE','blockAt',null,'world block reader','Block facts are unavailable.','unavailable');
    const unknown=(position,reason)=>{if(coverage.unknownSamples.length<64)coverage.unknownSamples.push({position,reason});else coverage.unknownSamplesTruncated=true;};
    let matches=0;
    for(let x=bounds.minX;x<=bounds.maxX;x++)for(let y=bounds.minY;y<=bounds.maxY;y++)for(let z=bounds.minZ;z<=bounds.maxZ;z++){
        if(signal?.aborted){output.totalMatches=matches;output.truncated=matches>offset+output.blocks.length;return fail('CANCELLED','signal',null,'active request','Scan cancelled; coverage and matches are partial.','cancelled');}
        const position={x,y,z};coverage.readCount++;
        let block;try{block=bot.blockAt(new Vec3(x,y,z));}catch{coverage.readErrorCount++;unknown(position,'read_failed');continue;}
        if(!block){coverage.unloadedCount++;unknown(position,'unloaded');continue;}
        coverage.loadedCount++;
        let visible=null;
        if(typeof bot.canSeeBlock==='function'){try{const value=bot.canSeeBlock(block);if(typeof value==='boolean')visible=value;}catch{}}
        if(visible===true)coverage.visibleCount++;else if(visible===false)coverage.notVisibleCount++;else coverage.visibilityUnknownCount++;
        const blockName=name(block.name);
        if(!blockName){coverage.unnamedCount++;unknown(position,'unnamed_block');continue;}
        if(AIR.has(blockName)){coverage.airCount++;continue;}
        if(names&&!names.has(blockName))continue;
        if(includes!==null&&!blockName.includes(includes))continue;
        if(visibleOnly&&visible!==true)continue;
        if(matches>=offset&&output.blocks.length<maxResults)output.blocks.push({position,
            distance:origin?Math.hypot(x+.5-origin.x,y+.5-origin.y,z+.5-origin.z):null,
            distanceFromCenter:Math.hypot(x+.5-center.x,y+.5-center.y,z+.5-center.z),
            name:blockName,type:Number.isSafeInteger(block.type)?block.type:null,stateId:Number.isSafeInteger(block.stateId)?block.stateId:null,
            diggable:typeof block.diggable==='boolean'?block.diggable:null,loaded:true,visible});
        matches++;
    }
    output.totalMatches=matches;coverage.visitedAllCoordinates=true;
    coverage.scanComplete=coverage.readErrorCount===0&&coverage.unloadedCount===0&&coverage.unnamedCount===0;
    coverage.visibilityComplete=coverage.visibilityUnknownCount===0;
    coverage.matchesComplete=coverage.scanComplete&&(!visibleOnly||coverage.visibilityComplete);
    output.nextOffset=offset+output.blocks.length<matches?offset+output.blocks.length:null;output.truncated=output.nextOffset!==null;
    if(includeDrops){
        output.dropCoverage.included=true;
        if(record(bot.entities)){
            const entities=Object.values(bot.entities).filter(Boolean).sort((a,b)=>(a.id??Infinity)-(b.id??Infinity));
            for(const entity of entities){
                if(signal?.aborted)return fail('CANCELLED','signal',null,'active request','Drop observation cancelled; coverage is partial.','cancelled');
                if(entity.isValid===false||typeof entity.getDroppedItem!=='function')continue;
                output.dropCoverage.readCount++;
                let item;try{item=entity.getDroppedItem();}catch{output.dropCoverage.unknownCount++;continue;}
                if(!item)continue;
                const position=point(entity.position),itemName=name(item.name??bot.registry?.items?.[item.type]?.name);
                if(!position||!Number.isSafeInteger(entity.id)||!itemName||!Number.isSafeInteger(item.count)||item.count<1){output.dropCoverage.unknownCount++;continue;}
                output.dropEntitiesTotal++;
                if(output.dropEntities.length<64)output.dropEntities.push({id:entity.id,itemId:Number.isSafeInteger(item.type)?item.type:null,item:itemName,count:item.count,position,
                    distance:origin?Math.hypot(position.x-origin.x,position.y-origin.y,position.z-origin.z):null,source:'loaded_entity'});
            }
            output.dropCoverage.complete=output.dropCoverage.unknownCount===0;
        }
        output.dropEntitiesTruncated=output.dropEntitiesTotal>output.dropEntities.length;
    }
    if(signal?.aborted)return fail('CANCELLED','signal',null,'active request','Resource observation cancelled.','cancelled');
    if(coverage.readErrorCount)return fail('BLOCK_READ_PARTIAL','blockAt',coverage.readErrorCount,'successful block reads','Some block reads failed; matches do not prove absence elsewhere.','partial');
    return {...output,ok:true,status:coverage.matchesComplete?'queried':'partial'};
}
export default inspectResources;
