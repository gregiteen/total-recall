// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createEngine } from '@ssss/cli/engine';
import { JsonlEventStore,createCanonicalEvent,exportEventBatch,postQuantumEventResolver } from '@ssss/cli/events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReplicaReceiptAuthority } from './semantic-mesh-receipt-authority.mjs';
import matter from '../core/frontmatter.mjs';
import { createVerifiedFactReader } from './semantic-mesh-reader.mjs';
import { createFactSubscription } from './semantic-mesh-subscription.mjs';

const sourceId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const workspaceId='sm2-fixture', subject='facts/fixture-valid-memory.md';
const scope='brain:project-'+sourceId;
const scopes=['invoke:restricted',scope,'ssss:read'];
let root, registry, project, vault, auth, keys, issuer, consumer, reader, engine, beforeVerify, receiptAnchor, grantEpoch;
const request=key=>({auth:{type:'pat',id:auth.findValidKeyByToken(key.token)?.id}});
beforeEach(async()=>{
  root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sm2-reader-')));
  registry=path.join(root,'skills/total-recall');
  project=path.join(root,'project/.agent/skills/total-recall');
  vault=path.join(project,'memory-vault');
  for(const dir of [path.join(registry,'config'),path.join(project,'config'),path.join(vault,'facts')]) fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(registry,'config/project-registry.json'),JSON.stringify([{path:path.join(root,'project'),brainDir:project,project_id:sourceId}]));
  fs.writeFileSync(path.join(project,'config/brain.json'),JSON.stringify({project_id:sourceId}));
  vi.stubEnv('AGENT_DIR',root); vi.stubEnv('_TR_TEST_AGENT_DIR',root);
  vi.resetModules();
  auth=await import('./keys.mjs');
  issuer=auth.issueKey('issuer',{scopes:[...scopes,'keys:write']});
  consumer=auth.issueKey('consumer',{scopes,issuer,expires_at:'2099-01-01T00:00:00Z'});
  keys=crypto.generateKeyPairSync('ml-dsa-87');
  engine=createEngine({eventSigning:{keyId:'fixture',privateKey:keys.privateKey},requirePostQuantumEvents:true});
  beforeVerify=null;
  receiptAnchor=null;
  grantEpoch='a'.repeat(64);
  reader=createVerifiedFactReader({sourceId,workspaceId,subject,principalId:consumer.id,serverBrain:registry,registryBrain:registry,store:auth,
    resolveKey:(id,key,ws)=>{ beforeVerify?.(); return id===sourceId&&key==='fixture'&&ws===workspaceId?keys.publicKey:null; }});
});
afterEach(()=>{vi.unstubAllEnvs();fs.rmSync(root,{recursive:true,force:true});});
async function commit(type,key,extras={}){
  const raw=fs.readFileSync(new URL('../../fixtures/valid/memory-node.md',import.meta.url),'utf8');
  const parsed=matter(raw);
  const data={...parsed.data,category:'facts',modality:'descriptive',title:'Original fact',description:'Original fact',timestamp:'2026-01-01T00:00:00Z'};
  const result=await engine.processOperation({type,workspace_id:workspaceId,path:subject,idempotency_key:key,
    ...(type==='operation'?{content:matter.stringify('Original evidence',data)}:{}),...extras},vault,{principal:{
    id:'fixture-writer',kind:'human',workspaceIds:[workspaceId],capabilities:['*:*'],authentication:{provider:'fixture',assurance:'verified'}}});
  expect(result.success,JSON.stringify(result)).toBe(true);
  return result;
}
it('uses real Auth key and native signed commit, correction and retraction',async()=>{
  await commit('operation','create');
  const first=await reader.read(request(consumer));
  expect(first).toMatchObject({sourceId,status:'current',knowledge:{title:'Original fact',authority:'data-only'}});
  expect(first.knowledge.body).toContain('Original evidence');
  expect(JSON.stringify(first)).not.toContain(subject);
  await commit('patch','correct',{patches:{title:'Corrected fact',__body__:'Corrected evidence'}});
  const corrected=await reader.read(request(consumer));
  expect(corrected.knowledge.title).toBe('Corrected fact');
  expect(corrected.knowledge.body).toContain('Corrected evidence');
  expect(corrected.eventId).not.toBe(first.eventId);
  expect(corrected.revision).not.toBe(first.revision);
  await commit('delete','delete');
  const final=await reader.read(request(consumer));
  expect(final).toMatchObject({sourceId,status:'retracted'});
  expect(final).not.toHaveProperty('knowledge');
});
it('rejects wrong principal, wildcard-only, revoked issuer, and unverified content',async()=>{
  await commit('operation','create');
  const other=auth.issueKey('other',{scopes:['invoke:restricted','*'],expires_at:'2099-01-01T00:00:00Z'});
  await expect(reader.read(request(other))).rejects.toMatchObject({status:403});
  const wild=createVerifiedFactReader({sourceId,workspaceId,subject,principalId:other.id,serverBrain:registry,registryBrain:registry,store:auth,resolveKey:()=>keys.publicKey});
  await expect(wild.read(request(other))).rejects.toMatchObject({status:403});
  fs.writeFileSync(path.join(vault,subject),'unsigned substitution');
  await expect(reader.read(request(consumer))).rejects.toMatchObject({status:503});
  auth.revokeKey(issuer.id);
  await expect(reader.read(request(consumer))).rejects.toMatchObject({status:403});
});
it('rechecks authority after native signature verification and denies a revoked in-flight reader',async()=>{
  await commit('operation','create');
  beforeVerify=()=>{beforeVerify=null;auth.revokeKey(consumer.id);};
  await expect(reader.read(request(consumer))).rejects.toMatchObject({status:403});
});
it('rejects disabled source registration and unsigned or wrong-key history',async()=>{
  await commit('operation','create');
  const wrong=createVerifiedFactReader({sourceId,workspaceId,subject,principalId:consumer.id,serverBrain:registry,registryBrain:registry,store:auth,
    resolveKey:()=>crypto.generateKeyPairSync('ml-dsa-87').publicKey});
  await expect(wrong.read(request(consumer))).rejects.toMatchObject({status:503});
  fs.writeFileSync(path.join(registry,'config/brain-toggles.json'),JSON.stringify({[project]:false}));
  await expect(reader.read(request(consumer))).rejects.toMatchObject({status:403});
});

