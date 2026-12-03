// Read-only recipe/material/workstation facts. The caller selects recipeId.
import { createHash } from 'node:crypto';
import Vec3 from 'vec3';
import { craftingSessionFor, craftingBusyError, bodyActionsFor } from './crafting-session.js';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.prototype.hasOwnProperty.call(value ?? {}, key);
const nameOf = value => typeof value === 'string' ? value.trim().replace(/^minecraft:/, '') : '';
const dimensionOf = value => typeof value === 'string' ? value.replace(/^minecraft:/, '') : null;
const pointOf = value => record(value) && ['x','y','z'].every(key => typeof value[key] === 'number' && Number.isFinite(value[key])) ? {x:value.x,y:value.y,z:value.z} : null;
const itemValue = item => item ? { id:item.id,metadata:item.metadata ?? null,count:item.count } : null;
const keyOf = item => `${item.id}:${item.metadata ?? '*'}`;
const itemName = (bot, id) => bot.registry?.items?.[id]?.name ?? Object.keys(bot.registry?.itemsByName ?? {}).find(name => bot.registry.itemsByName[name].id === id) ?? null;

export function craftingLimits({ maxCrafts = 64, maxRecipes = 32, tableReach = 4.5 } = {}) {
    return { maxCrafts, maxRecipes, tableReach,
        quantity:'crafts (count/amount compatibility aliases) is recipe repetitions, NOT output item count; expectedOutput=crafts*outputPerCraft.',
        selection:'Explicit recipeId from the current catalog is required. Recipe IDs describe recipe content, not catalog order.',
        table:'Optional craftingTablePosition is an explicit integer coordinate. Query includes table recipes even when no table is available; no automatic search, movement or placement.',
        execution:'One SDK craft per repetition. Preconditions are checked before each repetition; confirmation does not verify a Task.',
        coverage:'Material counts, workstation and inventory deltas; inventory capacity and custom server recipe rules are not promised.' };
}

export function craftRecipeId(recipe) {
    const shape = rows => Array.isArray(rows) ? rows.map(row => Array.isArray(row) ? row.map(itemValue) : null) : null;
    const canonical = {result:itemValue(recipe.result),inShape:shape(recipe.inShape),outShape:shape(recipe.outShape),
        ingredients:Array.isArray(recipe.ingredients)?recipe.ingredients.map(itemValue):null,
        delta:Array.isArray(recipe.delta)?recipe.delta.map(itemValue):null,requiresTable:recipe.requiresTable};
    return 'recipe:' + createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0,24);
}

export function readCraftInventory(bot) {
    const source = typeof bot.getInventory === 'function' ? bot.getInventory() : bot.inventory;
    const items = Array.isArray(source) ? source : typeof source?.items === 'function' ? source.items() : source?.items;
    if (!Array.isArray(items)) return null;
    const result = items.filter(Boolean).map(item => ({id:Number.isSafeInteger(item.type)?item.type:bot.registry?.itemsByName?.[item.name]?.id,
        metadata:item.metadata ?? null,count:item.count,name:item.name ?? null}));
    return result.every(item => Number.isSafeInteger(item.id) && item.id >= 0 && Number.isSafeInteger(item.count) && item.count >= 0) ? result : null;
}

export function craftItemCount(inventory, item) {
    if (!Array.isArray(inventory)) return null;
    const sameType = inventory.filter(value => value.id === item.id);
    if (item.metadata !== null && item.metadata !== undefined && sameType.some(value => value.metadata === null)) return null;
    return sameType.filter(value => item.metadata == null || value.metadata === item.metadata).reduce((sum,value) => sum+value.count,0);
}

