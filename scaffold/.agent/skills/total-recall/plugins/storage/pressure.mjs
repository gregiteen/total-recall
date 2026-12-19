import {owner} from './inventory.mjs';
import {cleanupPlan} from './cleanup.mjs';
import {localMounts} from './mounts.mjs';
import {readSettings} from './settings.mjs';
const bytes=n=>Number.isSafeInteger(n)&&n>=0;
const GB=1e9, GiB=2**30;
export function parseTarget(value='40GB'){
  const match=typeof value==='string'&&/^([1-9]\d{0,9})(GB|GiB)$/.exec(value);
  if(!match)throw Error('Target must be a positive integer followed by GB or GiB');
  const n=Number(match[1])*(match[2]==='GB'?GB:GiB);
  if(!Number.isSafeInteger(n))throw Error('Target exceeds safe byte range');
  return n;
}
export function pressureReport({sample,history,cleanup,mounts,now=Date.now(),targetBytes=40*GB,pressureTargetVolume=null}){
  if(!bytes(targetBytes)||targetBytes===0)throw Error('Invalid free-space target');
  const root=mounts?.mounts?.find(m=>m.path==='/');
  const usable=(d,t)=>bytes(d?.total)&&d.total>0&&bytes(d.free)&&d.free<=d.total&&Number.isFinite(t)&&now-t<=120000&&t-now<=10000;
  const ownerTime=Date.parse(sample?.timestamp),nativeTime=Date.parse(mounts?.observedAt);
  const ownerValid=usable(sample?.disk,ownerTime);
  const nativeDisk=root?.kind==='filesystem'?{total:root.totalBytes,free:root.availableBytes}:null;
  const nativeValid=!ownerValid&&usable(nativeDisk,nativeTime);
  const d=ownerValid?sample.disk:nativeValid?nativeDisk:null;
  const valid=ownerValid||nativeValid;
  const source=ownerValid?'system-monitor':nativeValid?'native-root-filesystem':'unavailable';
  const sampleAt=ownerValid?new Date(ownerTime).toISOString():nativeValid?new Date(nativeTime).toISOString():null;
  const free=valid?d.free:null;
  const rows=(Array.isArray(history?.rows)?history.rows:[]).filter(r=>bytes(r.diskFree)&&bytes(r.diskTotal)&&r.diskFree<=r.diskTotal&&Number.isFinite(Date.parse(r.at))&&now-Date.parse(r.at)<=86400000&&Date.parse(r.at)<=now).sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
  const comparable=ownerValid?rows.filter(r=>r.diskTotal===d.total):[];
  const lowest=comparable.reduce((a,b)=>a===null||b.diskFree<a.diskFree?b:a,null);
  const lastAt=comparable.at(-1)?.at??null;
  const historyAgeMs=lastAt===null?null:now-Date.parse(lastAt);
  const peakSwap=comparable.reduce((a,b)=>bytes(b.swapUsed)&&(a===null||b.swapUsed>a.swapUsed)?b:a,null);
  const estimate=cleanup?.state==='observed'&&bytes(cleanup.estimatedReclaimableBytes)&&cleanup.effect==='preview-only'&&cleanup.actualReclaimedBytes===0?cleanup.estimatedReclaimableBytes:null;
  const pool=mounts?.pools?.find(p=>p.id===root?.capacityPoolId);
  const targetVolume = pressureTargetVolume || readSettings().pressureTargetVolume;
  const candidates=(mounts?.mounts??[]).filter(m=>targetVolume&&m.path===targetVolume&&m.kind==='filesystem'&&m.protection==='unclassified'&&m.capacityPoolId&&pool&&m.capacityPoolId!==pool.id).map(m=>{
    const p=mounts.pools.find(p=>p.id===m.capacityPoolId);
    return {path:m.path,poolId:m.capacityPoolId,sharedAvailableBytes:bytes(p?.availableBytes)?p.availableBytes:null,state:'capacity-observed-access-unverified',requires:['destination write authorization','copy and restore verification','separate source removal approval']};
  });
  return {effect:'preview-only',observedAt:new Date(now).toISOString(),source,sampleAt,state:!valid?'unread':free<10*GB?'critical':free<targetBytes?'pressure':'adequate',freeBytes:free,totalBytes:valid?d.total:null,targetBytes,shortfallBytes:valid?Math.max(0,targetBytes-free):null,history:{coverage:!comparable.length?'unavailable':historyAgeMs>3600000?'stale':'sampled',ageMs:historyAgeMs,count:comparable.length,lastAt,lowestFreeBytes:lowest?.diskFree??null,lowestAt:lowest?.at??null,peakSwapBytes:peakSwap?.swapUsed??null},cachePreviewState:cleanup?.state??'unread',cachePreviewReason:cleanup?.state==='blocked'?'process-ownership-unavailable':null,cacheEstimateBytes:estimate,estimatedRemainingShortfallBytes:valid&&estimate!==null?Math.max(0,targetBytes-free-estimate):null,actualReclaimedBytes:0,externalCandidates:candidates,applySupported:false};
}
export async function collectPressure(call=owner,local=localMounts,{targetBytes=40*GB}={}){
 const attempt=async f=>{try{return await f();}catch{return null;}};
 const [sample,history,cleanup,mounts]=await Promise.all([
 attempt(()=>call(['system-monitor','sample','--no-record','--json'])),
 attempt(()=>call(['system-monitor','history','--hours','24','--json'])),
 attempt(()=>cleanupPlan(call)),attempt(()=>local())
 ]);
 return pressureReport({sample,history,cleanup,mounts,targetBytes});
}