it('requires explicit expiry and exact read scope before opening the source',async()=>{
  await commit('operation','create');
  for (const [label,opts] of [['no expiry',{scopes}],['expired',{scopes,expires_at:'2000-01-01T00:00:00Z'}],['no read scope',{scopes:['invoke:restricted',scope],expires_at:'2099-01-01T00:00:00Z'}]]) {
    const key=auth.issueKey(label,opts);
    let verifies=0;
    const deniedReader=createVerifiedFactReader({sourceId,workspaceId,subject,principalId:key.id,serverBrain:registry,registryBrain:registry,store:auth,resolveKey:()=>{verifies++;return keys.publicKey;}});
    await expect(deniedReader.read(request(key))).rejects.toMatchObject({status:403});
    expect(verifies).toBe(0);
  }
});
it('withdraws a signed draft or directive without returning its text',async()=>{
  await commit('operation','create');
  expect((await reader.read(request(consumer))).status).toBe('current');
  await commit('patch','draft',{patches:{status:'draft'}});
  const withdrawn=await reader.read(request(consumer));
  expect(withdrawn.status).toBe('withdrawn');
  expect(withdrawn).not.toHaveProperty('knowledge');
  await commit('patch','directive',{patches:{status:'active',modality:'should'}});
  const directive=await reader.read(request(consumer));
  expect(directive.status).toBe('withdrawn');
  expect(directive).not.toHaveProperty('knowledge');
});

