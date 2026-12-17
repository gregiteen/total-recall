import {lstat,realpath,opendir} from 'node:fs/promises';
import {isAbsolute,resolve,join,sep} from 'node:path';
import {native,parseMounts,localMounts} from './mounts.mjs';
import {placementPlan} from './placement.mjs';
const within=(p,r)=>p===r||p.startsWith(r===sep?r:r+sep);
const same=(a,b)=>['dev','ino','mtimeNs','ctimeNs','size','blocks','nlink'].every(k=>a[k]===b[k]);
const valid=n=>typeof n==='bigint'&&n>=0n;
const safe=n=>n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(n):null;
// Metadata only; an observation over an interval, not an atomic filesystem snapshot.
// Never traverse aliases, nested mounts, different devices or protected mount roots.
export async function directoryPlan({directory,maxEntries=2000,reserveBytes=0},{stat=lstat,canonical=realpath,open=opendir,run=native,inventory=localMounts,clock=Date.now,activity=async()=>null}={}){
 if(typeof directory!=='string'||!isAbsolute(directory)||resolve(directory)!==directory||directory===sep||!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>10000||!Number.isSafeInteger(reserveBytes)||reserveBytes<0)throw Error('Invalid directory request');
 const base={effect:'preview-only',scope:'bounded-directory-metadata',sourceActivity:'unverified',transferAuthorized:false,applySupported:false,actualReclaimedBytes:0,exclusiveReclaimableBytes:null,atomicSnapshot:false};
 const unread=reason=>({...base,state:'unread',reason,source:null,placement:null});
 try{
  if(await canonical(directory)!==directory)return unread('alias-or-symlink');
  const first=await stat(directory,{bigint:true});
  if(!first.isDirectory()||first.isSymbolicLink())return unread('not-directory');
  const [specific,all]=await Promise.all([run(['df','-kP',directory]),inventory()]);
  const rows=parseMounts(specific).mounts,row=rows.length===1?rows[0]:null;
  const matches=row&&all?.mounts?.filter(m=>m.path===row.path&&m.source===row.source);
  if(!matches||matches.length!==1||matches[0].kind!=='filesystem'||all.skipped>0)return unread('source-mount-unverified');
  const sourceMount=matches[0];
  // macOS firmlinks report Data for normal /Users paths; never enter /System itself.
  if(sourceMount.protection!=='unclassified'&&!(sourceMount.path==='/System/Volumes/Data'&&within(directory,'/Users')))return unread('protected-source');
  const nested=new Set(all.mounts.filter(m=>m.path!==row.path&&within(m.path,directory)).map(m=>m.path));
  const started=clock(),reasons=new Set(),seen=new Map(),queue=[{path:directory,before:first}],directories=[],filePaths=[];
  let entries=0,files=0,folders=0,links=0,other=0,logical=0n,allocated=0n,pathLogical=0n,pathAllocated=0n,copyEstimate=0n,shared=0;
  while(queue.length){
   if(entries>=maxEntries||clock()-started>=10000){reasons.add(entries>=maxEntries?'entry-budget':'time-budget');break;}
   const item=queue.pop();let handle;
   try{
    if(await canonical(item.path)!==item.path||!same(item.before,await stat(item.path,{bigint:true}))){reasons.add('source-changed');continue;}
    handle=await open(item.path);directories.push(item);folders++;
    while(true){
     if(entries>=maxEntries||clock()-started>=10000){reasons.add(entries>=maxEntries?'entry-budget':'time-budget');break;}
     const entry=await handle.read();if(!entry)break;
     entries++;
     const p=join(item.path,entry.name);
     if(nested.has(p)){reasons.add('nested-mount');continue;}
     let s;
     try{s=await stat(p,{bigint:true});}catch{reasons.add('metadata-unavailable');continue;}
     if(s.isSymbolicLink()){links++;reasons.add('symlink-not-followed');continue;}
     if(s.dev!==first.dev){reasons.add('different-device');continue;}
     if(await canonical(p).catch(()=>null)!==p){reasons.add('alias-or-changed');continue;}
     if(s.isDirectory()){queue.push({path:p,before:s});continue;}
     if(!s.isFile()){other++;reasons.add('special-file');continue;}
     if(![s.size,s.blocks,s.nlink].every(valid)||s.nlink<1n){reasons.add('invalid-size');continue;}
     files++;pathLogical+=s.size;const diskBytes=s.blocks*512n;pathAllocated+=diskBytes;
     // Sum per-name maxima: aggregate maxima undercount mixed sparse/compressed
     // and allocation-heavy files. This excludes metadata/target allocation overhead.
     copyEstimate+=s.size>diskBytes?s.size:diskBytes;
     filePaths.push({path:p,before:s});
     const key=s.dev+':'+s.ino,prior=seen.get(key);
     if(prior){if(!same(prior.before,s))reasons.add('source-changed');prior.count++;continue;}
     seen.set(key,{path:p,before:s,count:1});
     logical+=s.size;allocated+=s.blocks*512n;
     if(s.nlink>1n)shared++;
    }
   }catch{reasons.add('directory-unreadable');}
   finally{if(handle)await handle.close().catch(()=>reasons.add('directory-close-failed'));}
  }
  // Revalidate observed entries, bounded by the same traversal count. A concurrent
  // mutation still cannot be ruled out: this is neither a lease nor a snapshot.
  const evidence=await activity(directory),sourceActivity=evidence?.state??'unverified';
  const verifyStarted=clock();
  for(const item of [...directories,...filePaths]){
   if(clock()-verifyStarted>=5000){reasons.add('revalidation-budget');break;}
   try{if(await canonical(item.path)!==item.path||!same(item.before,await stat(item.path,{bigint:true})))reasons.add('source-changed');}
   catch{reasons.add('source-changed');}
  }
  if(!same(first,await stat(directory,{bigint:true}))||await canonical(directory)!==directory)reasons.add('source-changed');
  const copyBytes=safe(copyEstimate);
  if(copyBytes===null)reasons.add('size-overflow');
  const complete=reasons.size===0;
  const source={path:directory,mount:row.path,protection:sourceMount.protection,observedAt:new Date(clock()).toISOString(),entries,files,folders,symlinks:links,specialFiles:other,uniqueFiles:seen.size,hardlinkedFiles:shared,externalLinkPossible:[...seen.values()].some(x=>BigInt(x.count)<x.before.nlink)?true:complete?false:null,logicalBytes:logical.toString(),allocatedBytes:allocated.toString(),pathLogicalBytes:pathLogical.toString(),pathAllocatedBytes:pathAllocated.toString(),regularFileCopyEstimateBytes:copyEstimate.toString(),copyEstimateScope:'sum-per-path-max-logical-allocated-excludes-overhead',exclusiveReclaimableBytes:null,usage:'unknown'};
  // Partial observations are never used as a full-directory copy-size proposal.
  const placement=complete&&copyBytes>0&&Number.isSafeInteger(copyBytes+reserveBytes)?{...placementPlan({mounts:all,sourceMount:row.path,sizeBytes:copyBytes,reserveBytes}),sourceActivity}:null;
  return {...base,sourceActivity,activityEvidence:evidence,state:complete?'metadata-observed':'partial',coverage:complete?'bounded-traversal-complete':'partial',partialReasons:[...reasons].sort(),source,placement};
 }catch{return unread('metadata-or-mount-unavailable');}
}
