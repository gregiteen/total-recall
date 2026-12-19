import {homedir} from 'node:os';
import {join} from 'node:path';
const validBytes=v=>Number.isSafeInteger(v)&&v>=0;
export async function cleanupPlan(owner,{home=homedir()}={}){
 const base={effect:'preview-only',scope:'local-rebuildable-host-caches',actualReclaimedBytes:0,applySupported:false,protected:['repositories','Logic','Photos','Time Machine','backup repositories','shared package storage','external volumes','cloud files']};
 let data;
 const unread={...base,state:'unread',estimatedReclaimableBytes:null,candidates:[]};
 try{data=await owner(['system-monitor','cleanup','--dry-run','--host-caches-only','--json'],45000);}catch(error){
  // A failed owner command is never a usable capacity estimate. Recognize only
  // the exact, empty, fresh safety-refusal receipt; discard all other output.
  if(error?.code!==1||typeof error.stdout!=='string')return unread;
  try{
   const r=JSON.parse(error.stdout),age=Date.now()-Date.parse(r?.at);
   if(r?.dry_run!==true||r.host_caches_only!==true||r.reclaimed_bytes!==0||r.estimated_reclaimable_bytes!==0||
      !validBytes(r.free_before)||r.free_after!==r.free_before||
      ![r.steps,r.node_modules,r.temp_directories].every(v=>Array.isArray(v)&&v.length===0)||
      r.skipped!=='process ownership inventory unavailable; cleanup skipped'||
      !Array.isArray(r.errors)||r.errors.length!==1||r.errors[0]!=='process ownership inventory failed; no cleanup performed'||
      !Number.isFinite(age)||age< -10000||age>120000)return unread;
   return {...unread,state:'blocked',reason:'process-ownership-unavailable',observedAt:r.at};
  }catch{return unread;}
 }
 // Authoritative list: System Monitor cleanup.mjs CACHE_DIRS (darwin). Keep in
 // step with that owner so a valid preview is never rejected as unknown.
 const allowed=new Set([
  'Library/Caches/pnpm','Library/Caches/Google','Library/Caches/ru.keepcoder.Telegram','Library/Caches/com.google.antigravity',
  'Library/Caches/Codex','Library/Caches/pip','Library/Caches/Homebrew','Library/Caches/node-gyp',
  'Library/Caches/typescript','Library/Caches/Yarn','Library/Caches/go-build','Library/Caches/electron',
  'Library/Caches/electron-builder','Library/Caches/com.openai.codex','.cache/uv','Library/Caches/total-recall',
 ].map(p=>join(home,p)));
 const reject=()=>({...base,state:'invalid-owner-preview',estimatedReclaimableBytes:null,candidates:[]});
 if(data?.dry_run!==true||data.host_caches_only!==true||data.reclaimed_bytes!==0||!Array.isArray(data.steps)||!Array.isArray(data.node_modules)||data.node_modules.length||!Array.isArray(data.temp_directories)||data.temp_directories.length||!validBytes(data.estimated_reclaimable_bytes)||!validBytes(data.free_before)||!validBytes(data.free_after))return reject();
 const candidates=[],seen=new Set();
 for(const step of data.steps){
   if(step.removed===true||step.ran===true)return reject();
   if(step.kind!=='cache')continue;
   if(!allowed.has(step.path)||seen.has(step.path)||!validBytes(step.bytes)||step.removed!==false)return reject();
   seen.add(step.path);
   candidates.push({path:step.path,estimatedBytes:step.bytes});
 }
 const estimate=candidates.reduce((sum,c)=>sum+c.estimatedBytes,0);
 if(!Number.isSafeInteger(estimate)||estimate!==data.estimated_reclaimable_bytes)return reject();
 return {...base,state:Array.isArray(data.errors)&&data.errors.length===0?'observed':'partial',observedAt:data.at??null,freeBeforeBytes:data.free_before,estimatedFreeAfterBytes:data.free_after,estimatedReclaimableBytes:estimate,candidates};
}
