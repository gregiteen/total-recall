import {randomUUID} from 'node:crypto';
import {driveBrowse,validate} from './drive.mjs';
import {owner} from './inventory.mjs';
const idOk=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
const tokenOk=t=>typeof t==='string'&&t.length>0&&t.length<=8192&&!/[\x00-\x1f\x7f]/.test(t)&&!t.startsWith('-');
const counter=n=>Number.isSafeInteger(n)&&n>=0;
const byteString=s=>typeof s==='string'&&/^(0|[1-9]\d*)$/.test(s);
const permanentReasons=['owner-error','pagination-unavailable','incomplete-search','duplicate-or-cycle','continuation-cycle'];
export function validateCheckpoint(s,{account,folderId=null,driveId=null}){
  if(!s||s.version!==1||!idOk(s.scanId)||!counter(s.sequence)||s.sequence<1||
    s.account!==account||s.folderId!==folderId||s.driveId!==driveId||
    !Number.isFinite(Date.parse(s.startedAt))||!Number.isFinite(Date.parse(s.checkpointedAt))||Date.parse(s.checkpointedAt)<Date.parse(s.startedAt)||
    !['attempts','pages','folders','files','shortcuts','unknownSizes'].every(k=>counter(s[k]))||
    s.pages>s.attempts||s.unknownSizes>s.files||!byteString(s.knownBytes)||
    !Array.isArray(s.seen)||!s.seen.every(idOk)||new Set(s.seen).size!==s.seen.length||
    !Array.isArray(s.reasons)||!s.reasons.every(r=>permanentReasons.includes(r))||
    !Array.isArray(s.queue)||!s.queue.every(t=>t&&(t.folderId===null||idOk(t.folderId))&&(t.token===null||tokenOk(t.token))&&Array.isArray(t.tokens)&&t.tokens.every(tokenOk)&&new Set(t.tokens).size===t.tokens.length&&(t.token===null||t.tokens.includes(t.token)))||
    !Array.isArray(s.largest)||s.largest.length>10||!s.largest.every(f=>f&&idOk(f.id)&&typeof f.name==='string'&&byteString(f.sizeBytes)))throw Error('Invalid or mismatched scan checkpoint');
  return s;
}
// Checkpoint input must originate from the host's verified private record reader, not a public caller.
export async function driveScan({account,folderId=null,driveId=null,maxPages=10,checkpoint=null,onCheckpoint=null},call=owner){
  if(!Number.isInteger(maxPages)||maxPages<1||maxPages>100)throw Error('Page budget must be 1–100');
  validate({account,limit:50,pageToken:null},50);
  for(const id of [folderId,driveId])if(id!==null&&!idOk(id))throw Error('Invalid scope ID');
  if(onCheckpoint!==null&&typeof onCheckpoint!=='function')throw Error('Invalid checkpoint sink');
  const started=Date.now();
  const prior=checkpoint===null?null:validateCheckpoint(checkpoint,{account,folderId,driveId});
  const queue=prior?prior.queue.map(t=>({...t,tokens:new Set(t.tokens)})):[{folderId,token:null,tokens:new Set()}];
  const seen=new Set(prior?.seen??[folderId||driveId].filter(Boolean)), reasons=new Set(prior?.reasons??[]),largest=(prior?.largest??[]).map(f=>({...f}));
  let {pages=0,attempts=0,folders=0,files=0,unknownSizes=0,shortcuts=0}=prior??{};
  let knownBytes=BigInt(prior?.knownBytes??'0'),sliceAttempts=0;
  while(queue.length&&sliceAttempts<maxPages&&Date.now()-started<60000){
    const task=queue.shift();
    attempts++;sliceAttempts++;
    let page;
    try{page=await driveBrowse({account,folderId:task.folderId,driveId,pageToken:task.token,limit:50},call);}
    catch{reasons.add('owner-error');continue;}
    pages++;
    if(page.pagination!=='owner-token')reasons.add('pagination-unavailable');
    if(page.incompleteSearch===true)reasons.add('incomplete-search');
    for(const f of page.files){
      if(seen.has(f.id)){reasons.add('duplicate-or-cycle');continue;}
      seen.add(f.id);
      if(f.isFolder){folders++;queue.push({folderId:f.id,token:null,tokens:new Set()});continue;}
      if(f.mimeType==='application/vnd.google-apps.shortcut'){shortcuts++;continue;}
      files++;
      if(f.sizeBytes===null){unknownSizes++;continue;}
      knownBytes+=BigInt(f.sizeBytes);
      largest.push({id:f.id,name:f.name,sizeBytes:f.sizeBytes});
      largest.sort((a,b)=>BigInt(a.sizeBytes)>BigInt(b.sizeBytes)?-1:BigInt(a.sizeBytes)<BigInt(b.sizeBytes)?1:a.id.localeCompare(b.id));
      if(largest.length>10)largest.pop();
    }
    if(page.nextPageToken!==null){
      if(task.tokens.has(page.nextPageToken))reasons.add('continuation-cycle');
      else{task.tokens.add(page.nextPageToken);task.token=page.nextPageToken;queue.unshift(task);}
    }
  }
  const startedAt=prior?.startedAt??new Date(started).toISOString();
  const state={version:1,scanId:prior?.scanId??randomUUID(),sequence:(prior?.sequence??0)+1,account,folderId,driveId,startedAt,checkpointedAt:new Date().toISOString(),attempts,pages,folders,files,shortcuts,unknownSizes,knownBytes:knownBytes.toString(),largest,seen:[...seen],queue:queue.map(t=>({...t,tokens:[...t.tokens]})),reasons:[...reasons]};
  if(onCheckpoint)await onCheckpoint(structuredClone(state));
  if(queue.length)reasons.add(sliceAttempts>=maxPages?'page-budget':'time-budget');
  return {provider:'google-drive',account,folderId,driveId,startedAt,observedAt:new Date().toISOString(),complete:reasons.size===0,coverage:reasons.size?'partial':'scope-traversed',snapshotConsistent:false,attempts,pages,maxPages,pendingScopes:queue.length,folders,files,shortcuts,unknownSizes,knownBytes:knownBytes.toString(),largest,partialReasons:[...reasons]};
}
