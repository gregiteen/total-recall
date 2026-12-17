// @vitest-environment node
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {ensureDependencies,pnpmProjectTreeMatchesLock} from './ensure-dependencies.mjs';
import {hasPnpmPromotion} from './pnpm-promotion.mjs';
import {brainUpdateLockPath} from './brain-update-lock.mjs';

describe('frozen pnpm preflight recovery',()=>{
  let parent,root,run,store;
  const file=rel=>path.join(root,rel);
  const write=(rel,bytes,base=root)=>{
    const target=path.join(base,rel);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.writeFileSync(target,typeof bytes==='string'?bytes:JSON.stringify(bytes));
  };
  const read=rel=>fs.readFileSync(file(rel),'utf8');
  const manifest={name:'fixture',packageManager:'pnpm@12.29.0',dependencies:{a:'workspace:*'}};
  const lock='lockfileVersion: "9.0"\nimporters:\n  .:\n    dependencies:\n      a:\n        specifier: workspace:*\n        version: link:apps/a\n  apps/a:\n    dependencies:\n      b:\n        specifier: workspace:*\n        version: link:../b\n  apps/b: {}\n';
  const native=(cwd,args,{offline=true}={})=>spawnSync('pnpm',[...(args.includes('--store-dir')?[]:['--store-dir',store]),...args,...(offline?['--offline']:[])],{
    cwd,encoding:'utf8',timeout:30000,env:{...process.env,CI:'true'}
  });
  const check=options=>ensureDependencies(root,{run,diskPressure:()=>null,...options});
  beforeEach(()=>{
    parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-frozen-pnpm-')));
    root=path.join(parent,'repo'); store=path.join(parent,'store');
    vi.stubEnv('XDG_CONFIG_HOME',path.join(parent,'.config'));
    write('package.json',manifest);
    write('pnpm-workspace.yaml','virtualStoreType: project\npackages: [apps/*]\n');
    write('apps/a/package.json',{name:'a',version:'1.0.0',dependencies:{b:'workspace:*'}});
    write('apps/b/package.json',{name:'b',version:'1.0.0'});
    write('pnpm-lock.yaml',lock);
    write('node_modules/old','old root');
    write('apps/a/node_modules/old','old child');
    run=vi.fn(async()=>({exitCode:9,error:'fixture failure'}));
  });
  afterEach(()=>{vi.unstubAllEnvs();fs.rmSync(parent,{recursive:true,force:true});});
  const oldTrees=()=>{
    expect(read('node_modules/old')).toBe('old root');
    expect(read('apps/a/node_modules/old')).toBe('old child');
    expect(hasPnpmPromotion(root)).toBe(false);
    expect(fs.existsSync(brainUpdateLockPath(root))).toBe(false);
  };
  it('denies low space with every importer in the budget and does not run installer',async()=>{
    const diskPressure=vi.fn(()=>({reason:'disk-pressure'}));
    expect(await check({diskPressure})).toMatchObject({ok:false,trigger:'disk-pressure'});
    expect(diskPressure).toHaveBeenCalledWith(root,{
      operation:'pnpm-stage',workspaceRoots:[root,file('apps/a'),file('apps/b')],completeGraph:false
    });
    expect(run).not.toHaveBeenCalled();oldTrees();
  });
  it('preserves prior trees when the isolated installer fails',async()=>{
    expect(await check()).toMatchObject({ok:false,exitCode:9});
    expect(run).toHaveBeenCalledWith('pnpm',['install','--frozen-lockfile'],expect.objectContaining({cwd:expect.not.stringMatching(new RegExp(root+'$'))}));
    oldTrees();expect(read('pnpm-lock.yaml')).toBe(lock);
  });
  it('rejects an installer that edits frozen lock bytes',async()=>{
    run.mockImplementation(async(_cmd,_args,{cwd})=>{
      write('pnpm-lock.yaml',lock+'# changed\n',cwd);return {exitCode:0};
    });
    expect(await check()).toMatchObject({ok:false,error:expect.stringContaining('Frozen lock changed')});
    oldTrees();expect(read('pnpm-lock.yaml')).toBe(lock);
  });
  it('rejects success without a verified candidate graph',async()=>{
    run.mockResolvedValue({exitCode:0});
    expect(await check()).toMatchObject({ok:false,error:expect.stringContaining('graph or importer')});
    oldTrees();
  });
  it('rejects a live manifest changed during installation',async()=>{
    run.mockImplementation(async()=>{
      write('apps/a/package.json',{name:'changed'});
      return {exitCode:0};
    });
    expect(await check()).toMatchObject({ok:false,error:expect.stringContaining('Staging input changed')});
    oldTrees();expect(JSON.parse(read('apps/a/package.json')).name).toBe('changed');
  });
  it('repairs a real native workspace using the unchanged frozen lock, then recognizes it',async()=>{
    // Generate a native lock in the isolated fixture before corrupting its trees.
    fs.rmSync(file('node_modules'),{recursive:true});
    fs.rmSync(file('apps/a/node_modules'),{recursive:true});
    fs.rmSync(file('pnpm-lock.yaml'));
    const initial=native(root,['install','--no-frozen-lockfile']);
    expect(initial.status,initial.stdout+'\n'+initial.stderr).toBe(0);
    expect(await pnpmProjectTreeMatchesLock(root,manifest)).toBe(true);
    const frozen=read('pnpm-lock.yaml');
    const frozenTime=fs.statSync(file('pnpm-lock.yaml')).mtimeMs;
    fs.unlinkSync(file('node_modules/a'));
    expect(await pnpmProjectTreeMatchesLock(root,manifest)).toBe(false);
    run.mockImplementation(async(_cmd,args,{cwd})=>{
      expect(cwd).not.toBe(root);
      const installed=native(cwd,args);
      return {exitCode:installed.status,error:installed.error?.message,output:installed.stdout+'\n'+installed.stderr};
    });
    expect(await check({timeoutMs:30000})).toMatchObject({ok:true,status:'installed',recoverable:true,installMode:'staged-pnpm'});
    expect(await pnpmProjectTreeMatchesLock(root,manifest)).toBe(true);
    expect(fs.realpathSync(file('node_modules/a'))).toBe(file('apps/a'));
    expect(fs.realpathSync(file('apps/a/node_modules/b'))).toBe(file('apps/b'));
    expect(read('pnpm-lock.yaml')).toBe(frozen);
    expect(fs.statSync(file('pnpm-lock.yaml')).mtimeMs).toBe(frozenTime);
    expect(await check()).toMatchObject({ok:true,status:'current'});
    expect(run).toHaveBeenCalledTimes(1);
    expect(hasPnpmPromotion(root)).toBe(false);
  },90000);
  it.skipIf(!process.env.TR_PNPM_EXTERNAL_TEST_ROOT)('validates on a separate real volume, denies unsafe copy, then promotes a measured candidate',async()=>{
    const external=fs.mkdtempSync(path.join(fs.realpathSync(process.env.TR_PNPM_EXTERNAL_TEST_ROOT),'tr-external-fixture-'));
    try {
      expect(fs.statSync(external).dev).not.toBe(fs.statSync(root).dev);
      fs.mkdirSync(path.join(external,'npm'));
      store=path.join(external,'pnpm');fs.mkdirSync(store);
      write('.config/total-recall/dependency-storage.json',{version:1,root:external},parent);
      fs.rmSync(file('node_modules'),{recursive:true});
      fs.rmSync(file('apps/a/node_modules'),{recursive:true});
      fs.rmSync(file('pnpm-lock.yaml'));
      const initial=native(root,['install','--no-frozen-lockfile'],{offline:false});
      expect(initial.status,initial.stdout+'\n'+initial.stderr).toBe(0);
      const frozen=read('pnpm-lock.yaml');
      fs.unlinkSync(file('node_modules/a'));
      run.mockImplementation(async(_cmd,args,{cwd})=>{
        expect(fs.statSync(cwd).dev).toBe(fs.statSync(external).dev);
        const installed=native(cwd,args);
        return {exitCode:installed.status,error:installed.error?.message,output:installed.stdout+'\n'+installed.stderr};
      });
      let denyCopy=true;
      const diskPressure=vi.fn((directory,options)=>{
        if(options.operation==='pnpm-stage')return {reason:'disk-pressure',directory};
        if(options.operation==='pnpm-copy-stage'){
          expect(options.completeGraph).toBe(true);
          expect(options.candidateBytes).toBeGreaterThan(0);
          if(denyCopy)return {reason:'disk-pressure',directory};
        }
        return null;
      });
      const denied=await check({diskPressure,timeoutMs:30000});
      expect(denied).toMatchObject({ok:false,error:expect.stringContaining('exceeds safe local'),retainedCandidate:expect.any(String)});
      expect(fs.existsSync(denied.retainedCandidate)).toBe(true);
      expect(run).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(file('node_modules/a'))).toBe(false);
      expect(read('pnpm-lock.yaml')).toBe(frozen);
      denyCopy=false;
      const repaired=await check({diskPressure,timeoutMs:30000});
      expect(repaired).toMatchObject({ok:true,installMode:'external-staged-pnpm',recoverable:true,resumedCandidate:denied.retainedCandidate});
      expect(run).toHaveBeenCalledTimes(1);
      expect(await pnpmProjectTreeMatchesLock(root,manifest)).toBe(true);
      expect(fs.realpathSync(file('node_modules/a'))).toBe(file('apps/a'));
      expect(fs.realpathSync(file('apps/a/node_modules/b'))).toBe(file('apps/b'));
      expect(read('pnpm-lock.yaml')).toBe(frozen);
      expect(hasPnpmPromotion(root)).toBe(false);
      expect(fs.readdirSync(external).filter(name=>name.startsWith('.tr-pnpm-stage-'))).toEqual([]);
    } finally {fs.rmSync(external,{recursive:true,force:true});}
  },90000);
});