// Derive gross consumption and net changes from the slots actually clicked by
// Mineflayer, not recipe.delta: some SDK versions miscompute outShape returns.
function recipeStructure(recipe) {
    const gross=new Map(),net=new Map();
    const valid=item => item && Number.isSafeInteger(item.id) && item.id>=0 && (item.metadata==null || (Number.isSafeInteger(item.metadata)&&item.metadata>=0));
    const add=(map,item,count) => {const value=itemValue(item),key=keyOf(value);if(!map.has(key))map.set(key,{id:value.id,metadata:value.metadata,count:0});map.get(key).count+=count;};
    const shapeInputs=recipe.inShape==null?[]:Array.isArray(recipe.inShape)&&recipe.inShape.every(Array.isArray)?recipe.inShape.flat():null;
    const shapeOutputs=recipe.outShape==null?[]:Array.isArray(recipe.outShape)&&recipe.outShape.every(Array.isArray)?recipe.outShape.flat():null;
    const unordered=recipe.ingredients==null?[]:Array.isArray(recipe.ingredients)?recipe.ingredients:null;
    if(!shapeInputs||!shapeOutputs||!unordered)return null;
    for(const item of [...shapeInputs,...unordered]) {
        if(item?.id===-1)continue;
        if(!valid(item)||Math.abs(item.count)!==1)return null;
        add(gross,item,1);add(net,item,-1);
    }
    for(const item of shapeOutputs){if(item?.id===-1)continue;if(!valid(item)||!Number.isSafeInteger(item.count)||item.count<1)return null;add(net,item,item.count);}
    if(!valid(recipe.result)||!Number.isSafeInteger(recipe.result.count)||recipe.result.count<1||!gross.size)return null;
    add(net,recipe.result,recipe.result.count);
    return {gross:[...gross.values()],net:[...net.values()].filter(item=>item.count!==0)};
}

export function craftDeltaFacts(bot, recipe, before, after, crafts = 1) {
    return (recipeStructure(recipe)?.net ?? []).map(item => {
        const from=craftItemCount(before,item),to=craftItemCount(after,item);
        return {itemId:item.id,item:itemName(bot,item.id),metadata:item.metadata??null,expected:item.count*crafts,
            before:from,after:to,actual:from===null||to===null?null:to-from};
    });
}

