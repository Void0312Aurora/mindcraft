import { readFile, writeFile } from 'node:fs/promises';
import { RconClient } from '../mct-mvp/rcon-client.mjs';
const directory='run/evidence/run_stone-set-2026-11-08T15-39-21-991Z';
const properties=await readFile('run/ordinary-survival-1.20.1/server.properties','utf8');
const password=properties.match(/^rcon\.password=(.*)$/m)?.[1]?.trim();if(!password)throw new Error('RCON configuration absent');
const rcon=new RconClient({port:25576,password}),result={at:new Date().toISOString(),source:'post_test_operator_cleanup',actor:'MCT_StoneSet',ownedServerPid:43608,ownedObserverPid:3112,objectives:[],errors:[]};
const command=async value=>{let timer;try{return(await Promise.race([rcon.command(value),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('RCON timeout')),5000);})])).body;}finally{clearTimeout(timer);}};
try{
 await rcon.connect();result.playersBefore=await command('list');result.scoreboardsBefore=await command('scoreboard objectives list');
 // These exact IDs were inspected in the server list and belong to the two
 // interrupted stone-set runs; never remove arbitrary prefix matches.
 for(const prefix of ['mcts974201','mcts364422'])for(let index=0;index<5;index++){
  const objective=prefix+'_'+index;try{result.objectives.push({objective,response:await command('scoreboard objectives remove '+objective)});}catch(error){result.errors.push({operation:'remove_objective',objective,message:error.message});}
 }
 try{result.restoreDifficulty=await command('difficulty normal');result.difficultyAfter=await command('difficulty');}catch(error){result.errors.push({operation:'restore_original_normal_difficulty',message:error.message});}
 result.scoreboardsAfter=await command('scoreboard objectives list');result.playersAfter=await command('list');
 result.ok=result.errors.length===0&&result.objectives.every(value=>value.response.includes('Removed objective'))&&result.scoreboardsAfter.includes('There are no objectives')&&result.difficultyAfter?.includes('Normal');
 result.timeNotRolledBack=true;result.note='White-day setup and actual resource-mining terrain changes are preserved. Actor inventory and its two workstations were cleaned by the verified probe after terminal evidence was captured.';
} catch(error){result.ok=false;result.errors.push({operation:'cleanup',message:error.message});}
finally{rcon.close();await writeFile(directory+'/operator-cleanup.json',JSON.stringify(result,null,2));}
console.log(JSON.stringify(result));if(!result.ok)process.exitCode=1;
