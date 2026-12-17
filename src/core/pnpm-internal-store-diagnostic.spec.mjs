// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import YAML from 'yaml';
import {preparePnpmWorkspaceStage} from './staged-pnpm-dependencies.mjs';
import {packageManagerSpawnSync} from './pnpm-launcher.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';

const GiB=1024**3;
it.skipIf(process.platform!=='darwin'||!process.env.TR_PNPM_INTERNAL_PROBE_ROOT||!process.env.TR_PNPM_INTERNAL_PROBE_PACKAGE)('compares exact locked native fetch or frozen graph in a capacity-capped internal image',async()=>{
  const root=fs.realpathSync(process.env.TR_PNPM_INTERNAL_PROBE_ROOT);
  const requested=process.env.TR_PNPM_INTERNAL_PROBE_PACKAGE;
  expect(requested).toMatch(/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+@\d+\.\d+\.\d+$/);
  // Full graph is explicit opt-in and has its own capacity ceiling.
  const full=process.env.TR_PNPM_INTERNAL_FULL_GRAPH==='1';
  const limitGiB=full?12:2;
  const parent=fs.realpathSync(os.tmpdir());
  const free=fs.statfsSync(parent);
  expect(free.bavail*free.bsize).toBeGreaterThan((11+limitGiB)*GiB);
  expect(fs.statSync(parent).dev).toBe(fs.statSync(root).dev);
  const lock=brainUpdateLockPath(root),fd=acquireBrainUpdateLock(lock,{waitMs:0});
  let scratch,mount,prepared,db,attached=false,retain=false;
  const command=(cmd,args,options={})=>spawnSync(cmd,args,{encoding:'utf8',timeout:20000,maxBuffer:65536,...options});
  const receipt=(result,start)=>({status:result.status,signal:result.signal,error:result.error?.code??null,ms:Date.now()-start});
  try{
    const lockBytes=fs.readFileSync(path.join(root,'pnpm-lock.yaml'));
    const docs=YAML.parseAllDocuments(lockBytes.toString());
    expect(docs.every(doc=>!doc.errors.length)).toBe(true);
    const graphs=docs.map(doc=>doc.toJS()).filter(doc=>doc?.importers?.['.']&&doc.packages&&!Object.hasOwn(doc.importers['.'],'packageManagerDependencies')&&!Object.hasOwn(doc.importers['.'],'configDependencies'));
    expect(graphs).toHaveLength(1);
    const integrity=graphs[0].packages[requested]?.resolution?.integrity;
    expect(integrity).toMatch(/^sha512-/);
    scratch=fs.mkdtempSync(path.join(parent,'tr-pnpm-internal-probe-'));
    mount=path.join(scratch,'mount');fs.mkdirSync(mount);
    const image=path.join(scratch,'bounded.sparseimage');
    const imageStart=Date.now();
    const created=command('hdiutil',['create','-size',limitGiB+'g','-fs','APFS','-volname','TR-Pnpm-Probe','-type','SPARSE','-nospotlight',image]);
    console.log('PNPM_INTERNAL_IMAGE '+JSON.stringify(receipt(created,imageStart)));
    expect(created.status,created.stderr).toBe(0);
    const mounted=command('hdiutil',['attach',image,'-mountpoint',mount,'-noautoopen']);
    attached=fs.statSync(mount).dev!==fs.statSync(scratch).dev;
    expect(mounted.status,mounted.stderr).toBe(0);
    expect(attached).toBe(true);
    const capacity=fs.statfsSync(mount);
    expect(capacity.blocks*capacity.bsize).toBeLessThanOrEqual(limitGiB*GiB);
    const store=path.join(mount,'store'),cache=path.join(mount,'cache'),state=path.join(mount,'state');
    const tmp=path.join(mount,'tmp');fs.mkdirSync(tmp);
    const env={...process.env,CI:'true',TMPDIR:tmp,PNPM_CONFIG_CACHE_DIR:cache,PNPM_CONFIG_STATE_DIR:state,npm_config_cache:path.join(mount,'npm-cache')};
    prepared=preparePnpmWorkspaceStage(root,{stageParent:fs.realpathSync(mount)});
    const meta=command('npm',['view',requested,'dist.integrity','dist.unpackedSize','--json'],{cwd:prepared.stage,env});
    expect(meta.status,meta.stderr).toBe(0);
    const parsed=JSON.parse(meta.stdout),record=Array.isArray(parsed)?parsed[0]:parsed;
    expect(record['dist.integrity']).toBe(integrity);
    expect(record['dist.unpackedSize']).toBeLessThan(256*1024**2);
    const start=Date.now();
    const result=packageManagerSpawnSync('pnpm',['--store-dir',store,'--state-dir',state,'store','add',requested,'--reporter','append-only'],{cwd:prepared.stage,env,encoding:'utf8',timeout:90000,killSignal:'SIGKILL',maxBuffer:262144});
    prepared.markInstallerComplete();
    const summary={...receipt(result,start),requested,capacityBytes:capacity.blocks*capacity.bsize,unpackedBytes:record['dist.unpackedSize'],outputBytes:(result.stdout?.length??0)+(result.stderr?.length??0),errorCodes:[...new Set((result.stdout+' '+result.stderr).match(/\b(?:ERR_PNPM_[A-Z0-9_]+|ENOSPC|ETIMEDOUT|EACCES)\b/g)??[])]};
    let indexed=false;
    const index=path.join(store,'v11','index.db');
    if(fs.existsSync(index)){
      db=new DatabaseSync(index,{readOnly:true});
      indexed=db.prepare('select 1 as present from package_index where key=?').get(integrity+'\t'+requested)?.present===1;
    }
    console.log('PNPM_INTERNAL_FETCH '+JSON.stringify({...summary,indexed}));
    expect(fs.readFileSync(path.join(root,'pnpm-lock.yaml')).equals(lockBytes)).toBe(true);
    prepared.checkInputs();prepared.checkCandidateInputs();
    expect(result.status).toBe(0);expect(indexed).toBe(true);
  }finally{
    try{
      db?.close();
      prepared?.dispose();
      if(attached){
        const detached=command('hdiutil',['detach',mount]);
        if(detached.status!==0){retain=true;throw new Error('Owned image detach failed; retained '+scratch);}
      }
    }catch(error){retain=true;throw error;}
    finally{
      if(scratch&&!retain)fs.rmSync(scratch,{recursive:true,force:true});
      fs.closeSync(fd);fs.unlinkSync(lock);
    }
  }
},210000);
