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
  const jobs=[],seen=new Set();
  function walk(x){
    if(!x||typeof x!=='object')return;
    if(Array.isArray(x)){x.forEach(walk);return;}
    if(typeof x.id==='string'&&typeof x.source==='string'&&/backup|restic/i.test([x.name,x.intent,x.command].filter(v=>typeof v==='string').join(' '))&&!seen.has(x.id)){
      seen.add(x.id);
      jobs.push({id:x.id,name:x.name??null,source:x.source,schedule:x.schedule??null,
        enabled:x.enabled??null,state:x.state??'unknown',lastRun:x.last_run?{at:x.last_run.at??null,state:x.last_run.state??'unknown',exitCode:x.last_run.exit_code??null}:null,
        restoreVerified:false});
    }
    Object.values(x).forEach(walk);
  }
  walk(data);
  return {coverage:'local-automation-metadata-only',observedAt:new Date().toISOString(),sourceComplete:data.complete===true,jobs};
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
