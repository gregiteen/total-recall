import {localMounts,temporaryMount} from './mounts.mjs';
const bytes=n=>Number.isSafeInteger(n)&&n>=0;
const fresh=(t,now)=>Number.isFinite(Date.parse(t))&&now-Date.parse(t)<=120000&&Date.parse(t)-now<=10000;
const unique=(items,key)=>{const m=new Map();for(const item of items){const k=item?.[key];if(typeof k!=='string'||!k)continue;if(m.has(k))m.set(k,null);else m.set(k,item);}return m;};
// Capacity-only proposals. This function accepts no credentials, performs no writes,
// and never interprets free space or a caller's assertion as authorization.
export function placementPlan({mounts,sourceMount='/',sizeBytes,reserveBytes=0,now=Date.now()}){
 if(!bytes(sizeBytes)||sizeBytes===0||!bytes(reserveBytes)||!Number.isSafeInteger(sizeBytes+reserveBytes)||typeof sourceMount!=='string'||!sourceMount.startsWith('/')||!Number.isFinite(now))throw Error('Invalid placement request');
 const base={effect:'preview-only',scope:'local-mount-capacity',observedAt:new Date(now).toISOString(),sourceMount,sizeBytes,reserveBytes,requiredBytes:sizeBytes+reserveBytes,actualReclaimedBytes:0,applySupported:false,transferAuthorized:false,sourceActivity:'unverified',coverage:'partial'};
 const valid=mounts&&Array.isArray(mounts.mounts)&&Array.isArray(mounts.pools)&&fresh(mounts.observedAt,now);
 if(!valid)return {...base,state:'unread',sourcePoolId:null,candidates:[],excluded:[]};
 const byMount=unique(mounts.mounts,'path'),byPool=unique(mounts.pools,'id');
 const source=byMount.get(sourceMount);
 const poolValid=p=>p&&bytes(p.availableBytes)&&bytes(p.totalBytes)&&p.totalBytes>0&&p.availableBytes<=p.totalBytes;
 const sourcePool=source?.kind==='filesystem'&&poolValid(byPool.get(source.capacityPoolId))?source.capacityPoolId:null;
 const excluded=[],groups=new Map();
 for(const [mountPath,m] of byMount){
  if(mountPath===sourceMount)continue;
  let reason;
  const pool=byPool.get(m?.capacityPoolId);
  if(!m)reason='ambiguous-mount';
  else if(m.kind!=='filesystem')reason='not-filesystem';
  else if(temporaryMount(mountPath)||m.protection!=='unclassified')reason='protected-or-unknown-policy';
  else if(!sourcePool)reason='source-pool-unverified';
  else if(m.capacityPoolId===sourcePool)reason='same-capacity-pool';
  else if(!poolValid(pool)||!bytes(m.availableBytes))reason='destination-capacity-unverified';
  else if(Math.min(m.availableBytes,pool.availableBytes)<base.requiredBytes)reason='insufficient-capacity-with-reserve';
  if(reason){excluded.push({path:mountPath,reason});continue;}
  const available=Math.min(m.availableBytes,pool.availableBytes);
  const item={path:mountPath,poolId:m.capacityPoolId,availableBytes:available,remainingAfterCopyBytes:available-sizeBytes,headroomAfterReserveBytes:available-base.requiredBytes,state:'capacity-match-authorization-unverified',eligible:false,requires:['verified source activity and data classification','explicit destination policy and write authorization','fresh capacity and identity revalidation','copy and recovery verification','separate source removal approval']};
  const prior=groups.get(item.poolId);
  if(!prior||item.availableBytes>prior.availableBytes||(item.availableBytes===prior.availableBytes&&item.path<prior.path)){
    if(prior)excluded.push({path:prior.path,reason:'alternate-mount-same-pool'});
    groups.set(item.poolId,item);
  }else excluded.push({path:item.path,reason:'alternate-mount-same-pool'});
 }
 const candidates=[...groups.values()].sort((a,b)=>b.headroomAfterReserveBytes-a.headroomAfterReserveBytes||a.path.localeCompare(b.path));
 return {...base,state:sourcePool?'capacity-observed':'source-pool-unverified',sourcePoolId:sourcePool,candidates,excluded};
}
export async function collectPlacement(options,local=localMounts){
 let mounts=null;
 try{mounts=await local();}catch{}
 return placementPlan({...options,mounts});
}
