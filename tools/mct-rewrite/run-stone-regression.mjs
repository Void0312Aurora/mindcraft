import { spawnSync } from 'node:child_process';
import { readdirSync, mkdirSync, openSync, closeSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const directory=resolve('run/evidence','stone-set-regression-'+new Date().toISOString().replace(/[:.]/g,'-'));mkdirSync(directory,{recursive:true});
const startedAt=new Date().toISOString(),results=[];
for(const file of readdirSync('tools/mct-rewrite').filter(value=>value.endsWith('-smoke.mjs')).sort()){
 const log=join(directory,file.replace(/\.mjs$/,'.log')),fd=openSync(log,'w');let child;
 try{child=spawnSync(process.execPath,[join('tools/mct-rewrite',file)],{stdio:['ignore',fd,fd],timeout:90000});}finally{closeSync(fd);}
 results.push({file,exitCode:child.status,error:child.error?.message??null,log});
 if(child.status!==0){console.error('FAILED '+file+'\n'+readFileSync(log,'utf8').slice(-6000));break;}
}
const result={ok:results.every(item=>item.exitCode===0),offline:true,realMinecraft:false,realLlmInvoked:false,startedAt,finishedAt:new Date().toISOString(),files:results.length,results};
writeFileSync(join(directory,'regression-summary.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({ok:result.ok,files:result.files,evidence:directory}));if(!result.ok)process.exitCode=1;
