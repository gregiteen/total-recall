import {homedir} from 'node:os';
import {join} from 'node:path';
const validBytes=v=>Number.isSafeInteger(v)&&v>=0;
export async function cleanupPlan(owner,{home=homedir()}={}){
 const base={effect:'preview-only',scope:'local-rebuildable-host-caches',actualReclaimedBytes:0,applySupported:false,protected:['repositories','Logic','Photos','Time Machine','backup repositories','shared package storage','external volumes','cloud files']};
 let data;
 try{data=await owner(['system-monitor','cleanup','--dry-run','--host-caches-only','--json'],45000);}catch{return {...base,state:'unread',estimatedReclaimableBytes:null,candidates:[]};}
 const allowed=new Set(['Library/Caches/pnpm','Library/Caches/Google','Library/Caches/Codex','Library/Caches/Homebrew','.cache/uv'].map(p=>join(home,p)));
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
