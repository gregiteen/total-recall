// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {performance} from 'node:perf_hooks';
import {dependencyStorageStatus,dependencyStorageMutationOwner,assertDependencyStoreIdle} from './dependency-storage.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';

// Explicit opt-in, bounded and read-only against the native store. The
// disposable snapshot is never installed into or substituted for the store.
it.skipIf(process.env.TR_PNPM_INDEX_DIAGNOSTIC!=='1')('compares native index integrity and read latency across volumes',()=>{
  const storage=dependencyStorageStatus();
  expect(storage.configured).toBe(true);
  const owner=dependencyStorageMutationOwner();
  expect(owner).toBeTruthy();
  const lock=brainUpdateLockPath(owner),fd=acquireBrainUpdateLock(lock,{waitMs:0});
  let scratch;
  try {
    assertDependencyStoreIdle(owner);
    const index=path.join(path.dirname(path.dirname(owner)),'index.db');
    const info=fs.lstatSync(index);
    expect(info.isFile()&&!info.isSymbolicLink()).toBe(true);
    expect(info.size).toBeLessThan(128*1024*1024);
    const wal=fs.lstatSync(index+'-wal',{throwIfNoEntry:false});
    expect(wal?.size??0).toBeLessThan(128*1024*1024);
    const free=fs.statfsSync(os.tmpdir());
    expect(free.bavail*free.bsize).toBeGreaterThan(11*1024**3);
    scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tr-pnpm-index-probe-'));
    expect(fs.statSync(scratch).dev).not.toBe(info.dev);
    const snapshot=path.join(scratch,'index.db');
    const query=(db,sql)=>{
      const start=performance.now();
      const r=spawnSync('sqlite3',['-readonly','-batch','-bail',db,sql],{encoding:'utf8',timeout:12000,maxBuffer:65536});
      return {ms:Math.round(performance.now()-start),status:r.status,error:r.error?.code??null,signal:r.signal,output:r.stdout?.trim().slice(0,300),stderr:r.stderr?.trim().slice(0,300)};
    };
    const scan=file=>{
      const start=performance.now(),buffer=Buffer.alloc(4096),handle=fs.openSync(file,'r');
      let bytes=0;
      try{
        const size=fs.fstatSync(handle).size;
        for(let i=0;i<256;i++){
          const offset=Math.floor((i*7919%65521)/65521*Math.max(0,size-buffer.length)/4096)*4096;
          bytes+=fs.readSync(handle,buffer,0,buffer.length,offset);
        }
      }finally{fs.closeSync(handle);}
      return {ms:Math.round(performance.now()-start),bytes};
    };
    const externalRead=scan(index);
    const externalCheck=query(index,'PRAGMA query_only=ON; PRAGMA quick_check(1);');
    console.log('PNPM_INDEX_EXTERNAL '+JSON.stringify({bytes:info.size,walBytes:wal?.size??0,externalRead,externalCheck}));
    const backup=query(index,".backup '"+snapshot.replaceAll("'","''")+"'");
    console.log('PNPM_INDEX_BACKUP '+JSON.stringify(backup));
    if(backup.status!==0)return;
    const internalRead=scan(snapshot);
    // SQLite backup preserves WAL mode; immutable is appropriate only for the
    // isolated snapshot with no live writers, never for the native store.
    const internalCheck=query(new URL('file://'+snapshot).href+'?immutable=1','PRAGMA quick_check(1);');
    const externalRepeat=query(index,'PRAGMA query_only=ON; PRAGMA quick_check(1);');
    console.log('PNPM_INDEX_COMPARE '+JSON.stringify({internalRead,internalCheck,externalRepeat,snapshotBytes:fs.statSync(snapshot).size}));
    assertDependencyStoreIdle(owner);
  }finally{
    try{if(scratch)fs.rmSync(scratch,{recursive:true,force:true});}
    finally{fs.closeSync(fd);fs.unlinkSync(lock);}
  }
},65000);
