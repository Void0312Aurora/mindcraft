import mineflayer from 'mineflayer';
import { once } from 'node:events';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
import Vec3 from 'vec3';
const properties=await readFile('run/ordinary-survival-1.20.1/server.properties','utf8');const password=properties.match(/^rcon\.password=(.*)$/m)[1].trim();
const rcon=new RconClient({port:25576,password});const bot=mineflayer.createBot({host:'127.0.0.1',port:25587,version:'1.20.1',username:'MCT_Inspect',auth:'offline'});
const summary={readOnlyWorld:true};let timer;
try{await Promise.race([once(bot,'spawn'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('spawn timeout')),30000);})]);clearTimeout(timer);await rcon.connect();summary.poseSetup=(await rcon.command('tp MCT_Inspect -5.5 100 35.5')).body;await bot.waitForTicks(5);
 summary.position=bot.entity.position;summary.eyeHeight=bot.entity.eyeHeight;const eye=bot.entity.position.offset(0,bot.entity.eyeHeight,0);summary.targets=[];
 for(const p of [new Vec3(-5,100,34),new Vec3(-6,102,35)]){const block=bot.blockAt(p),direction=p.offset(.5,.5,.5).minus(eye);const hit=bot.world.raycast(eye,direction.clone().normalize(),direction.norm()+.01);summary.targets.push({target:p,block:block?.name,canSee:bot.canSeeBlock(block),ray:{hit:hit?.name,position:hit?.position,intersect:hit?.intersect}});}
 summary.nearby=[];for(let x=-7;x<=-4;x++)for(let y=99;y<=103;y++)for(let z=33;z<=36;z++){const block=bot.blockAt(new Vec3(x,y,z));if(block&&block.name!=='air')summary.nearby.push({position:block.position,block:block.name,shapes:block.shapes});}
 await mkdir('run/evidence/resource-fixture-inspection-20261108',{recursive:true});await writeFile('run/evidence/resource-fixture-inspection-20261108/summary.json',JSON.stringify(summary,null,2));console.log(JSON.stringify(summary));
}finally{clearTimeout(timer);rcon.close();bot.quit();}