function subscription({onCommit,resolveReceiptKey,defaultCommit=false,receiptRoot=path.join(registry,'memory-vault'),authority={}}={}){
  fs.mkdirSync(receiptRoot,{recursive:true});
  const commitReceipt=async(payload,idempotencyKey,{workspaceId,subject})=>{
    onCommit?.(payload);
    return engine.processOperation({type:'event',workspace_id:workspaceId,path:subject,
      idempotency_key:idempotencyKey,content:JSON.stringify(payload)},receiptRoot,{principal:{
      id:'fixture-ack-writer',kind:'service',workspaceIds:[workspaceId],capabilities:['*:*'],
      authentication:{provider:'fixture',assurance:'verified'}}});
  };
  // Separate, trusted test witness. Not a production persistence adapter.
  const receiptAuthority={
    verifyRoot: binding=>binding.receiptRoot===path.join(registry,'memory-vault') && binding.principalId===consumer.id,
    readAnchor: ()=>structuredClone(receiptAnchor),
    readGrantEpoch: ()=>grantEpoch,
    verifyApplication: (_binding,descriptor)=>crypto.createHash('sha256').update(JSON.stringify(descriptor)).digest('hex'),
    advanceAnchor: (_binding,prior,next)=>{
      if (JSON.stringify(receiptAnchor)!==JSON.stringify(prior)) return false;
      receiptAnchor=structuredClone(next);
      return true;
    },
    ...authority,
  };
  return {receiptRoot,...createFactSubscription({reader,receiptRoot,receiptAuthority,grantEpoch,
    resolveReceiptKey:resolveReceiptKey??((id)=>id==='fixture'?keys.publicKey:null),
    ...(!defaultCommit&&{commitReceipt})})};
}
it('redelivers unacknowledged state on restart and remembers a durable signed acknowledgment',async()=>{
  await commit('operation','create');
  const req=request(consumer);
  const first=subscription();
  const a=await first.poll(req);
  expect(a.status).toBe('delivery');
  const restarted=subscription();
  await expect(restarted.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:409});
  expect(await restarted.poll(req)).toEqual(a);
  expect(await restarted.acknowledge(req,a.deliveryId)).toMatchObject({status:'acknowledged'});
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
  expect(await subscription().acknowledge(req,a.deliveryId)).toMatchObject({status:'acknowledged'});
  const journal=path.join(first.receiptRoot,'.events');
  const files=fs.readdirSync(journal).filter(x=>x.endsWith('.jsonl'));
  expect(files).toHaveLength(1);
  const raw=fs.readFileSync(path.join(journal,files[0]),'utf8');
  const events=raw.trim().split('\n').map(JSON.parse);
  expect(events).toHaveLength(1);
  expect(events[0].signature.alg).toBe('ML-DSA-87');
  expect(raw).not.toContain('Original evidence');
  expect(raw).not.toContain('Original fact');
});
it('rejects an obsolete or invented acknowledgment, then delivers correction and retraction',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  await expect(s.acknowledge(req,undefined)).rejects.toMatchObject({status:409});
  const a=await s.poll(req);
  await expect(s.acknowledge(req,'0'.repeat(64))).rejects.toMatchObject({status:409});
  await commit('patch','correct',{patches:{title:'Correction'}});
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:409});
  const b=await s.poll(req);
  expect(b.projection.knowledge.title).toBe('Correction');
  await s.acknowledge(req,b.deliveryId);
  await commit('delete','delete');
  const c=await subscription().poll(req);
  expect(c.projection.status).toBe('retracted');
  expect(c.projection).not.toHaveProperty('knowledge');
  const resumed=subscription();
  expect(await resumed.poll(req)).toEqual(c);
  await resumed.acknowledge(req,c.deliveryId);
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
});
it('does not starve an unchanged fact when unrelated signed events advance the source',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req);
  await commit('operation','other',{path:'facts/other.md'});
  const b=await subscription().poll(req);
  expect(b.deliveryId).toBe(a.deliveryId);
  await expect(s.acknowledge(req,a.deliveryId)).resolves.toMatchObject({status:'acknowledged'});
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
});
it('rejects rollback below an offered checkpoint before first acknowledgment',async()=>{
  await commit('operation','create');
  const log=path.join(vault,'.events',workspaceId+'.jsonl');
  const original=fs.readFileSync(log);
  await commit('operation','other',{path:'facts/other.md'});
  const req=request(consumer), s=subscription();
  const a=await s.poll(req);
  fs.writeFileSync(log,original);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  expect(fs.existsSync(path.join(s.receiptRoot,'.events'))).toBe(false);
});
it('serializes duplicate acknowledgments across reader instances',async()=>{
  await commit('operation','create');
  const req=request(consumer), a=subscription(), b=subscription();
  const first=await a.poll(req), second=await b.poll(req);
  expect(first.deliveryId).toBe(second.deliveryId);
  await expect(Promise.all([a.acknowledge(req,first.deliveryId),b.acknowledge(req,second.deliveryId)])).resolves.toEqual([
    {status:'acknowledged',deliveryId:first.deliveryId},{status:'acknowledged',deliveryId:first.deliveryId}]);
  const journal=path.join(a.receiptRoot,'.events');
  const file=fs.readdirSync(journal).find(x=>x.endsWith('.jsonl'));
  expect(fs.readFileSync(path.join(journal,file),'utf8').trim().split('\n')).toHaveLength(1);
});
it('revokes delivery and ACK after an offer; denies a foreign consumer before reading state',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req);
  const foreign=auth.issueKey('foreign',{scopes,expires_at:'2099-01-01T00:00:00Z'});
  await expect(s.acknowledge(request(foreign),a.deliveryId)).rejects.toMatchObject({status:403});
  auth.revokeKey(issuer.id);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:403});
  await expect(subscription().poll(req)).rejects.toMatchObject({status:403});
  expect(fs.existsSync(path.join(s.receiptRoot,'.events'))).toBe(false);
});
it('fails closed on tampered receipt history and source rollback',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req); await s.acknowledge(req,a.deliveryId);
  const log=path.join(vault,'.events',workspaceId+'.jsonl');
  const original=fs.readFileSync(log);
  const doc=path.join(vault,subject), originalDoc=fs.readFileSync(doc);
  await commit('patch','correct',{patches:{title:'Correction'}});
  const b=await s.poll(req); await s.acknowledge(req,b.deliveryId);
  const correctedLog=fs.readFileSync(log), correctedDoc=fs.readFileSync(doc);
  // Restore the exact previously valid signed prefix and document bytes.
  fs.writeFileSync(doc,originalDoc);
  fs.writeFileSync(log,original);
  expect((await reader.read(req)).knowledge.title).toBe('Original fact');
  await expect(subscription().poll(req)).rejects.toMatchObject({status:503});
  fs.writeFileSync(log,correctedLog);
  fs.writeFileSync(doc,correctedDoc);
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
  const journal=path.join(s.receiptRoot,'.events');
  const file=fs.readdirSync(journal).find(x=>x.endsWith('.jsonl'));
  const receipt=path.join(journal,file);
  fs.writeFileSync(receipt,fs.readFileSync(receipt,'utf8').replace('"version":2','"version":9'));
  await expect(subscription().poll(req)).rejects.toMatchObject({status:503});
});
it('refuses the default receipt writer without required PQ policy',async()=>{
  await commit('operation','create');
  vi.stubEnv('TR_SSSS_PQ_MODE',undefined);
  vi.stubEnv('TR_SSSS_PQ_KEY_REF',undefined);
  vi.stubEnv('TR_SSSS_PQ_PUBLIC_KEY_SHA256',undefined);
  const req=request(consumer), s=subscription({defaultCommit:true});
  const a=await s.poll(req);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  expect(fs.existsSync(path.join(s.receiptRoot,'.events'))).toBe(false);
});

