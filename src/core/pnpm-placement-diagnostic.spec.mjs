// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {dependencyStorageStatus} from './dependency-storage.mjs';
import {packageManagerSpawnSync} from './pnpm-launcher.mjs';

// Bounded synthetic package content, private stores only. No network, no
// lifecycle scripts, no shared store writes, no publication.
it.skipIf(process.env.TR_PNPM_PLACEMENT_DIAGNOSTIC!=='1')('compares identical native package placement across volumes',()=>{
  const storage=dependencyStorageStatus();
  expect(storage.configured).toBe(true);
  const localParent=fs.realpathSync(os.tmpdir());
  const free=dir=>{const s=fs.statfsSync(dir);return s.bavail*s.bsize;};
  expect(free(localParent)).toBeGreaterThan(11*1024**3);
  expect(free(storage.root)).toBeGreaterThan(40*1024**3);
  const local=fs.mkdtempSync(path.join(localParent,'tr-pnpm-place-'));
  let external;
  try{
    external=fs.mkdtempSync(path.join(storage.root,'tr-pnpm-place-'));
    expect(fs.statSync(local).dev).not.toBe(fs.statSync(external).dev);
    const packageRoot=path.join(local,'payload','package');
    fs.mkdirSync(packageRoot,{recursive:true});
    const files=1024;
    const write=(f,value)=>fs.writeFileSync(f,value);
    write(path.join(packageRoot,'package.json'),JSON.stringify({name:'tr-placement-payload',version:'1.0.0'}));
    for(let i=0;i<files;i++){
      const dir=path.join(packageRoot,'data',String(i%32));
      fs.mkdirSync(dir,{recursive:true});
      write(path.join(dir,i+'.txt'),(String(i)+':'+createHash('sha256').update(String(i)).digest('hex')).repeat(8));
    }
    const tarball=path.join(local,'payload.tgz');
    const archive=spawnSync('tar',['-czf',tarball,'-C',path.dirname(packageRoot),'package'],{timeout:10000});
    expect(archive.status).toBe(0);
    const manifest=JSON.stringify({name:'tr-placement-fixture',private:true,packageManager:'pnpm@12.29.0',dependencies:{'tr-placement-payload':'file:./payload.tgz'}});
    const config='packages:\n  - apps/*\nvirtualStoreType: project\n';
    function make(dir){
      fs.mkdirSync(path.join(dir,'apps','a'),{recursive:true});
      write(path.join(dir,'package.json'),manifest);
      write(path.join(dir,'pnpm-workspace.yaml'),config);
      write(path.join(dir,'apps','a','package.json'),JSON.stringify({name:'a',private:true,dependencies:{'tr-placement-payload':'file:../../payload.tgz'}}));
      fs.copyFileSync(tarball,path.join(dir,'payload.tgz'));
    }
    const execute=(dir,store,options)=>{
      const start=performance.now();
      const result=packageManagerSpawnSync('pnpm',['--store-dir',store,'install','--offline','--ignore-scripts','--reporter','append-only',...options],{
        cwd:dir,encoding:'utf8',timeout:20000,maxBuffer:65536,env:{...process.env,CI:'true'}
      });
      const receipt={ms:Math.round(performance.now()-start),status:result.status,signal:result.signal,error:result.error?.code??null};
      if(result.status!==0)receipt.diagnostic=(result.stderr||result.stdout||'').slice(-700);
      return receipt;
    };
    const localStore=path.join(local,'store'),externalStore=path.join(external,'store');
    const seed=path.join(local,'seed');make(seed);
    const seedResult=execute(seed,localStore,['--no-frozen-lockfile']);
    console.log('PNPM_PLACEMENT_SEED '+JSON.stringify(seedResult));
    expect(seedResult.status).toBe(0);
    const lock=fs.readFileSync(path.join(seed,'pnpm-lock.yaml'));
    const digest=createHash('sha256').update(lock).digest('hex');
    const extSeed=path.join(external,'seed');make(extSeed);
    fs.writeFileSync(path.join(extSeed,'pnpm-lock.yaml'),lock);
    const externalSeed=execute(extSeed,externalStore,['--frozen-lockfile']);
    console.log('PNPM_PLACEMENT_EXTERNAL_SEED '+JSON.stringify(externalSeed));
    expect(externalSeed.status).toBe(0);
    for(const [label,parent,store] of [['internal/internal',local,localStore],['external/external',external,externalStore],['internal/external',local,externalStore]]){
      const dir=path.join(parent,'case-'+label.replace('/','-'));make(dir);
      fs.writeFileSync(path.join(dir,'pnpm-lock.yaml'),lock);
      const installed=execute(dir,store,['--frozen-lockfile','--frozen-store']);
      let linkedFiles=0,metadataMs=null;
      if(installed.status===0){
        const dep=path.join(dir,'node_modules','tr-placement-payload','data');
        const start=performance.now();
        for(let i=0;i<files;i++){if(fs.statSync(path.join(dep,String(i%32),i+'.txt')).isFile())linkedFiles++;}
        metadataMs=Math.round(performance.now()-start);
      }
      console.log('PNPM_PLACEMENT '+JSON.stringify({label,files,archiveBytes:fs.statSync(tarball).size,lockSha256:digest,installed,linkedFiles,metadataMs}));
      expect(installed.status).toBe(0);
      expect(linkedFiles).toBe(files);
      expect(fs.readFileSync(path.join(dir,'pnpm-lock.yaml')).equals(lock)).toBe(true);
    }
  }finally{
    if(external)fs.rmSync(external,{recursive:true,force:true});
    fs.rmSync(local,{recursive:true,force:true});
  }
},120000);
