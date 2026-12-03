// Independent ray facts for a caller-selected block; never a visibility permit.
import Vec3 from 'vec3';
const point=value=>value&&typeof value==='object'&&!Array.isArray(value)&&['x','y','z'].every(key=>typeof value[key]==='number'&&Number.isFinite(value[key]))?{x:value.x,y:value.y,z:value.z}:null;
export function inspectBlockSight({bot,target,maxDistance=4.5,signal=null}={}){
    const selected=point(target);
    const report={ok:false,status:'unknown',source:'world.raycast:observed_eye_to_target_center',origin:null,target:selected,point:null,
        range:null,maxDistance,reach:{withinRange:null,maximum:maxDistance},raycastPerformed:false,firstHit:null,targetHit:null,
        semantics:'Independent first ray hit only. Does not replace canSeeBlock or any execution gate. No hit is not proof of clear sight or loaded coverage. No obstacle or substitute target is selected.'};
    const fail=(code,field,message,status='unknown')=>({...report,status,error:{code,field,message}});
    if(signal?.aborted)return fail('CANCELLED','signal','Sight observation cancelled.','cancelled');
    if(typeof maxDistance!=='number'||!Number.isFinite(maxDistance)||maxDistance<=0||maxDistance>8)return fail('INVALID_SIGHT_RANGE','maxDistance','Choose a finite maxDistance in (0,8]; values are not clamped.','invalid_input');
    if(!selected||!Object.values(selected).every(Number.isSafeInteger))return fail('INVALID_SIGHT_TARGET','target','Choose explicit integer x/y/z for a block; no coordinate is rounded.','invalid_input');
    report.point={x:selected.x+.5,y:selected.y+.5,z:selected.z+.5};
    const position=point(bot?.entity?.position),eyeHeight=bot?.entity?.eyeHeight;
    if(!position)return fail('POSITION_UNKNOWN','bot.entity.position','Observed player position is required.');
    if(typeof eyeHeight!=='number'||!Number.isFinite(eyeHeight)||eyeHeight<0)return fail('EYE_HEIGHT_UNKNOWN','bot.entity.eyeHeight','Observed eye height is required; no nominal eye is substituted.');
    report.origin={x:position.x,y:position.y+eyeHeight,z:position.z};
    if(!point(report.origin))return fail('EYE_POSITION_UNKNOWN','origin','Observed eye position exceeds finite coordinates.');
    const range=Math.hypot(report.point.x-report.origin.x,report.point.y-report.origin.y,report.point.z-report.origin.z);
    if(!Number.isFinite(range))return fail('SIGHT_RANGE_UNKNOWN','range','Eye-to-target distance is not finite.');
    report.range=range;report.reach.withinRange=range<=maxDistance;
    if(range>maxDistance)return {...report,ok:true,status:'out_of_range'};
    if(range===0)return fail('DEGENERATE_SIGHT_RAY','point','Eye coincides with the target center; no direction is established.');
    if(typeof bot?.world?.raycast!=='function')return fail('RAYCAST_UNAVAILABLE','world.raycast','World raycast is unavailable.');
    const origin=new Vec3(report.origin.x,report.origin.y,report.origin.z);
    const direction=new Vec3(report.point.x-report.origin.x,report.point.y-report.origin.y,report.point.z-report.origin.z).scaled(1/range);
    let hit;
    try{report.raycastPerformed=true;hit=bot.world.raycast(origin,direction,range);}
    catch(error){if(signal?.aborted)return fail('CANCELLED','signal','Sight observation cancelled.','cancelled');return fail('RAYCAST_FAILED','world.raycast',String(error?.message??error).slice(0,512));}
    if(signal?.aborted)return fail('CANCELLED','signal','Sight observation cancelled.','cancelled');
    if(hit==null)return {...report,ok:true,status:'no_hit'};
    if(typeof hit!=='object'||typeof hit.then==='function')return fail('INVALID_RAYCAST_RESULT','firstHit','World raycast did not return a synchronous block hit or null.');
    const hitPosition=point(hit.position),intersection=point(hit.intersect);
    report.firstHit={position:hitPosition,name:typeof hit.name==='string'?hit.name:null,type:Number.isSafeInteger(hit.type)?hit.type:null,
        point:intersection,distance:intersection?Math.hypot(intersection.x-report.origin.x,intersection.y-report.origin.y,intersection.z-report.origin.z):null,
        distanceSource:intersection?'ray_intersection':'unknown',face:Number.isSafeInteger(hit.face)?hit.face:null};
    report.targetHit=hitPosition?['x','y','z'].every(key=>hitPosition[key]===selected[key]):null;
    if(!hitPosition)return fail('HIT_POSITION_UNKNOWN','firstHit.position','Raycast returned a hit with unknown block position.');
    return {...report,ok:true,status:'hit'};
}
export default inspectBlockSight;
