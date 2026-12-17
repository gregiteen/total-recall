/** Experimental trusted-host signing adapter. No worker IPC or agent-facing route. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as events from '@gregiteen/ssss-cli/events';
import { loadSecrets, META_KEY } from './secrets-gateway.mjs';
import { hostSecretsBrainDir } from './host-secrets-store.mjs';

const digest = bytes => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
const refPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const pinPattern = /^sha256:[a-f0-9]{64}$/;
const workspacePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const auditWorkspace = 'auth-signing-audit';
const maxBytes = 1024 * 1024;
function checkedAnchor(value) {
  if(value===null)return null;
  if(!value||value.workspace_id!==auditWorkspace||!Number.isSafeInteger(value.seq)||value.seq<1||typeof value.hash!=='string'||! /^[a-f0-9]{64}$/.test(value.hash))throw new Error('Invalid trusted audit anchor');
  return Object.freeze({workspace_id:auditWorkspace,seq:value.seq,hash:value.hash});
}
const sameAnchor=(a,b)=>a===null&&b===null||!!a&&!!b&&a.workspace_id===b.workspace_id&&a.seq===b.seq&&a.hash===b.hash;
function pinnedKey(secrets, ref, pin) {
  if (!Object.hasOwn(secrets,ref) || typeof secrets[ref] !== 'string') throw new Error('Missing signing key');
  const privateKey=crypto.createPrivateKey(secrets[ref]);
  if(privateKey.asymmetricKeyType!=='ml-dsa-87') throw new Error('Invalid signing algorithm');
  const publicKey=crypto.createPublicKey(privateKey);
  if(digest(publicKey.export({type:'spki',format:'der'}))!==pin) throw new Error('Signing key pin mismatch');
  return {privateKey,publicKey};
}
function privateAuditRoot(brain) {
  const parent=path.join(brain,'logs');
  // The brain is an owner-selected trusted root. Never follow a linked audit directory.
  for(const dir of [parent,path.join(parent,'ssss-signing-audit')]) {
    fs.mkdirSync(dir,{mode:0o700,recursive:true});
    const stat=fs.lstatSync(dir);
    if(!stat.isDirectory()||stat.isSymbolicLink()||(stat.mode&0o022)||(typeof process.getuid==='function'&&stat.uid!==process.getuid())) throw new Error('Unsafe Auth audit directory');
  }
  const root=path.join(parent,'ssss-signing-audit');
  if(fs.lstatSync(root).mode&0o077) throw new Error('Auth signing audit must be private');
  return root;
}

/** Only trusted host code may create this adapter. authorize must bind actual permitted event bytes. */
export async function createSsssEventSigner({ keyRef, publicKeyPin, auditKeyRef, auditKeyPin, workspaces, authorize, witness } = {}) {
  if(events.externalEventSigningVersion!==1||typeof events.withEventHostLock!=='function') throw new Error('Installed SSSS package lacks external signing support');
  if(![keyRef,auditKeyRef].every(x=>typeof x==='string'&&refPattern.test(x)&&x!==META_KEY)||keyRef===auditKeyRef||
     ![publicKeyPin,auditKeyPin].every(x=>typeof x==='string'&&pinPattern.test(x))||publicKeyPin===auditKeyPin||
     !Array.isArray(workspaces)||!workspaces.length||workspaces.some(x=>typeof x!=='string'||!workspacePattern.test(x)||x===auditWorkspace)||typeof authorize!=='function'||typeof witness?.read!=='function'||typeof witness?.advance!=='function') throw new Error('Invalid Auth event signing policy');
  const allowed=new Set(workspaces);
  const brain=hostSecretsBrainDir();
  let initial;
  try { initial=pinnedKey(await loadSecrets(brain,{requireReady:true}),keyRef,publicKeyPin).publicKey; }
  catch { throw new Error('Auth event signing unavailable'); }
  // The witness is a separately administered, durable CAS service; no local default.
  // Copy methods once so mutable caller policy cannot silently swap the witness.
  const readAnchor=witness.read.bind(witness), advanceAnchor=witness.advance.bind(witness);
  let queue=Promise.resolve();
  const perform=async (bytes,context)=>{
    if(!context||context.keyId!==publicKeyPin||context.alg!=='ML-DSA-87'||!allowed.has(context.workspaceId)||!Number.isSafeInteger(context.seq)||context.seq<1) throw new Error('Auth event signing denied');
    let record;
    try { record=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }catch {throw new Error('Auth event signing denied');}
    if(record?.schema_version!==2||record.workspace_id!==context.workspaceId||record.seq!==context.seq||record.signature?.alg!==context.alg||record.signature?.key_id!==context.keyId||Object.keys(record.signature).length!==2||Object.hasOwn(record,'event_hash')||typeof record.event_id!=='string'||!record.event_id) throw new Error('Auth event signing denied');
    const requestHash=digest(bytes);
    if(await authorize(Object.freeze({...context,requestHash}),Buffer.from(bytes))!==true) throw new Error('Auth event signing denied');
    try {
      // Never use getSecret(): its generic metadata audit would recursively call the signer.
      // Both key reads are covered by the independent signed audit before any signature leaves Auth.
      const secrets=await loadSecrets(brain,{requireReady:true});
      const eventKey=pinnedKey(secrets,keyRef,publicKeyPin), auditKey=pinnedKey(secrets,auditKeyRef,auditKeyPin);
      const root=privateAuditRoot(brain);
      return await events.withEventHostLock(path.join(root,'issuance.lock'),async()=>{
        const store=new events.JsonlEventStore(root,{signing:{keyId:auditKeyPin,privateKey:auditKey.privateKey},requirePostQuantum:true});
        const anchor=checkedAnchor(await readAnchor());
        const verification={workspaceId:auditWorkspace,requirePostQuantum:true,resolveKey:id=>id===auditKeyPin?auditKey.publicKey:null};
        const integrity=await store.verify({...verification,expectedCheckpoint:anchor??undefined});
        // An extra unanchored suffix is ambiguous (e.g. crash before CAS). Never auto-adopt it.
        if(!integrity.ok||!sameAnchor(integrity.checkpoint,anchor))throw new Error('Audit head does not match independent witness');
        const signature=crypto.sign(null,bytes,eventKey.privateKey);
        const id=crypto.randomUUID();
        await store.append(events.createCanonicalEvent({workspace_id:auditWorkspace,event_type:'auth.event-sign',action:'event',subject:'auth/event-signing',principal:{id:'auth-signing-adapter',kind:'service'},operation_id:id,idempotency_key:id,payload:{workspace_id:context.workspaceId,seq:context.seq,key_id:publicKeyPin,request_hash:requestHash,signature_hash:digest(signature)}}));
        const verified=await store.verify({...verification,expectedCheckpoint:anchor??undefined});
        if(!verified.ok||verified.checkpoint?.seq!==(anchor?.seq??0)+1)throw new Error('Audit changed before witness update');
        const next=checkedAnchor(verified.checkpoint);
        if(await advanceAnchor({previous:anchor,next})!==true||!sameAnchor(checkedAnchor(await readAnchor()),next))throw new Error('Witness did not durably acknowledge audit');
        return signature;
      });
    } catch { throw new Error('Auth event signing or durable audit unavailable'); }
  };
  return Object.freeze({keyId:publicKeyPin,publicKey:initial,signBytes(bytes,context){
    if(!(bytes instanceof Uint8Array)||!bytes.byteLength||bytes.byteLength>maxBytes) return Promise.reject(new Error('Auth event signing denied'));
    const copy=Buffer.from(bytes), metadata=context&&Object.freeze({...context});
    const next=queue.then(()=>perform(copy,metadata));queue=next.catch(()=>{});return next;
  }});
}
