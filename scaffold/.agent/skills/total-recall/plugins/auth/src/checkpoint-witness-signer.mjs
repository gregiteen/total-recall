/** Auth-owned, domain-separated witness receipt signing.
 * Trusted in-process host only. The host must independently administer this
 * Auth store, verify its custody policy and hold the native witness owner lock.
 * No credential export, arbitrary signing endpoint, enrollment or key rotation.
 */
import crypto from 'node:crypto';
import {withCheckpointWitnessKey,provisionCheckpointWitnessKey} from './checkpoint-witness-custody.mjs';
export {provisionCheckpointWitnessKey};
const domain='ssss-checkpoint-witness-v1';
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const id=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x);
const validHead=h=>h===null||Array.isArray(h)&&h.length===2&&Number.isSafeInteger(h[0])&&h[0]>=1&&hash(h[1]);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function headTuple(head,workspace){
 if(head===null)return null;
 if(!head||head.workspace_id!==workspace||!validHead([head.seq,head.hash]))throw Error('Invalid durable witness head');
 return [head.seq,head.hash];
}
export async function createCheckpointWitnessSigner({keyRef,pin,workspaceId,verifyHead,authorizeCustody}={}){
 if(!id(keyRef)||!/^sha256:[a-f0-9]{64}$/.test(pin||'')||!id(workspaceId)||workspaceId.includes(':')||
 typeof verifyHead!=='function'||typeof authorizeCustody!=='function')throw Error('Invalid checkpoint signing policy');
 const context=Object.freeze({keyRef,pin,workspaceId,purpose:domain});
 async function authorize(){
  if(await authorizeCustody(context)!==true)throw Error('Checkpoint witness custody denied');
 }
 const use=callback=>withCheckpointWitnessKey({keyRef,pin,workspaceId,authorizeCustody},callback);
 const publicKey=await use((_privateKey,publicKey)=>publicKey);
 return Object.freeze({publicKey,pin,async signBytes(input){
  if(!(input instanceof Uint8Array)||input.byteLength<1||input.byteLength>2048)throw Error('Invalid checkpoint receipt');
  const bytes=Buffer.from(input);
  let r;
  try{r=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw Error('Invalid checkpoint receipt');}
  if(!Array.isArray(r)||r.length!==8||!bytes.equals(Buffer.from(JSON.stringify(r))))throw Error('Invalid checkpoint receipt');
  const [d,ws,nonce,action,previous,next,head,p]=r;
  if(d!==domain||ws!==workspaceId||p!==pin||!hash(nonce)||!['read','advance'].includes(action)||
   ![previous,next,head].every(validHead)||
   (action==='read'&&(previous!==null||next!==null))||
   (action==='advance'&&(!next||next[0]!==((previous?.[0]??0)+1)||previous?.[1]===next[1]||!same(head,next))))throw Error('Invalid checkpoint receipt');
  const current=headTuple(await verifyHead(),workspaceId);
  if(!same(current,head))throw Error('Checkpoint receipt does not match durable witness head');
  return use(async privateKey=>{
   if(!same(headTuple(await verifyHead(),workspaceId),head))throw Error('Witness head changed');
   await authorize();
   return crypto.sign(null,bytes,privateKey);
  });
 }});
}
