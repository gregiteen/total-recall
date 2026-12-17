import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginStateStore, executePluginState } from './plugin-state-store.mjs';
import { pluginDocumentOperation, executePluginDocument } from './plugin-document-store.mjs';
import { importRemoteBundle } from './remote-vault-sync.mjs';
import { importPluginSource } from './plugin-import.mjs';
it('strict policy denies unconverted direct paths before any canonical write or stripped-env worker spawn',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'tr-pq-direct-'));
 vi.stubEnv('TR_SSSS_PQ_MODE','required');vi.stubEnv('TR_SSSS_PQ_KEY_REF','fixture');vi.stubEnv('TR_SSSS_PQ_PUBLIC_KEY_SHA256','sha256:'+'a'.repeat(64));
 const file=path.join(root,'state');
 try {
  const store=new PluginStateStore(file,'auth');
  expect(()=>store.write({test:1})).toThrow(/strict post-quantum/);
  expect(()=>store.append({test:1})).toThrow(/strict post-quantum/);
  await expect(store.appendAsync({test:1})).rejects.toThrow(/strict post-quantum/);
  await expect(executePluginState({file,plugin:'auth',action:'append',value:{test:1}})).rejects.toThrow(/strict post-quantum/);
  expect(()=>pluginDocumentOperation({}, {plugin:'demo',vaultRoot:root,extension:{}})).toThrow(/strict post-quantum/);
  if (!Object.hasOwn(await import('@ssss/cli/events'),'postQuantumEventResolver')) {
    await expect(executePluginDocument({plugin:'demo',vaultRoot:path.join(root,'doc'),extension:{registry:'demo'},envelope:{}})).rejects.toThrow(/does not support strict post-quantum/);
  }
  await expect(importRemoteBundle({files:[]},root,'registry')).rejects.toThrow(/strict post-quantum/);
  await expect(importPluginSource({}, {output:path.join(root,'import')})).rejects.toThrow(/strict post-quantum/);
  expect(fs.readdirSync(root)).toEqual([]);
 } finally {vi.unstubAllEnvs();fs.rmSync(root,{recursive:true,force:true});}
});
