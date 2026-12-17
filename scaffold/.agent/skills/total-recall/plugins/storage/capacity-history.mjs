import {createHash} from 'node:crypto';
import {capacityEnvelope} from './records.mjs';
const identity = s => typeof s==='string' && s.length>0 && s.length<=254 && !/[\x00-\x1f\x7f]/.test(s);
const decimal = v => typeof v==='string' && /^\d{1,20}$/.test(v) ? BigInt(v) : null;
const safe = v => Number.isSafeInteger(v)&&v>=0?BigInt(v):null;
const ref=(kind,...parts)=>kind+':'+createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const fresh=(t,now)=>typeof t==='string'&&Number.isFinite(Date.parse(t))&&now-Date.parse(t)<=120000&&Date.parse(t)-now<=10000;
export function inventoryCapacityEnvelopes(inventory,{workspaceId,localHostId=null,now=Date.now()}={}){
  if(typeof workspaceId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId)||!Number.isFinite(now)||!inventory||inventory.schemaVersion!==1||!Array.isArray(inventory.disks)||!Array.isArray(inventory.providers))throw Error('Invalid inventory or workspace');
  const accepted=new Map(), rejected=new Set(), skipped={unavailable:0,stale:0,invalid:0,duplicate:0,conflict:0};
  function admit(sourceRef,observedAt,availableBytes,coverage){
    if(!fresh(observedAt,now)){skipped.stale++;return;}
    const timestamp=new Date(observedAt).toISOString();
    const key=JSON.stringify([sourceRef,timestamp,coverage]);
    if(rejected.has(key)){skipped.conflict++;return;}
    const old=accepted.get(key);
    if(old){
      if(old.availableBytes===availableBytes){skipped.duplicate++;return;}
      accepted.delete(key);rejected.add(key);skipped.conflict++;return;
    }
    accepted.set(key,{workspaceId,sourceRef,observedAt:timestamp,availableBytes,coverage});
  }
  for(const d of inventory.disks){
    if(d?.state!=='observed'){skipped[d?.state==='stale'?'stale':'unavailable']++;continue;}
    const total=safe(d.totalBytes),free=safe(d.availableBytes),used=safe(d.usedBytes);
    if(!identity(d.nodeId)||typeof d.path!=='string'||!d.path.startsWith('/')||total===null||total===0n||free===null||used===null||free+used!==total){skipped.invalid++;continue;}
    admit(ref('disk',d.nodeId,d.path),d.observedAt,free.toString(),'primary-filesystem');
  }
  for(const d of inventory.providers){
    if(d?.provider==='google-drive'&&d.state==='quota-observed'){
      if(d.unlimited===true&&d.quotaBytes===null&&d.availableBytes===null){skipped.unavailable++;continue;}
      const total=decimal(d.quotaBytes),used=decimal(d.usedBytes),free=decimal(d.availableBytes),drive=decimal(d.driveBytes),trash=decimal(d.trashBytes);
      if(!identity(d.account)||d.scope!=='account-or-organization'||d.unlimited!==false||total===null||used===null||free===null||drive===null||trash===null||trash>drive||drive>used||free!==(total>used?total-used:0n)){skipped.invalid++;continue;}
      admit(ref('google-drive-quota',d.account,d.scope),d.observedAt,free.toString(),'quota-only');
    }else if(d?.provider==='icloud-drive'&&d.state==='local-root-observed'&&d.quotaState==='remaining-observed'){
      const free=decimal(d.availableBytes);
      if(!identity(localHostId)||free===null){skipped.invalid++;continue;}
      admit(ref('icloud-local-account',localHostId),d.observedAt,free.toString(),'remaining-quota-only');
    }else skipped.unavailable++;
  }
  return {envelopes:[...accepted.values()].map(capacityEnvelope),skipped};
}
