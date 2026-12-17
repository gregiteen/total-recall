import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
const exec=promisify(execFile);
const hash=b=>createHash('sha256').update(b).digest('hex');
export async function backupHealth(owner){
  let data;
  try{data=await owner(['automations','list','--local','--json']);}catch{return {coverage:'unread',jobs:[]};}
  if(data?.schema_version!==1||!Array.isArray(data.nodes)||data.nodes.length!==1)return {coverage:'unread',jobs:[]};
  const node=data.nodes[0];
  if(node?.self!==true||typeof node.node_id!=='string'||!node.node_id||!Array.isArray(node.automations))return {coverage:'unread',jobs:[]};
  const byId=new Map(),conflicts=new Set(),now=Date.now();
  const str=x=>typeof x==='string'?x:null;
  // Do not infer backup integrity from a scheduler success, a loaded job or a duplicate record.
  const outcome=j=>{
    if(!j.lastRun)return 'unobserved';
    if(j.lastRun.exitCode!==null&&j.lastRun.exitCode!==0||j.lastRun.state==='failed')return 'failed';
    if(j.lastRun.state==='success'||j.lastRun.state==='succeeded'||j.lastRun.state==='completed'){
      return j.lastRun.exitCode===0?'reported-success':'unverified-outcome';
    }
    return 'unverified-outcome';
  };
  // Only the owner-defined local automation collection is authoritative. Nested actions and diagnostics are not jobs.
  let incomplete=node.automations.length>20000;
  for(const x of node.automations.slice(0,20000)){
    if(!x||typeof x!=='object'||Array.isArray(x)||x.node_id!==node.node_id||typeof x.id!=='string'||!x.id||typeof x.source!=='string'||!x.source){incomplete=true;continue;}
    if(/backup|restic/i.test([x.name,x.intent,x.command].filter(v=>typeof v==='string').join(' '))){
      const j={id:x.id,name:str(x.name),source:x.source,schedule:str(x.schedule),
        enabled:typeof x.enabled==='boolean'?x.enabled:null,state:str(x.state)??'unknown',
        lastRun:x.last_run&&typeof x.last_run==='object'?{at:str(x.last_run.at),state:str(x.last_run.state)??'unknown',exitCode:Number.isInteger(x.last_run.exit_code)?x.last_run.exit_code:null}:null,
        restoreVerified:false};
      const previous=byId.get(j.id);
      if(previous&&JSON.stringify(previous)!==JSON.stringify(j))conflicts.add(j.id);
      else if(!previous)byId.set(j.id,j);
    }
  }
  const jobs=[...byId.values()].map(j=>{
    if(conflicts.has(j.id))return {...j,name:null,schedule:null,enabled:null,state:'conflicting-evidence',lastRun:null,outcome:'conflicting-evidence',lastRunAgeMs:null};
    const t=Date.parse(j.lastRun?.at);
    const lastRunAgeMs=Number.isFinite(t)&&t<=now?now-t:null;
    const result=outcome(j);
    return {...j,outcome:result==='reported-success'&&lastRunAgeMs===null?'unverified-outcome':result,lastRunAgeMs};
  });
  const summary={failed:jobs.filter(j=>j.outcome==='failed').length,reportedSuccess:jobs.filter(j=>j.outcome==='reported-success').length,unobserved:jobs.filter(j=>j.outcome==='unobserved').length,unverifiedOutcome:jobs.filter(j=>j.outcome==='unverified-outcome').length,conflicting:conflicts.size,restoreVerified:0};
  return {coverage:'local-automation-metadata-only',observedAt:new Date(now).toISOString(),sourceComplete:data.complete===true&&!incomplete&&conflicts.size===0,summary,jobs};
}
export async function restoreDrill(){
  const root=await realpath(await mkdtemp(join(tmpdir(),'storage-drill-')));
  const repo=join(root,'repo'),source=join(root,'source');
  const env={PATH:process.env.PATH,HOME:root,TMPDIR:root,LC_ALL:'C',RESTIC_PASSWORD:randomBytes(32).toString('hex')};
  const run=async(args)=>exec('restic',['--repo',repo,'--no-cache',...args],{cwd:root,env,timeout:60000,maxBuffer:2*1024*1024});
  try{
    await mkdir(source);
    await run(['init']);
    const results=[];
    for(const version of [1,2]){
      const content=Buffer.concat([Buffer.from('Storage test version '+version+'\n'),randomBytes(4096)]);
      await writeFile(join(source,'fixture.bin'),content);
      const backup=await run(['backup','--json',source]);
      const summary=backup.stdout.trim().split('\n').map(s=>JSON.parse(s)).find(x=>x.message_type==='summary');
      if(!/^[a-f0-9]{8,64}$/.test(summary?.snapshot_id??''))throw Error('snapshot missing');
      const target=join(root,'restore-'+version);
      await mkdir(target);
      await run(['restore',summary.snapshot_id,'--target',target,'--verify','--overwrite','never']);
      const restored=await readFile(join(target,source,'fixture.bin'));
      if(hash(restored)!==hash(content))throw Error('restore hash mismatch');
      results.push({version,snapshot:summary.snapshot_id,sha256:hash(restored),bytes:restored.length});
    }
    await run(['check','--read-data']);
    return {ok:true,scope:'isolated-local-fixture',repositoryVerified:true,versions:results,productionRestoreVerified:false};
  }finally{await rm(root,{recursive:true,force:true});}
}
