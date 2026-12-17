/** Test-only OS process crash fixture. Never point this at a real brain. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createEngine } from '@ssss/cli/engine';
import { JsonlEventStore,exportEventBatch,postQuantumEventResolver } from '@ssss/cli/events';
import { createVerifiedFactReader } from '../src/server/semantic-mesh-reader.mjs';
import { createFactSubscription } from '../src/server/semantic-mesh-subscription.mjs';
import { createReplicaReceiptAuthority } from '../src/server/semantic-mesh-receipt-authority.mjs';

const input=JSON.parse(fs.readFileSync(0,'utf8'));
const {root,sourceId,workspaceId,subject,principalId,token,grantEpoch,publicPem,privatePem,deliveryId}=input;
if (process.env._TR_TEST_AGENT_DIR!==root || process.env.AGENT_DIR!==root ||
    !/^sm2-reader-/.test(path.basename(root)) || fs.realpathSync(root)!==root) throw new Error('Isolated test root required');
const registry=path.join(root,'skills/total-recall');
const receiptRoot=path.join(registry,'memory-vault');
const witnessRoot=path.join(root,'witness');
const applicationRoot=path.join(root,'application');
const auth=await import('../src/server/keys.mjs');
const store=auth.keyStoreFor(registry);
const req={auth:{type:'pat',id:store.findValidKeyByToken(token)?.id}};
const publicKey=crypto.createPublicKey(publicPem);
const resolveReceiptKey=id=>id==='fixture'?publicKey:null;
const reader=createVerifiedFactReader({sourceId,workspaceId,subject,principalId,serverBrain:registry,registryBrain:registry,store,
  resolveKey:(id,key,ws)=>id===sourceId&&key==='fixture'&&ws===workspaceId?publicKey:null});
const receiptAuthority=createReplicaReceiptAuthority({receiptRoot,witnessRoot,principalId,grantEpoch,resolveReceiptKey,
  verifyEnrollment: binding=>binding.principalId===principalId && binding.receiptRoot===receiptRoot && binding.witnessRoot===witnessRoot,
  readGrantEpoch:()=>grantEpoch,
  verifyApplication:async (_binding,descriptor)=>{
    const batch=await exportEventBatch(new JsonlEventStore(path.join(applicationRoot,'.events'),{createRoot:false}),{
      workspaceId:'sm-app-fixture',limit:2,resolveKey:postQuantumEventResolver(resolveReceiptKey)});
    const event=batch.events.find(e=>JSON.stringify(e.payload)===JSON.stringify(descriptor));
    return event && crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
  }});
const engine=createEngine({eventSigning:{keyId:'fixture',privateKey:crypto.createPrivateKey(privatePem)},requirePostQuantumEvents:true});
const sub=createFactSubscription({reader,receiptRoot,receiptAuthority,grantEpoch,resolveReceiptKey,
  commitReceipt:async(payload,idempotencyKey,meta)=>{
    const result=await engine.processOperation({type:'event',workspace_id:meta.workspaceId,path:meta.subject,
      idempotency_key:idempotencyKey,content:JSON.stringify(payload)},receiptRoot,{principal:{
      id:'fixture-ack-writer',kind:'service',workspaceIds:[meta.workspaceId],capabilities:['*:*'],
      authentication:{provider:'fixture',assurance:'verified'}}});
    if (!result.success) throw new Error('Fixture ACK commit failed');
    // Real process termination after durable receipt, before witness advancement.
    process.kill(process.pid,'SIGKILL');
    throw new Error('Unreachable');
  }});
const offer=await sub.poll(req);
if (offer.deliveryId!==deliveryId) throw new Error('Fixture offer mismatch');
await sub.acknowledge(req,deliveryId);
throw new Error('Crash fixture did not terminate');
