import {lstat,realpath} from 'node:fs/promises';
import {isAbsolute,resolve} from 'node:path';
import {native,parseMounts,localMounts,sourceMountAllowed} from './mounts.mjs';
import {placementPlan} from './placement.mjs';
const safe=n=>typeof n==='bigint'&&n>=0n&&n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(n):null;
const same=(a,b)=>['dev','ino','size','blocks','nlink','mtimeNs','ctimeNs'].every(k=>a[k]===b[k]);
export async function sourceFilePlan({file,reserveBytes=0}, {stat=lstat,canonical=realpath,run=native,inventory=localMounts,activity=async()=>null}={}){
 if(typeof file!=='string'||!isAbsolute(file)||resolve(file)!==file||!Number.isSafeInteger(reserveBytes)||reserveBytes<0)throw Error('Invalid source file request');
 const base={effect:'preview-only',scope:'single-file-metadata',sourceActivity:'unverified',transferAuthorized:false,applySupported:false,actualReclaimedBytes:0};
 const unavailable=reason=>({...base,state:'unread',reason,source:null,placement:null});
 try{
   if(await canonical(file)!==file)return unavailable('alias-or-symlink');
   const before=await stat(file,{bigint:true});
   if(!before.isFile()||before.isSymbolicLink())return unavailable('not-regular-file');
   const logicalBytes=safe(before.size),allocatedBytes=safe(before.blocks*512n),linkCount=safe(before.nlink);
   if(logicalBytes===null||allocatedBytes===null||linkCount===null||linkCount<1)return unavailable('invalid-size-evidence');
   const [specific,all,evidence]=await Promise.all([run(['df','-kP',file]),inventory(),activity(file)]);
   const after=await stat(file,{bigint:true});
   if(!same(before,after)||await canonical(file)!==file)return unavailable('source-changed');
   const rows=parseMounts(specific).mounts;
   const row=rows.length===1?rows[0]:null;
   const matches=row&&all?.mounts?.filter(m=>m.path===row.path&&m.source===row.source);
   if(!matches||matches.length!==1||matches[0].kind!=='filesystem'||all.skipped>0)return unavailable('source-mount-unverified');
   if(!sourceMountAllowed(matches[0],file))return unavailable('protected-source');
   const source={path:file,mount:row.path,logicalBytes,allocatedBytes,linkCount,modifiedAt:new Date(Number(before.mtimeMs)).toISOString(),observedAt:new Date().toISOString(),usage:'unknown',exclusiveReclaimableBytes:null,hardlinkWarning:linkCount>1};
   const sizeBytes=Math.max(logicalBytes,allocatedBytes);
   const sourceActivity=evidence?.state??'unverified';
   return {...base,state:'metadata-observed',sourceActivity,activityEvidence:evidence,source,placement:sizeBytes===0?null:{...placementPlan({mounts:all,sourceMount:row.path,sizeBytes,reserveBytes}),sourceActivity}};
 }catch{return unavailable('metadata-or-mount-unavailable');}
}
