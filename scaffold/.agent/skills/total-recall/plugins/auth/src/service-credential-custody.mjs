// Internal Auth owner capability. A trusted administrative host must verify
// explicit operator approval; this module deliberately exposes no agent route.
import {createHash,timingSafeEqual} from 'node:crypto';
const literal=/^[a-z][a-z0-9-]{0,95}:[a-z][a-z0-9-]{0,63}$/;
const namePattern=/^[A-Z][A-Z0-9_]{2,127}$/;
const repoPattern=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const fail=code=>Object.assign(new Error(code),{code});
const hash=s=>createHash('sha256').update(s).digest();
export function prepareServiceCredential(input,{clock=Date.now}={}){
 const {name,secretRef,repo,scopes,expiresAt}=input??{};
 if(typeof name!=='string'||!name.trim()||name.length>128||!namePattern.test(secretRef??'')||!repoPattern.test(repo??'')||!Array.isArray(scopes)||!scopes.length||scopes.length>32||new Set(scopes).size!==scopes.length||scopes.some(s=>typeof s!=='string'||!literal.test(s)||/^(?:keys|config|auth|secrets|devices):/.test(s))||!Number.isSafeInteger(expiresAt)||expiresAt<=clock()||expiresAt>clock()+30*86400000)throw fail('invalid_service_credential_plan');
 const plan=Object.freeze({name:name.trim(),secretRef,repo,scopes:Object.freeze([...scopes].sort()),expiresAt});
 return Object.freeze({plan,digest:hash(JSON.stringify(plan)).toString('hex')});
}
export function createServiceCredentialCustody({keyStore,secretStore,verifyApproval,clock=Date.now}={}){
 if(typeof verifyApproval!=='function'||['loadKeys','keyHasScope','issueKey','revokeKey','activateStagedServiceKey','findValidKeyByToken'].some(k=>typeof keyStore?.[k]!=='function')||['read','create'].some(k=>typeof secretStore?.[k]!=='function'))throw fail('trusted_auth_owner_required');
 return Object.freeze({
  async provision(input,approval){
   const {plan,digest}=prepareServiceCredential(input,{clock});
   const decision=await verifyApproval({plan,digest,approval});
   if(decision?.verified!==true||decision.operatorApproved!==true||decision.digest!==digest||typeof decision.issuerId!=='string'||!Number.isSafeInteger(decision.expiresAt)||decision.expiresAt<=clock())throw fail('service_credential_approval_required');
   const issuer=keyStore.loadKeys().find(k=>k.id===decision.issuerId);
   if(!issuer||issuer.device_id||!keyStore.keyHasScope(issuer,'keys:write')||plan.scopes.some(s=>!keyStore.keyHasScope(issuer,s))||(issuer.expires_at&&Date.parse(issuer.expires_at)<plan.expiresAt))throw fail('service_credential_scope_denied');
   if((await secretStore.read(plan.secretRef))?.found!==false)throw fail('service_credential_reference_unavailable');
   let issued;
   try{
    if(decision.expiresAt<=clock()||plan.expiresAt<=clock())throw fail('service_credential_approval_expired');
    const current=keyStore.loadKeys().find(k=>k.id===issuer.id);
    if(!current||current.device_id||!keyStore.keyHasScope(current,'keys:write')||plan.scopes.some(s=>!keyStore.keyHasScope(current,s)))throw fail('service_credential_scope_denied');
    issued=keyStore.issueKey(plan.name,{kind:'api_key',scopes:plan.scopes,expires_at:new Date(plan.expiresAt).toISOString(),issuer:current,pendingService:true});
    if(!issued?.id||typeof issued.token!=='string'||!issued.token)throw fail('service_credential_issue_unconfirmed');
    await secretStore.create(plan.secretRef,issued.token,{createOnly:true,scope:'project',repos:[plan.repo],actor:'auth-service-custody'});
    const saved=await secretStore.read(plan.secretRef);
    if(saved?.found!==true||typeof saved.value!=='string'||!timingSafeEqual(hash(saved.value),hash(issued.token))||decision.expiresAt<=clock()||plan.expiresAt<=clock())throw fail('service_credential_readback_failed');
    if(keyStore.activateStagedServiceKey(issued.id,saved.value,current.id)?.active!==true)throw fail('service_credential_activation_failed');
    const key=keyStore.findValidKeyByToken(saved.value);
    if(!key||key.id!==issued.id||key.revoked||key.scopes.length!==plan.scopes.length||plan.scopes.some(s=>!key.scopes.includes(s)||!keyStore.keyHasScope(key,s)))throw fail('service_credential_readback_failed');
    return {ok:true,id:key.id,secretRef:plan.secretRef,repo:plan.repo,scopes:[...plan.scopes],expiresAt:plan.expiresAt};
   }catch{
    if(issued?.id){
     try{if(keyStore.revokeKey(issued.id)?.revoked!==true)throw Error('unconfirmed');}
     catch{throw fail('service_credential_recovery_required');}
    }
    // Never delete or replace the destination: a concurrent owner may own it.
    throw fail('service_credential_provision_failed');
   }
  }
 });
}

// Native stores remain Auth-owned; no credential value leaves this adapter.
export async function createNativeServiceCredentialCustody({brainDir,verifyApproval,clock=Date.now}={}){
 if(typeof brainDir!=='string'||!brainDir.startsWith('/')||typeof verifyApproval!=='function')throw fail('trusted_auth_owner_required');
 const [{createKeyStore},{getSecret,setSecret}]=await Promise.all([import('./access-keys.mjs'),import('./secrets-store.mjs')]);
 return createServiceCredentialCustody({keyStore:createKeyStore({brainDir}),verifyApproval,clock,secretStore:{read:ref=>getSecret(brainDir,ref,{actor:'auth-service-custody',requireReady:true}),create:(ref,value,opts)=>setSecret(brainDir,ref,value,opts)}});
}
