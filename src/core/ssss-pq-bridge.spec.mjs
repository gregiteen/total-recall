import { it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as events from '@ssss/cli/events';
import { processViaPackageKernel } from './ssss-kernel-bridge.mjs';
const { fixture } = vi.hoisted(()=>({ fixture: {} }));
vi.mock('./plugin-runtime.mjs',()=>({loadPluginModule:async (_id,name)=>name==='host-secrets-store'?{hostSecretsBrainDir:()=>'/fixture'}:{getSecret:async()=>({found:true,value:fixture.pem})}}));
it('real bridge refuses obsolete SSSS or writes and verifies a PQ-signed event on a capable package',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tr-pq-bridge-'));
  const keys=crypto.generateKeyPairSync('ml-dsa-87');
  fixture.pem=keys.privateKey.export({type:'pkcs8',format:'pem'});
  const pin='sha256:'+crypto.createHash('sha256').update(keys.publicKey.export({type:'spki',format:'der'})).digest('hex');
  vi.stubEnv('TR_SSSS_PQ_MODE','required'); vi.stubEnv('TR_SSSS_PQ_KEY_REF','fixture'); vi.stubEnv('TR_SSSS_PQ_PUBLIC_KEY_SHA256',pin);
  const env={type:'event',workspace_id:'default',idempotency_key:'pq-bridge-test',path:'events/test.json',content:'{"ok":true}',actor:{role:'system'}};
  try {
    if(!Object.hasOwn(events,'postQuantumEventResolver')){
      await expect(processViaPackageKernel(env,root,{agentRole:'system'})).rejects.toThrow('does not support strict post-quantum');
      expect(fs.existsSync(path.join(root,'.events'))).toBe(false);
    } else {
      const result=await processViaPackageKernel(env,root,{agentRole:'system'});
      expect(result.success).toBe(true);
      const store=new events.JsonlEventStore(path.join(root,'.events'));
      const report=await store.verify({workspaceId:'default',resolveKey:events.postQuantumEventResolver(id=>id===pin?keys.publicKey:null)});
      expect(report.ok).toBe(true);expect(report.signatures_verified).toBe(1);
    }
  } finally { vi.unstubAllEnvs(); delete fixture.pem; fs.rmSync(root,{recursive:true,force:true}); }
});
