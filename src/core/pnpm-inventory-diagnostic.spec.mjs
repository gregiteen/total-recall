// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {preparePnpmWorkspaceStage} from './staged-pnpm-dependencies.mjs';
import {packageManagerSpawnSync} from './pnpm-launcher.mjs';
import {updateDiskPressure} from './update-disk-pressure.mjs';
import {DatabaseSync} from 'node:sqlite';
import YAML from 'yaml';
import {dependencyStorageStatus,dependencyStorageMutationOwner,assertDependencyStoreIdle} from './dependency-storage.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';

// Opt-in inventory coverage. Index presence is not proof of content presence,
// byte integrity, or expanded size. A separate explicit env opt-in permits
// one lock-bound cache repair; the default diagnostic never writes the store.
it.skipIf(!process.env.TR_PNPM_INVENTORY_ROOT)('reports lock package coverage and optionally repairs one exact missing cache entry',()=>{
  const root=fs.realpathSync(process.env.TR_PNPM_INVENTORY_ROOT);
  const storage=dependencyStorageStatus();
  expect(storage.configured).toBe(true);
  const locks=[];
  const acquire=owner=>{
    const file=brainUpdateLockPath(owner),fd=acquireBrainUpdateLock(file,{waitMs:0});
    locks.push({file,fd});
  };
  let db,prepared;
  try{
    acquire(root);
    const owner=dependencyStorageMutationOwner({cwd:root});
    expect(owner).toBeTruthy();
    acquire(owner);assertDependencyStoreIdle(owner);
    const bytes=fs.readFileSync(path.join(root,'pnpm-lock.yaml'));
    const documents=YAML.parseAllDocuments(bytes.toString());
    expect(documents.every(doc=>!doc.errors.length)).toBe(true);
    const graphs=documents.map(doc=>doc.toJS()).filter(doc=>doc?.importers?.['.']&&doc.packages&&doc.snapshots);
    const projects=graphs.filter(doc=>!Object.hasOwn(doc.importers['.'],'packageManagerDependencies')&&!Object.hasOwn(doc.importers['.'],'configDependencies'));
    expect(projects).toHaveLength(1);
    const graph=projects[0];
    const dbPath=path.join(path.dirname(path.dirname(owner)),'index.db');
    db=new DatabaseSync(dbPath,{readOnly:true});
    const entries=new Set(db.prepare('select key from package_index').all().map(row=>row.key));
    const aliases=new Map(db.prepare('select key,target from package_index_alias').all().map(row=>[row.key,row.target]));
    const counts={direct:0,alias:0,missing:0,unclassified:0,platformExcluded:0};
    const missing=[];
    const excluded=(rule,value)=>Array.isArray(rule)&&(rule.includes('!'+value)||(!rule.includes(value)&&!rule.includes('any')&&rule.some(x=>!x.startsWith('!'))));
    for(const [id,info] of Object.entries(graph.packages)){
      if(excluded(info.os,process.platform)||excluded(info.cpu,process.arch)){
        counts.platformExcluded++;continue;
      }
      const integrity=info.resolution?.integrity;
      if(typeof integrity!=='string'||!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity)){
        counts.unclassified++;continue;
      }
      const key=integrity+'\t'+id;
      if(entries.has(key)){counts.direct++;continue;}
      const seen=new Set([key]);let next=aliases.get(key);
      while(next&&!seen.has(next)&&!entries.has(next)){seen.add(next);next=aliases.get(next);}
      if(next&&entries.has(next)){counts.alias++;continue;}
      counts.missing++;if(missing.length<15)missing.push(id);
    }
    console.log('PNPM_LOCK_INVENTORY '+JSON.stringify({lockSha256:createHash('sha256').update(bytes).digest('hex'),importers:Object.keys(graph.importers).length,packages:Object.keys(graph.packages).length,snapshots:Object.keys(graph.snapshots).length,storeIndexRows:entries.size,...counts,missingExamples:missing,capacityCertified:false}));
    // Explicit one-package cache repair, never on an ordinary diagnostic run.
    const requested=process.env.TR_PNPM_REPAIR_EXACT_PACKAGE;
    if(requested){
      expect(counts.missing).toBe(1);
      expect(missing).toEqual([requested]);
      expect(requested).toMatch(/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+@\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/);
      expect(updateDiskPressure(root,{operation:'pnpm-external-stage'})).toBe(null);
      db.close();db=null;
      assertDependencyStoreIdle(owner);
      prepared=preparePnpmWorkspaceStage(root,{stageParent:storage.root});
      const metadata=spawnSync('npm',['view',requested,'dist.integrity','dist.unpackedSize','--json'],{cwd:prepared.stage,encoding:'utf8',timeout:15000,maxBuffer:65536});
      expect(metadata.status).toBe(0);
      const decoded=JSON.parse(metadata.stdout);
      const record=Array.isArray(decoded)?decoded[0]:decoded;
      const integrity=graph.packages[requested].resolution.integrity;
      expect(record['dist.integrity']).toBe(integrity);
      expect(record['dist.unpackedSize']).toBeGreaterThan(0);
      expect(record['dist.unpackedSize']).toBeLessThan(256*1024**2);
      prepared.checkInputs();
      const started=Date.now();
      const result=packageManagerSpawnSync('pnpm',['--store-dir',storage.pnpm,'store','add',requested],{cwd:prepared.stage,encoding:'utf8',timeout:90000,maxBuffer:262144,env:{...process.env,CI:'true'}});
      console.log('PNPM_STORE_REPAIR '+JSON.stringify({requested,elapsedMs:Date.now()-started,status:result.status,error:result.error?.code??null,signal:result.signal,unpackedSize:record['dist.unpackedSize'],diagnostic:(result.stderr||result.stdout||'').slice(-600)}));
      prepared.markInstallerComplete();
      expect(result.status).toBe(0);
      db=new DatabaseSync(dbPath,{readOnly:true});
      expect(db.prepare('select 1 as present from package_index where key=?').get(integrity+'\t'+requested)?.present).toBe(1);
      prepared.checkInputs();prepared.checkCandidateInputs();
    }
    expect(fs.readFileSync(path.join(root,'pnpm-lock.yaml')).equals(bytes)).toBe(true);
  }finally{
    db?.close();
    try{prepared?.dispose();}
    finally{for(const {file,fd} of locks.reverse()){fs.closeSync(fd);fs.unlinkSync(file);}}
  }
},120000);
