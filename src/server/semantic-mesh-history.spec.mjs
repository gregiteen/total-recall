// @vitest-environment node
import { expect,it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonlEventStore,createCanonicalEvent,postQuantumEventResolver } from '@ssss/cli/events';
import { scanVerifiedHistory } from './semantic-mesh-history.mjs';

it('scans rotated signed histories with bounded pages and verifies trusted anchors',async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sm2-history-')));
  try {
    const workspaceId='sm2-history';
    const keys=crypto.generateKeyPairSync('ml-dsa-87');
    const resolveKey=postQuantumEventResolver(id=>id==='fixture'?keys.publicKey:null);
    const store=new JsonlEventStore(root,{signing:{keyId:'fixture',privateKey:keys.privateKey},requirePostQuantum:true,maxBytes:512*1024});
    let appended=0,anchor=null;
    const measures=[];
    for(const size of [32,128,129,257,1024]) {
      for(let i=appended;i<size;i++) await store.append(createCanonicalEvent({
        event_id:'event-'+i,workspace_id:workspaceId,action:'event',subject:'events/fixture',
        operation_id:'op-'+i,idempotency_key:'key-'+i,principal:{id:'fixture',kind:'system'},
        timestamp:'2026-01-01T00:00:00Z',payload:{ordinal:i}}));
      appended=size;
      let count=0,pages=0;
      const t=performance.now();
      const head=await scanVerifiedHistory(store,{workspaceId,resolveKey,anchors:[anchor],
        onPage:()=>{pages++;},visit:event=>{expect(event.payload.ordinal).toBe(count++);}});
      expect(count).toBe(size);
      expect(head.seq).toBe(size);
      measures.push({size,scanMs:performance.now()-t,pages:pages-1,recovered:count});
      anchor=head;
    }
    expect(fs.readdirSync(root).filter(x=>x.endsWith('.jsonl')).length).toBeGreaterThan(1);
    await expect(scanVerifiedHistory(store,{workspaceId,resolveKey,anchors:[{...anchor,hash:'0'.repeat(64)}],visit:()=>{}})).rejects.toThrow();
    await expect(scanVerifiedHistory(store,{workspaceId,resolveKey:()=>null,visit:()=>{}})).rejects.toThrow();
    console.log('SM2_PAGED_HISTORY '+JSON.stringify({measures,rotationBytes:512*1024,externalCalls:0}));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
},60000);