it('requires an enrolled independent witness and a trusted root binding',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  expect(()=>createFactSubscription({reader,receiptRoot:s.receiptRoot,resolveReceiptKey:()=>keys.publicKey})).toThrow();
  await expect(subscription({authority:{readAnchor:()=>undefined}}).poll(req)).rejects.toMatchObject({status:503});
  await expect(subscription({receiptRoot:path.join(root,'unregistered')}).poll(req)).rejects.toMatchObject({status:503});
  await expect(subscription({receiptRoot:vault,authority:{verifyRoot:()=>true}}).poll(req)).rejects.toMatchObject({status:403});
});
it('rejects a valid older receipt prefix and a missing receipt journal even after instance recreation',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req); await s.acknowledge(req,a.deliveryId);
  const journal=path.join(s.receiptRoot,'.events');
  const file=path.join(journal,fs.readdirSync(journal).find(x=>x.endsWith('.jsonl')));
  const first=fs.readFileSync(file);
  await commit('patch','correct',{patches:{title:'New fact'}});
  const b=await s.poll(req); await s.acknowledge(req,b.deliveryId);
  const second=fs.readFileSync(file);
  fs.writeFileSync(file,first);
  await expect(subscription().poll(req)).rejects.toMatchObject({status:503});
  fs.writeFileSync(file,second);
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
  fs.renameSync(journal,journal+'-missing');
  await expect(subscription().poll(req)).rejects.toMatchObject({status:503});
});
it('refuses success and further delivery if receipt committed but independent witness advance failed',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription({authority:{advanceAnchor:()=>false}});
  const a=await s.poll(req);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  expect(receiptAnchor).toBeNull();
  expect(fs.existsSync(path.join(s.receiptRoot,'.events'))).toBe(true);
  await expect(subscription().poll(req)).rejects.toMatchObject({status:503});
});
it('rechecks source freshness and authority even for duplicate ACKs',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req); await s.acknowledge(req,a.deliveryId);
  const log=path.join(vault,'.events',workspaceId+'.jsonl');
  await commit('patch','correct',{patches:{title:'New fact'}});
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:409});
  const b=await s.poll(req); await s.acknowledge(req,b.deliveryId);
  fs.renameSync(log,log+'-missing');
  await expect(subscription().acknowledge(req,b.deliveryId)).rejects.toMatchObject({status:503});
  auth.revokeKey(consumer.id);
  await expect(subscription().acknowledge(req,b.deliveryId)).rejects.toMatchObject({status:403});
});
it('revalidates the receipt root when authority changes during a subscription lifetime',async()=>{
  await commit('operation','create');
  const req=request(consumer);
  let allowed=true;
  const s=subscription({authority:{verifyRoot:()=>allowed}});
  const a=await s.poll(req);
  allowed=false;
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  expect(receiptAnchor).toBeNull();
});

