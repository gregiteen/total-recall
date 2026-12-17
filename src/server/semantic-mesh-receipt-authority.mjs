/** SSSS-backed receipt archive adapter. Trusted host configuration only.
 * The enrollment owner must attest separate rollback domains and current grant;
 * separate paths alone do not establish independent protection.
 * No enrollment, network listener, signer, or application store is created here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonlEventStore, exportEventBatch, postQuantumEventResolver } from '@ssss/cli/events';

const unavailable=()=>Object.assign(new Error('Independent receipt archive unavailable'),{status:503,code:'cursor-unavailable'});
function sameHead(a,b) {
  return a===null ? b===null : !!a && !!b && a.workspace_id===b.workspace_id && a.seq===b.seq && a.hash===b.hash;
}
function rootIdentity(dir) {
  if (typeof dir!=='string' || !path.isAbsolute(dir) || fs.realpathSync(dir)!==dir) throw unavailable();
  const stat=fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable();
  return {dev:stat.dev,ino:stat.ino};
}
function nested(parent,child) {
  const rel=path.relative(parent,child);
  return rel==='' || (rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel));
}
function sameRoot(dir,identity) {
  const now=rootIdentity(dir);
  if (now.dev!==identity.dev || now.ino!==identity.ino) throw unavailable();
}
/** Use a preprovisioned archive in a host-attested failure domain.
 * The SSSS replica store appends original signed records under its own lock;
 * importing a batch anchored to a stale head is rejected by the native owner.
 * The host must authenticate the consumer and enrollment on every operation.
 */
export function createReplicaReceiptAuthority({receiptRoot,witnessRoot,principalId,grantEpoch,
  verifyEnrollment,readGrantEpoch,verifyApplication,resolveReceiptKey}) {
  if (typeof principalId!=='string' || !principalId ||
      typeof grantEpoch!=='string' || !/^[a-f0-9]{64}$/.test(grantEpoch) ||
      [verifyEnrollment,readGrantEpoch,verifyApplication,resolveReceiptKey].some(fn=>typeof fn!=='function') ||
      typeof receiptRoot!=='string' || typeof witnessRoot!=='string' ||
      nested(receiptRoot,witnessRoot) || nested(witnessRoot,receiptRoot)) throw unavailable();
  const receiptIdentity=rootIdentity(receiptRoot), witnessIdentity=rootIdentity(witnessRoot);
  function check(binding) {
    if (binding?.receiptRoot!==receiptRoot || binding.principalId!==principalId || binding.grantEpoch!==grantEpoch ||
        !/^[a-f0-9]{64}$/.test(binding.binding) || binding.workspaceId!=='sm-ack-'+binding.binding) throw unavailable();
    sameRoot(receiptRoot,receiptIdentity); sameRoot(witnessRoot,witnessIdentity);
    return postQuantumEventResolver((id,ws,alg,seq)=>ws===binding.workspaceId?resolveReceiptKey(id,ws,alg,seq):null);
  }
  function archive() {
    return new JsonlEventStore(witnessRoot,{createRoot:false,replicaOnly:true});
  }
  async function verifyRoot(binding,req) {
    check(binding);
    if (await verifyEnrollment(Object.freeze({...binding,witnessRoot}),req)!==true) return false;
    check(binding);
    return true;
  }
  async function readAnchor(binding) {
    const resolveKey=check(binding);
    const result=await archive().verify({workspaceId:binding.workspaceId,resolveKey,requirePostQuantum:true});
    if (!result.ok || result.legacy) throw unavailable();
    check(binding);
    return result.checkpoint;
  }
  async function advanceAnchor(binding,prior,next) {
    const resolveKey=check(binding);
    if (!sameHead(await readAnchor(binding),prior) || !next || next.workspace_id!==binding.workspaceId ||
        next.seq!==(prior?.seq??0)+1 || !/^[a-f0-9]{64}$/.test(next.hash)) return false;
    const journal=path.join(receiptRoot,'.events');
    rootIdentity(journal);
    const batch=await exportEventBatch(new JsonlEventStore(journal,{createRoot:false}),{
      workspaceId:binding.workspaceId,after:prior,limit:1,maxBytes:2*1024*1024,resolveKey});
    if (batch.more || batch.events.length!==1 || !sameHead(batch.end,next)) return false;
    check(binding);
    const committed=await archive().appendReplicaBatch(batch,{workspaceId:binding.workspaceId,resolveKey});
    return committed.appended===1 && sameHead(committed.checkpoint,next) && sameHead(await readAnchor(binding),next);
  }
  return Object.freeze({verifyRoot,readAnchor,advanceAnchor,
    readGrantEpoch:(binding,req)=>readGrantEpoch(binding,req),
    verifyApplication:(binding,descriptor,req)=>verifyApplication(binding,descriptor,req)});
}
