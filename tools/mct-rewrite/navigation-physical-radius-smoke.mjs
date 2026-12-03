import assert from 'node:assert/strict';
import pathfinderModule from 'mineflayer-pathfinder';
import { createPhysicalNearGoal } from '../../src/mct/adapters/minecraft/navigation-goal.js';
import { previewMineflayerPath } from '../../src/mct/adapters/minecraft/path-preview.js';
const checks=[];
const test=async(name,fn)=>{await fn();checks.push({name,ok:true});};
const GoalNear=pathfinderModule.goals.GoalNear;
await test('fractional target does not accept a floored cell outside physical radius',()=>{
    const target={x:73.5,y:160,z:65.5};
    assert.equal(new GoalNear(target.x,target.y,target.z,1).isEnd({x:72,y:160,z:65}),true);
    const goal=createPhysicalNearGoal(GoalNear,target,1);
    assert.equal(goal.isEnd({x:72,y:160,z:65}),false);
    assert.equal(goal.isEnd({x:73,y:160,z:65}),true);
    assert.equal(goal.isEnd({x:73,y:161,z:65}),false);
    assert.equal(goal.heuristic({x:73,y:160,z:65}),0);
});
await test('integer target is interpreted as exact coordinates rather than rounded target block',()=>{
    const goal=createPhysicalNearGoal(GoalNear,{x:5,y:64,z:5},1);
    assert.equal(goal.isEnd({x:4,y:64,z:4}),true);
    assert.equal(goal.isEnd({x:3,y:64,z:4}),false);
});
await test('invalid or zero arrival radius never silently becomes one',()=>{
    for(const radius of [0,-1,NaN,Infinity])assert.throws(()=>createPhysicalNearGoal(GoalNear,{x:0,y:64,z:0},radius),{code:'INVALID_TARGET'});
});
await test('preview uses exact same node goal and reports physical endpoint without radius widening',async()=>{
    let captured;
    const bot={entity:{position:{x:63.5,y:160,z:65.5}},mctGoalNear:GoalNear,pathfinder:{movements:{},*getPathFromTo(movements,start,goal){captured=goal;yield{result:{status:'success',path:[{x:72.4,y:160,z:65.5}]}};}}};
    const result=await previewMineflayerPath({bot,target:{x:73.5,y:160,z:65.5},range:1});
    assert.equal(captured.isEnd({x:72,y:160,z:65}),false);
    assert.equal(result.status,'blocked');assert.equal(result.reason,'pathfinder_endpoint_not_reached');
    assert.ok(result.endpointDistance>1);
});
await test('preview accepts genuine exact physical arrival and preserves path',async()=>{
    const bot={entity:{position:{x:63.5,y:160,z:65.5}},mctGoalNear:GoalNear,pathfinder:{movements:{},*getPathFromTo(){yield{result:{status:'success',path:[{x:73.5,y:160,z:65.5}]}};}}};
    const result=await previewMineflayerPath({bot,target:{x:73.5,y:160,z:65.5},range:1});
    assert.equal(result.status,'reachable');assert.equal(result.endpointDistance,0);assert.deepEqual(result.path,[{x:73.5,y:160,z:65.5}]);
});
console.log(JSON.stringify({ok:true,offline:true,realMinecraft:false,realLlmInvoked:false,checks:checks.length,results:checks}));
