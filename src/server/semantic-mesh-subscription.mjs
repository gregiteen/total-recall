/** Local current-state subscription proof. SSSS owns durable ACK events.
 * No API, scheduler, copy of the fact body, or caller-selected storage location.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { JsonlEventStore, postQuantumEventResolver, withEventHostLock } from '@ssss/cli/events';
import { scanVerifiedHistory } from './semantic-mesh-history.mjs';
import { ssssEventSigningPolicy } from '../core/ssss-event-signing.mjs';
import { appendVfsEvent } from '../core/ssss-operation-service.mjs';

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unavailable = () => Object.assign(new Error('Verified subscription state unavailable'), { status:503, code:'cursor-unavailable' });
const conflict = () => Object.assign(new Error('Delivery changed or was not offered; poll again'), { status:409, code:'delivery-conflict' });
function equalCheckpoint(a,b) {
  return a?.workspace_id===b?.workspace_id && a?.seq===b?.seq && a?.hash===b?.hash;
}
function safeDirectory(dir) {
  try { return typeof dir==='string' && path.isAbsolute(dir) && fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir)===dir; }
  catch { return false; }
}
function sameHead(a,b) {
  return a===null ? b===null : b!==null && !!a && !!b && equalCheckpoint(a,b);
}
function validCheckpoint(c, workspaceId) {
  return c?.workspace_id===workspaceId && Number.isSafeInteger(c.seq) && c.seq>0 && /^[a-f0-9]{64}$/.test(c.hash);
}

/** All dependencies are trusted host bindings, not untrusted request arguments.
 * receiptRoot is a preprovisioned consumer-owned canonical vault, never a source vault.
 * Only ACK metadata is persisted; the host must bind verified application before ACK.
 */
