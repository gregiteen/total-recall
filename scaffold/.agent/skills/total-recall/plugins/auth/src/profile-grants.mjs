// Native SSSS owner grant ledger. Only verified Auth profile identities can
// exercise explicitly granted literal scopes. No bearer token is persisted here.
import path from 'node:path';
import crypto from 'node:crypto';
import { authLedger, appendAuthMetadata } from './metadata-state.mjs';

const profilePattern=/^(?:local:dashboard|google:[a-f0-9]{64})$/;
const scopePattern=/^[a-z][a-z0-9-]{0,95}:[a-z][a-z0-9-]{0,63}$/;
const deny=()=>Object.assign(new Error('Explicit verified profile grant required'),{status:403});
const validProfile=value=>typeof value==='string'&&profilePattern.test(value);
const validScope=value=>typeof value==='string'&&scopePattern.test(value);
export function createProfileGrants({brainDir,now=()=>new Date()}){
 if(typeof brainDir!=='string'||!path.isAbsolute(brainDir))throw Error('Explicit Auth brain required');
 const file=path.join(brainDir,'config','profile-grants.jsonl');
 const rows=()=>authLedger(file).map(row=>{
  if(!validProfile(row.profile)||!validScope(row.scope)||!['grant','revoke'].includes(row.action)||!Number.isFinite(Date.parse(row.at))||typeof row.id!=='string'||(row.action==='grant'&&!Number.isFinite(Date.parse(row.expiresAt))))throw Error('Invalid profile grant ledger');
  return row;
 });
 function list(profile){
  if(!validProfile(profile))throw deny();
  const current=new Map();
  for(const row of rows())if(row.profile===profile)current.set(row.scope,row);
  const at=now().getTime();return [...current.values()].filter(r=>r.action==='grant'&&Date.parse(r.expiresAt)>at).map(r=>({scope:r.scope,expiresAt:r.expiresAt,grantId:r.id}));
 }
 function change({profile,scope,action,expiresAt}){
  if(!validProfile(profile)||!validScope(scope)||!['grant','revoke'].includes(action))throw Error('Invalid exact profile grant');
  const time=now();
  if(action==='grant'&&(!Number.isFinite(Date.parse(expiresAt))||Date.parse(expiresAt)<=time.getTime()))throw Error('A future grant expiry is required');
  if(action==='revoke'&&expiresAt!==undefined)throw Error('Revocation does not accept expiry');
  const row={id:crypto.randomUUID(),profile,scope,action,at:time.toISOString(),...(action==='grant'?{expiresAt:new Date(expiresAt).toISOString()}:{})};
  appendAuthMetadata(file,row);return row;
 }
 function authority(auth,{loadKeys,keyHasScope}={}){
  const profile=auth?.profile_principal;
  if(!validProfile(profile))throw deny();
  if(auth.type==='dashboard_session'){
   if(auth.local===true)throw deny(); // unauthenticated open-local session
  }else if(auth.type==='pat'&&auth.device_id&&auth.id){
   const key=loadKeys?.().find(k=>k.id===auth.id);
   if(!key||key.device_id!==auth.device_id||!keyHasScope?.(key,null)||!keyHasScope?.(key,'config:read'))throw deny();
  }else throw deny();
  const scopes=list(profile).map(g=>g.scope);
  return {id:'profile:'+profile,mode:'restricted',scopes,allows:scope=>scopes.includes(scope)};
 }
 return {list,change,authority};
}

const delegatedScopes=new Set(['voice:listen','voice:turn','transcription:cloud','transcription:local','inference:cloud','speech:cloud']);
const externalRef=/^[A-Za-z0-9._:-]{1,128}$/;
function delegatedIdentity({issuer,tenantRef,subject}={}){
 let url;try{url=new URL(issuer)}catch{throw deny()}
 if(url.protocol!=='https:'||url.origin!==issuer||!externalRef.test(tenantRef??'')||!externalRef.test(subject??'')||subject==='both')throw deny();
 return 'household:'+crypto.createHash('sha256').update(JSON.stringify([issuer,tenantRef,subject])).digest('hex');
}
// Only trusted in-process owners may use this port. It deliberately exposes no
// dashboard/PAT authority, no token issuance, and no public route.
export function createDelegatedVoiceGrants({brainDir,now=()=>new Date()}={}){
 if(typeof brainDir!=='string'||!path.isAbsolute(brainDir))throw Error('Explicit Auth brain required');
 const file=path.join(brainDir,'config','delegated-voice-grants.jsonl');
 const rows=()=>authLedger(file).map(row=>{
  if(!/^household:[a-f0-9]{64}$/.test(row.profile)||!delegatedScopes.has(row.scope)||!['grant','revoke'].includes(row.action)||!Number.isFinite(Date.parse(row.at))||typeof row.id!=='string'||(row.action==='grant'&&!Number.isFinite(Date.parse(row.expiresAt))))throw Error('Invalid delegated voice grant ledger');
  return row;
 });
 return Object.freeze({
  list(identity){
   const profile=delegatedIdentity(identity),current=new Map();
   for(const row of rows())if(row.profile===profile)current.set(row.scope,row);
   const time=+now();
   return [...current.values()].filter(r=>r.action==='grant'&&Date.parse(r.expiresAt)>time).map(r=>({scope:r.scope,expiresAt:r.expiresAt,grantId:r.id}));
  },
  change({identity,scope,action,expiresAt}={}){
   const profile=delegatedIdentity(identity),time=now();
   if(!delegatedScopes.has(scope)||!['grant','revoke'].includes(action))throw deny();
   if(action==='grant'&&(!Number.isFinite(Date.parse(expiresAt))||Date.parse(expiresAt)<=+time))throw deny();
   if(action==='revoke'&&expiresAt!==undefined)throw deny();
   rows(); // Refuse writes into malformed state.
   const row={id:crypto.randomUUID(),profile,scope,action,at:time.toISOString(),...(action==='grant'?{expiresAt:new Date(expiresAt).toISOString()}:{})};
   appendAuthMetadata(file,row);return row;
  }
 });
}