it('requires application proof before ACK and for caught-up state',async()=>{
  await commit('operation','create');
  const req=request(consumer);
  let applied=false;
  const s=subscription({authority:{verifyApplication:()=>applied?'b'.repeat(64):null}});
  const a=await s.poll(req);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  expect(receiptAnchor).toBeNull();
  expect(fs.existsSync(path.join(s.receiptRoot,'.events'))).toBe(false);
  applied=true;
  expect(await s.acknowledge(req,a.deliveryId)).toMatchObject({status:'acknowledged'});
  applied=false;
  await expect(s.poll(req)).rejects.toMatchObject({status:503});
});
it('fences an existing subscription when the owner grant generation changes',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const a=await s.poll(req);
  grantEpoch='c'.repeat(64);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:403});
  await expect(s.poll(req)).rejects.toMatchObject({status:403});
});
it('recovers a single durable journal extension only with matching application proof',async()=>{
  await commit('operation','create');
  const req=request(consumer);
  const s=subscription({authority:{advanceAnchor:()=>false}});
  const a=await s.poll(req);
  await expect(s.acknowledge(req,a.deliveryId)).rejects.toMatchObject({status:503});
  await expect(subscription({authority:{verifyApplication:()=>null}}).recover(req)).rejects.toMatchObject({status:503});
  await expect(subscription({authority:{verifyApplication:()=>'d'.repeat(64)}}).recover(req)).rejects.toMatchObject({status:503});
  expect(receiptAnchor).toBeNull();
  expect(await subscription().recover(req)).toEqual({status:'recovered'});
  expect(await subscription().poll(req)).toEqual({status:'caught-up'});
  expect(await subscription().recover(req)).toEqual({status:'consistent'});
});