export function resolveCraftingRequest({ bot, input = {}, now = () => Date.now(), maxCrafts = 64, maxRecipes = 32, tableReach = 4.5, executionOwner = null } = {}) {
    if (!Number.isSafeInteger(maxCrafts) || maxCrafts<1 || !Number.isSafeInteger(maxRecipes) || maxRecipes<1 || !Number.isFinite(tableReach) || tableReach<=0) throw new TypeError('invalid crafting limits');
    const limits=craftingLimits({maxCrafts,maxRecipes,tableReach});
    const errors=[];
    const issue=(code,field,received,allowed,message,details={})=>({code,field,received:received??null,allowed,message,details});
    const item=nameOf(input?.item??input?.itemName??input?.recipe);
    const quantityKeys=['crafts','count','amount'].filter(key=>own(input,key)&&input[key]!==undefined);
    const crafts=quantityKeys.length?input[quantityKeys[0]]:1;
    const offset=own(input,'offset')?input.offset:0,limit=own(input,'maxRecipes')?input.maxRecipes:maxRecipes;
    const position=pointOf(bot?.entity?.position??bot?.position),dimension=dimensionOf(bot?.game?.dimension??bot?.dimension);
    const inventory=bot?readCraftInventory(bot):null;
    const report={ok:false,status:'invalid_input',observedAt:now(),item,crafts,position,dimension,limits,
        inventoryKnown:inventory!==null,workstation:{requested:input?.craftingTablePosition??null,status:'not_requested',block:null,distance:null},
        recipes:[],selectedRecipe:null,selectionRequired:true,totalRecipes:0,offset,nextOffset:null,truncated:false};
    const finish=error=>({inspection:{...report,ok:!error,status:error?'not_ready':'queried',...(error?{error}:{})},recipe:null});
    if (!record(input)) return finish(issue('INVALID_INPUT','input',null,'object','Craft query requires an object.'));
    const definition=bot?.registry?.itemsByName?.[item];
    if (!definition || !Number.isSafeInteger(definition.id)) return finish(issue('UNKNOWN_ITEM','item',item,'registered item name','Requested output item is unknown.'));
    if (!Number.isSafeInteger(crafts)||crafts<1||crafts>maxCrafts) return finish(issue('INVALID_CRAFT_COUNT','crafts',crafts,{minimum:1,maximum:maxCrafts,integer:true},limits.quantity));
    if (quantityKeys.some(key=>input[key]!==crafts)) return finish(issue('QUANTITY_CONFLICT','crafts/count/amount',null,'one consistent repetition count','Quantity aliases disagree.'));
    if (!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>maxRecipes) return finish(issue('INVALID_RECIPE_PAGE','offset/maxRecipes',{offset,maxRecipes:limit},{minimumOffset:0,minimumLimit:1,maximumLimit:maxRecipes},'Choose explicit recipe page bounds.'));
    if (input.metadata!==undefined&&input.metadata!==null&&(!Number.isSafeInteger(input.metadata)||input.metadata<0)) return finish(issue('INVALID_METADATA','metadata',input.metadata,'non-negative integer or null','Invalid output metadata.'));
    if (input.recipeId!==undefined&&(typeof input.recipeId!=='string'||!/^recipe:[0-9a-f]{24}$/.test(input.recipeId))) return finish(issue('INVALID_RECIPE_ID','recipeId',null,'recipeId from the catalog','Provide an exact recipe content ID.'));
    if (typeof bot.recipesAll!=='function') return finish(issue('RECIPE_QUERY_UNAVAILABLE','recipesAll',null,'recipe catalog API','Recipe catalog is unavailable; do not infer no recipe.'));
    const session=craftingSessionFor(bot);
    const activeBodies=bodyActionsFor(bot).filter(value=>value.capability!=='craft');
    report.execution={busy:Boolean(session&&session!==executionOwner)||activeBodies.length>0,actionId:session?.actionId??null,sdkInFlight:session?.sdkInFlight??false,completedCrafts:session?.completedCrafts??0,bodyActions:activeBodies.map(value=>({actionId:value.actionId,capability:value.capability}))};
    if (session&&session!==executionOwner) errors.push(craftingBusyError(bot));
    if (activeBodies.length) errors.push(issue('BODY_ACTION_IN_PROGRESS','execution',null,'idle body','Another body action is running or draining.',{actions:report.execution.bodyActions}));
    if (!dimension) errors.push(issue('DIMENSION_UNKNOWN','dimension',null,'observed dimension','Craft dimension is unknown.'));
    if (input.dimension!==undefined&&dimensionOf(input.dimension)!==dimension) errors.push(issue('DIMENSION_MISMATCH','dimension',dimension,input.dimension,'Observed dimension differs from request.'));
    if (!inventory) errors.push(issue('INVENTORY_UNKNOWN','inventory',null,'current item counts','Inventory facts are unavailable.'));
    let tableBlock=null;
    if (input.craftingTablePosition!==undefined) {
        const point=pointOf(input.craftingTablePosition);
        if (!point||!Object.values(point).every(Number.isSafeInteger)) return finish(issue('INVALID_TABLE_POSITION','craftingTablePosition',null,'integer x/y/z','Workstation coordinates are not rounded or replaced.'));
        report.workstation.requested=point;
        tableBlock=typeof bot.blockAt==='function'?bot.blockAt(new Vec3(point.x,point.y,point.z)):null;
        report.workstation.block=tableBlock?{name:tableBlock.name,position:point,stateId:tableBlock.stateId??null}:null;
        const eyeHeight=Number.isFinite(bot.entity?.eyeHeight)?bot.entity.eyeHeight:1.62;
        report.workstation.eyeHeight={value:eyeHeight,source:Number.isFinite(bot.entity?.eyeHeight)?'observed':'nominal_player_default'};
        report.workstation.distance=position?Math.hypot(point.x+.5-position.x,point.y+.5-position.y-eyeHeight,point.z+.5-position.z):null;
        report.workstation.status=!tableBlock?'unknown':tableBlock.name!=='crafting_table'?'wrong_block':!position?'position_unknown':report.workstation.distance>tableReach?'out_of_reach':'available';
    }
    // In the installed Mineflayer API recipesAll's third argument only toggles
    // inclusion of requiresTable recipes. This explicit catalog marker is never
    // passed to craft() or reported as a real workstation.
    const raw=bot.recipesAll(definition.id,input.metadata??null,{catalogOnly:true});
    if (!Array.isArray(raw)||!raw.every(record)) return finish(issue('INVALID_RECIPE_CATALOG','recipesAll',null,'recipe array','Recipe query returned no usable catalog.'));
    report.totalRecipes=raw.length;
    if (raw.length&&offset>=raw.length) return finish(issue('RECIPE_PAGE_OUT_OF_RANGE','offset',offset,{maximum:raw.length-1},'Recipe page is outside the catalog.'));
    const described=raw.map(recipe=>{
        const fails=[...errors], structure=recipeStructure(recipe), gross=structure?.gross, delta=structure?.net;
        const result=recipe.result;
        const validDelta=Array.isArray(delta)&&delta.length>0&&delta.every(value=>Number.isSafeInteger(value.count*crafts));
        const overlapping=validDelta&&[...delta,...(gross??[])].some(value=>value.metadata==null&&[...delta,...(gross??[])].some(other=>other.id===value.id&&other.metadata!=null));
        if (!gross||!validDelta||overlapping||typeof recipe.requiresTable!=='boolean'||!result||result.id!==definition.id) fails.push(issue('UNSUPPORTED_RECIPE','recipe',null,'known slot ingredients, non-overlapping metadata, matching output','Recipe structure is not supported by this adapter.'));
        if (input.metadata!=null&&result?.metadata!==input.metadata) fails.push(issue('OUTPUT_METADATA_MISMATCH','metadata',result?.metadata??null,input.metadata,'Catalog output metadata does not prove the requested variant; no variant was substituted.'));
        const ingredients=(gross??[]).map(value=>{const available=craftItemCount(inventory,value),required=value.count*crafts;return {itemId:value.id,item:itemName(bot,value.id),metadata:value.metadata,required,available,missing:available===null?null:Math.max(0,required-available)};});
        if (ingredients.some(value=>value.available===null)&&!fails.some(e=>e.code==='INVENTORY_UNKNOWN')) fails.push(issue('INGREDIENT_COUNTS_UNKNOWN','inventory',null,'known ingredient counts','Specific ingredient metadata counts are unknown.'));
        if (ingredients.some(value=>value.missing>0)) fails.push(issue('MISSING_INGREDIENTS','ingredients',null,'enough ingredients for every repetition','Selected recipe lacks materials.',{missing:ingredients.filter(value=>value.missing>0)}));
        if ((recipe.requiresTable||input.craftingTablePosition!==undefined)&&report.workstation.status!=='available') {
            const code={not_requested:'CRAFTING_TABLE_REQUIRED',unknown:'CRAFTING_TABLE_UNKNOWN',wrong_block:'NOT_CRAFTING_TABLE',position_unknown:'POSITION_UNKNOWN',out_of_reach:'CRAFTING_TABLE_OUT_OF_REACH'}[report.workstation.status]??'CRAFTING_TABLE_UNAVAILABLE';
            fails.push(issue(code,'craftingTablePosition',report.workstation.requested,{block:'crafting_table',maxReach:tableReach},'Required workstation is unavailable; query or choose the next action yourself.',{workstation:report.workstation}));
        }
        const value={recipeId:craftRecipeId(recipe),requiresTable:recipe.requiresTable,output:{item,itemId:definition.id,metadata:result?.metadata??null,perCraft:result?.count??null,total:Number.isSafeInteger(result?.count)?result.count*crafts:null},
            ingredients,netSource:'recipe_slots',sdkDeltaConsistent:validDelta&&JSON.stringify([...delta].sort((a,b)=>keyOf(a).localeCompare(keyOf(b))))===JSON.stringify((recipe.delta??[]).filter(value=>value.count!==0).map(itemValue).sort((a,b)=>keyOf(a).localeCompare(keyOf(b)))),
            netChanges:(validDelta?delta:[]).map(value=>({itemId:value.id,item:itemName(bot,value.id),metadata:value.metadata??null,count:value.count*crafts})),ready:fails.length===0,failures:fails.map(({details,...error})=>error)};
        return {recipe,value,error:fails[0]??null};
    });
    report.recipes=described.slice(offset,offset+limit).map(entry=>entry.value);
    report.truncated=offset+limit<described.length; report.nextOffset=report.truncated?offset+limit:null;
    if (input.recipeId===undefined) return finish(null);
    const selected=described.find(entry=>entry.value.recipeId===input.recipeId);
    if (!selected) return finish(issue('RECIPE_NOT_FOUND','recipeId',input.recipeId,'current catalog recipeId','Recipe changed or is absent; re-query instead of selecting a fallback.'));
    report.selectedRecipe=selected.value;report.selectionRequired=false;
    if (!selected.value.ready) return finish(selected.error);
    return {inspection:{...report,ok:true,status:'ready'},recipe:selected.recipe,tableBlock:input.craftingTablePosition!==undefined?tableBlock:null};
}

export function inspectCrafting(options) { return resolveCraftingRequest(options).inspection; }
