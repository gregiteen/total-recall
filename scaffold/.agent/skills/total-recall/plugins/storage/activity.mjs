import {owner} from './inventory.mjs';
const knownReasons=new Set(['possible-process-reference','registered-checkout-overlap','process-evidence-unavailable','checkout-evidence-unavailable','alias-or-symlink','path-unavailable','path-changed','recent-preflight-workspace','direct-evidence-unavailable']);
export const unknownActivity=()=>({state:'unverified',scope:'local-positive-protection-evidence',observedAt:null,processCoverage:'unread',checkoutCoverage:'unread',ownershipCoverage:'not-probed',directCoverage:'unread',inactivityVerified:false,mutationAuthorized:false,reasons:['owner-evidence-unavailable']});
export async function observeSourceActivity(path,call=owner,clock=Date.now){
 try{
  const r=await call(['system-monitor','path-activity','--path',path,'--json'],20000);
  const age=clock()-Date.parse(r?.observedAt);
  if(r?.schemaVersion!==1||r.path!==path||r.scope!=='local-positive-protection-evidence'||r.inactivityVerified!==false||r.mutationAuthorized!==false||r.ownershipCoverage!=='not-probed'||!['partial','unread'].includes(r.processCoverage)||!['partial','unread'].includes(r.checkoutCoverage)||!['partial','unread'].includes(r.directCoverage??'unread')||!['protected-reference-observed','unverified','unread'].includes(r.state)||!Number.isFinite(age)||age< -10000||age>120000||!Array.isArray(r.reasons)||!r.reasons.every(v=>knownReasons.has(v)))return unknownActivity();
  const evidence=[['possible-process-reference','process-evidence-unavailable',r.processCoverage],['registered-checkout-overlap','checkout-evidence-unavailable',r.checkoutCoverage],['recent-preflight-workspace','direct-evidence-unavailable',r.directCoverage??'unread']];
  for(const [positive,unavailable,coverage] of evidence){
   if(r.reasons.includes(positive)&&coverage!=='partial'||r.reasons.includes(unavailable)&&coverage!=='unread')return unknownActivity();
  }
  const positive=evidence.some(([reason])=>r.reasons.includes(reason));
  const pathFailure=r.reasons.some(reason=>['alias-or-symlink','path-unavailable','path-changed'].includes(reason));
  if((r.state==='protected-reference-observed')!==positive||(r.state==='unread')!==pathFailure||pathFailure&&r.reasons.length!==1)return unknownActivity();
  return {state:r.state,scope:r.scope,observedAt:r.observedAt,processCoverage:r.processCoverage,checkoutCoverage:r.checkoutCoverage,ownershipCoverage:r.ownershipCoverage,directCoverage:r.directCoverage??'unread',inactivityVerified:false,mutationAuthorized:false,reasons:[...new Set(r.reasons)]};
 }catch{return unknownActivity();}
}
