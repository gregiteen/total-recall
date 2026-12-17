// Trusted in-process media approval signing. No generic sign-bytes endpoint,
// no key creation, no credential export, no permission or budget mutation.
import {createHash,createPrivateKey,createPublicKey,sign} from 'node:crypto';
import {getSecret} from './secrets-store.mjs';
import {hostSecretsBrainDir} from './host-secrets-store.mjs';
const ref=v=>typeof v==='string'&&/^[A-Za-z0-9._-]{8,128}$/.test(v);
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const pin=k=>createHash('sha256').update(k.export({type:'spki',format:'der'})).digest('hex');
const deny=()=>new Error('Speech approval signing denied');
export async function createSpeechApprovalSigner({keyRef,publicKeyPin,projectId,app,use,authorize,clock=Date.now,readKey}={}){
 if(!/^MEDIA_SPEECH_[A-Z0-9_]{1,96}_PRIVATE_KEY$/.test(keyRef||'')||!hash(publicKeyPin)||!ref(projectId)||typeof app!=='string'||!app||typeof use!=='string'||!use||typeof authorize!=='function'||typeof clock!=='function')throw deny();
 const read=readKey??(async()=>{const r=await getSecret(hostSecretsBrainDir(),keyRef,{requireReady:true,action:'speech-approval-sign',actor:'auth-speech-signer',project_id:projectId});return r.found?r.value:null});
 async function key(){
  try{
   const value=await read(keyRef);
   if(typeof value!=='string')throw deny();
   const privateKey=createPrivateKey(value),publicKey=createPublicKey(privateKey);
   if(privateKey.asymmetricKeyType!=='ml-dsa-87'||pin(publicKey)!==publicKeyPin)throw deny();
   return {privateKey,publicKey};
  }catch{throw deny()}
 }
 const initial=await key();
 return Object.freeze({publicKey:initial.publicKey,async signApproval(input,{actor,signal}={}){
  signal?.throwIfAborted();
  const approval=Object.freeze(structuredClone(input));
  const fields=['id','projectId','app','use','requestDigest','speechPolicyDigest','voiceId','issuedAt','expiresAt','currency','maxUnits'];
  if(!approval||Object.keys(approval).length!==fields.length||fields.some(k=>!Object.hasOwn(approval,k))||!ref(approval.id)||approval.projectId!==projectId||approval.app!==app||approval.use!==use||!hash(approval.requestDigest)||!hash(approval.speechPolicyDigest)||!ref(approval.voiceId)||approval.currency!=='elevenlabs-credits'||!Number.isSafeInteger(approval.maxUnits)||approval.maxUnits<1||!Number.isSafeInteger(approval.issuedAt)||!Number.isSafeInteger(approval.expiresAt)||approval.issuedAt>clock()||approval.expiresAt<=clock()||approval.expiresAt-approval.issuedAt>120000||!actor?.scopes?.includes('speech:cloud')||!Number.isSafeInteger(actor.expiresAt)||approval.expiresAt>actor.expiresAt)throw deny();
  if(await authorize({approval,actor,signal})!==true)throw deny();
  signal?.throwIfAborted();
  const current=await key();
  if(approval.expiresAt<=clock())throw deny();
  signal?.throwIfAborted();
  return sign(null,Buffer.from(JSON.stringify(approval)),current.privateKey).toString('base64');
 }});
}