export function createFactSubscription({ reader, receiptRoot, resolveReceiptKey, commitReceipt, receiptAuthority, grantEpoch }) {
  if (!reader?.binding || typeof reader.readSnapshot!=='function' || typeof reader.authorize!=='function' ||
      typeof reader.assertReceiptRoot!=='function' || typeof resolveReceiptKey!=='function' || !safeDirectory(receiptRoot) ||
      typeof receiptAuthority?.verifyRoot!=='function' || typeof receiptAuthority?.readAnchor!=='function' ||
      typeof receiptAuthority?.advanceAnchor!=='function' || typeof receiptAuthority?.readGrantEpoch!=='function' ||
      typeof receiptAuthority?.verifyApplication!=='function' ||
      typeof grantEpoch!=='string' || !/^[a-f0-9]{64}$/.test(grantEpoch)) throw unavailable();
  // Trusted host registration must independently verify ownership on every use.
  // readAnchor returns null only for explicitly enrolled empty history, never for missing state.
  // advanceAnchor is an atomic compare-and-advance in a separate rollback domain.
  const directoryIdentity=fs.statSync(receiptRoot);
  const binding = digest(['semantic-mesh-current-v2',reader.binding,grantEpoch]);
  const workspaceId = 'sm-ack-'+binding;
  const subject = 'events/semantic-mesh-'+binding+'.json';
  const journal = path.join(receiptRoot,'.events');
  const lock = path.join(receiptRoot,'.sm-ack-'+binding+'.lock');
  const resolver = postQuantumEventResolver((id,ws,alg,seq)=>ws===workspaceId?resolveReceiptKey(id,ws,alg,seq):null);
  // Existing canonical mutation owner, with no unsigned fallback.
  const commit = commitReceipt ?? (async (payload,idempotencyKey)=>{
    if (!ssssEventSigningPolicy()) throw unavailable();
    return appendVfsEvent(subject,payload,{vaultRoot:receiptRoot,workspaceId,idempotencyKey});
  });
  let offered = null;
  // Identity describes the selected fact, not unrelated workspace churn.
  // The independently verified watermark still fences rollback.
  const identity = s => digest([binding,s.projection.eventId,s.projection.status,s.projection.revision??null]);
  const authorityBinding=Object.freeze({binding,workspaceId,receiptRoot,principalId:reader.binding.principalId,grantEpoch});
  async function applicationProof(req,payload) {
    const descriptor=Object.freeze({deliveryId:payload.deliveryId,eventId:payload.eventId,status:payload.status,
      revision:payload.revision,grantEpoch});
    const proof=await receiptAuthority.verifyApplication(authorityBinding,descriptor,req);
    if (typeof proof!=='string' || !/^[a-f0-9]{64}$/.test(proof) ||
        (payload.applicationReceiptId!==undefined && payload.applicationReceiptId!==proof)) throw unavailable();
    await verifyRoot(req);
    return proof;
  }
  async function verifyRoot(req) {
    reader.assertReceiptRoot(req,receiptRoot);
    if (!safeDirectory(receiptRoot)) throw unavailable();
    const stat=fs.statSync(receiptRoot);
    if (stat.dev!==directoryIdentity.dev || stat.ino!==directoryIdentity.ino ||
        await receiptAuthority.verifyRoot(authorityBinding,req)!==true) throw unavailable();
    if (await receiptAuthority.readGrantEpoch(authorityBinding,req)!==grantEpoch) {
      throw Object.assign(new Error('Subscription grant changed'),{status:403,code:'knowledge-denied'});
    }
    reader.authorize(req);
  }
  async function latestAck(expectedHead=null,req) {
    if (!fs.lstatSync(journal,{throwIfNoEntry:false})) {
      if (expectedHead) throw unavailable();
      return {ack:null,head:null};
    }
    if (!safeDirectory(journal)) throw unavailable();
    const store=new JsonlEventStore(journal,{createRoot:false});
    let previous=null;
    const head=await scanVerifiedHistory(store,{workspaceId,resolveKey:resolver,anchors:[expectedHead],
      onPage:()=>reader.authorize(req),visit:e=>{
      const p=e.payload;
      if (e.subject!==subject || !p || p.version!==2 || p.binding!==binding || p.grantEpoch!==grantEpoch ||
          !/^[a-f0-9]{64}$/.test(p.deliveryId) || typeof p.eventId!=='string' ||
          !/^[a-f0-9]{64}$/.test(p.applicationReceiptId) ||
          !['current','withdrawn','retracted'].includes(p.status) ||
          (p.status==='current' ? typeof p.revision!=='string' || !/^sha256:[a-f0-9]{64}$/.test(p.revision) : p.revision!==null) ||
          p.deliveryId!==digest([binding,p.eventId,p.status,p.revision]) ||
          !validCheckpoint(p.checkpoint,reader.binding.workspaceId) ||
          (previous && p.checkpoint.seq<=previous.checkpoint.seq)) throw unavailable();
      previous=p;
    }});
    if (previous ? !validCheckpoint(head,workspaceId) : head!==null) throw unavailable();
    return {ack:previous,head};
  }
  async function anchoredState(req) {
    await verifyRoot(req);
    const anchor=await receiptAuthority.readAnchor(authorityBinding);
    if (anchor!==null && !validCheckpoint(anchor,workspaceId)) throw unavailable();
    const state=await latestAck(anchor,req);
    if (!sameHead(anchor,state.head)) throw unavailable();
    await verifyRoot(req);
    return state;
  }
  async function guarded(req,fn) {
    reader.authorize(req);
    try {
      await verifyRoot(req);
      return await withEventHostLock(lock,async()=>{
        const state=await anchoredState(req);
        return fn(state.ack,state.head);
      });
    } catch(err) {
      if (err?.status===403 || err?.status===409) throw err;
      throw unavailable();
    }
  }
  async function poll(req) {
    return guarded(req,async ack=>{
      const snapshot=await reader.readSnapshot(req,{expectedCheckpoint:ack?.checkpoint,additionalCheckpoint:offered?.checkpoint});
      await verifyRoot(req);
      if (ack?.deliveryId===identity(snapshot)) {
        await applicationProof(req,ack);
        offered=null;
        return {status:'caught-up'};
      }
      const deliveryId=identity(snapshot);
      offered={deliveryId,checkpoint:snapshot.checkpoint};
      return {status:'delivery',deliveryId,projection:snapshot.projection};
    });
  }
  async function acknowledge(req,deliveryId) {
    return guarded(req,async (ack,head)=>{
      if (typeof deliveryId!=='string' || !/^[a-f0-9]{64}$/.test(deliveryId)) throw conflict();
      if (ack?.deliveryId===deliveryId) {
        const current=await reader.readSnapshot(req,{expectedCheckpoint:ack.checkpoint,additionalCheckpoint:offered?.checkpoint});
        if (identity(current)!==deliveryId) throw conflict();
        await applicationProof(req,ack);
        return {status:'acknowledged',deliveryId};
      }
      if (!offered || offered.deliveryId!==deliveryId) throw conflict();
      const snapshot=await reader.readSnapshot(req,{expectedCheckpoint:ack?.checkpoint,additionalCheckpoint:offered.checkpoint});
      if (identity(snapshot)!==deliveryId) {
        offered=null;
        throw conflict();
      }
      const payload={version:2,binding,deliveryId,eventId:snapshot.projection.eventId,status:snapshot.projection.status,
        revision:snapshot.projection.revision??null,grantEpoch,checkpoint:snapshot.checkpoint};
      payload.applicationReceiptId=await applicationProof(req,payload);
      await verifyRoot(req);
      const result=await commit(payload,deliveryId,{workspaceId,subject});
      if (!result?.success) throw unavailable();
      const durable=await latestAck(head,req);
      if (durable.ack?.deliveryId!==deliveryId || !equalCheckpoint(durable.ack.checkpoint,payload.checkpoint) ||
          durable.head.seq!==(head?.seq??0)+1) throw unavailable();
      await verifyRoot(req);
      if (await receiptAuthority.advanceAnchor(authorityBinding,head,durable.head)!==true) throw unavailable();
      const confirmed=await anchoredState(req);
      if (!sameHead(confirmed.head,durable.head)) throw unavailable();
      await applicationProof(req,confirmed.ack);
      offered=null;
      return {status:'acknowledged',deliveryId};
    });
  }
  // Repair only a single signed extension left by an interrupted ACK transaction.
  // The application owner must independently confirm the durable application.
  async function recover(req) {
    reader.authorize(req);
    try {
      await verifyRoot(req);
      return await withEventHostLock(lock,async()=>{
        await verifyRoot(req);
        const anchor=await receiptAuthority.readAnchor(authorityBinding);
        if (anchor!==null && !validCheckpoint(anchor,workspaceId)) throw unavailable();
        const state=await latestAck(anchor,req);
        if (sameHead(anchor,state.head)) return {status:'consistent'};
        if (!state.ack || state.head.seq!==(anchor?.seq??0)+1) throw unavailable();
        await reader.readSnapshot(req,{expectedCheckpoint:state.ack.checkpoint});
        await applicationProof(req,state.ack);
        if (await receiptAuthority.advanceAnchor(authorityBinding,anchor,state.head)!==true) throw unavailable();
        const confirmed=await anchoredState(req);
        if (!sameHead(confirmed.head,state.head)) throw unavailable();
        await applicationProof(req,confirmed.ack);
        offered=null;
        return {status:'recovered'};
      });
    } catch(err) {
      if (err?.status===403) throw err;
      throw unavailable();
    }
  }
  return Object.freeze({poll,acknowledge,recover});
}