it('uses native signed replica witness and recovers after a real process crash',async()=>{
  await commit('operation','create');
  const req=request(consumer);
  const receiptRoot=path.join(registry,'memory-vault'),witnessRoot=path.join(root,'witness'),applicationRoot=path.join(root,'application');
  for (const dir of [receiptRoot,witnessRoot,applicationRoot]) fs.mkdirSync(dir,{recursive:true});
  const resolveReceiptKey=id=>id==='fixture'?keys.publicKey:null;
  const makeAuthority=()=>createReplicaReceiptAuthority({receiptRoot,witnessRoot,principalId:consumer.id,grantEpoch,resolveReceiptKey,
    verifyEnrollment: binding=>binding.receiptRoot===receiptRoot && binding.witnessRoot===witnessRoot && binding.principalId===consumer.id,
    readGrantEpoch:()=>grantEpoch,
    verifyApplication:async (_binding,descriptor)=>{
      const batch=await exportEventBatch(new JsonlEventStore(path.join(applicationRoot,'.events'),{createRoot:false}),{
        workspaceId:'sm-app-fixture',limit:2,resolveKey:postQuantumEventResolver(resolveReceiptKey)});
      const event=batch.events.find(e=>JSON.stringify(e.payload)===JSON.stringify(descriptor));
      return event && crypto.createHash('sha256').update(JSON.stringify(event)).digest('hex');
    }});
  const a=await subscription({authority:makeAuthority()}).poll(req);
  // A fixture consumer commits its application receipt using the native signed engine.
  const descriptor={deliveryId:a.deliveryId,eventId:a.projection.eventId,status:a.projection.status,revision:a.projection.revision,grantEpoch};
  const applied=await engine.processOperation({type:'event',workspace_id:'sm-app-fixture',path:'events/applied.json',
    idempotency_key:a.deliveryId,content:JSON.stringify(descriptor)},applicationRoot,{principal:{
    id:'fixture-consumer',kind:'service',workspaceIds:['sm-app-fixture'],capabilities:['*:*'],
    authentication:{provider:'fixture',assurance:'verified'}}});
  expect(applied.success).toBe(true);
  const child=spawnSync(process.execPath,[fileURLToPath(new URL('../../fixtures/semantic-mesh-crash-worker.mjs',import.meta.url))],{
    input:JSON.stringify({root,sourceId,workspaceId,subject,principalId:consumer.id,token:consumer.token,grantEpoch,deliveryId:a.deliveryId,
      publicPem:keys.publicKey.export({type:'spki',format:'pem'}),privatePem:keys.privateKey.export({type:'pkcs8',format:'pem'})}),
    encoding:'utf8',timeout:20000,env:{...process.env,AGENT_DIR:root,_TR_TEST_AGENT_DIR:root}
  });
  expect(child.signal,child.stderr).toBe('SIGKILL');
  expect(fs.readdirSync(witnessRoot).filter(x=>x.endsWith('.jsonl'))).toHaveLength(0);
  const restarted=subscription({authority:makeAuthority()});
  await expect(restarted.poll(req)).rejects.toMatchObject({status:503});
  expect(await restarted.recover(req)).toEqual({status:'recovered'});
  expect(await subscription({authority:makeAuthority()}).poll(req)).toEqual({status:'caught-up'});
  const journal=path.join(receiptRoot,'.events');
  const file=fs.readdirSync(journal).find(x=>x.endsWith('.jsonl'));
  const witness=fs.readdirSync(witnessRoot).find(x=>x.endsWith('.jsonl'));
  expect(fs.readFileSync(path.join(witnessRoot,witness))).toEqual(fs.readFileSync(path.join(journal,file)));
  fs.renameSync(journal,journal+'-lost');
  await expect(subscription({authority:makeAuthority()}).poll(req)).rejects.toMatchObject({status:503});
},30000);

it('delivers unchanged facts across multiple signed pages and then a correction',async()=>{
  await commit('operation','create');
  const req=request(consumer), s=subscription();
  const before=await s.poll(req);
  const store=new JsonlEventStore(path.join(vault,'.events'),{
    signing:{keyId:'fixture',privateKey:keys.privateKey},requirePostQuantum:true});
  for(let i=0;i<260;i++) await store.append(createCanonicalEvent({
    event_id:'unrelated-'+i,workspace_id:workspaceId,action:'event',subject:'events/other',
    operation_id:'other-op-'+i,idempotency_key:'other-key-'+i,principal:{id:'fixture',kind:'system'},
    timestamp:'2026-01-01T00:00:00Z',payload:{ordinal:i}}));
  expect((await s.poll(req)).deliveryId).toBe(before.deliveryId);
  await expect(s.acknowledge(req,before.deliveryId)).resolves.toMatchObject({status:'acknowledged'});
  await commit('patch','multi-page-correct',{patches:{title:'After multiple pages'}});
  const next=await s.poll(req);
  expect(next.deliveryId).not.toBe(before.deliveryId);
  expect(next.projection.knowledge.title).toBe('After multiple pages');
  await s.acknowledge(req,next.deliveryId);
  expect(await s.poll(req)).toEqual({status:'caught-up'});
},30000);
