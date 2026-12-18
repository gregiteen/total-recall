// @vitest-environment node
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {dependencyStorageFile,dependencyStorageStatus,configureDependencyStorage,dependencyStorageEnv,dependencyStoragePnpmArgs,dependencyStorageMutationOwner,assertDependencyStoreIdle} from './dependency-storage.mjs';

describe('host-local dependency storage',()=>{
  let tmp,home,root,env,device;
  beforeEach(()=>{
    tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-dependency-storage-')));
    home=path.join(tmp,'home');root=path.join(tmp,'external');
    fs.mkdirSync(home);fs.mkdirSync(root);
    env={HOME:home,PATH:'/fixture/bin',npm_config_cache:'/old/cache'};
    device=p=>p===root||p.startsWith(root+path.sep)?2:1;
  });
  afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  it('leaves unconfigured hosts and their environment unchanged',()=>{
    expect(dependencyStorageStatus({env,device})).toEqual({configured:false});
    expect(dependencyStorageEnv(env,{device})).toBe(env);
    expect(dependencyStoragePnpmArgs(['install'],env,{device})).toEqual(['install']);
  });
  it('stores only host-local config and directs npm and pnpm to separate external stores',()=>{
    expect(configureDependencyStorage(root,{env,device})).toEqual({configured:true,root,npm:path.join(root,'npm'),pnpm:path.join(root,'pnpm')});
    expect(JSON.parse(fs.readFileSync(dependencyStorageFile(env),'utf8'))).toEqual({version:1,root});
    expect(dependencyStorageEnv(env,{device})).toEqual({HOME:home,PATH:'/fixture/bin',npm_config_cache:path.join(root,'npm')});
    expect(dependencyStoragePnpmArgs(['install','--frozen-lockfile'],env,{device})).toEqual(['--store-dir',path.join(root,'pnpm'),'install','--frozen-lockfile']);
  });
  it('derives one mutation lock owner from the actual versioned store, not a project path',()=>{
    const status=configureDependencyStorage(root,{env,device});
    const store=()=>status, versioned=path.join(status.pnpm,'v11');
    fs.mkdirSync(versioned);
    const exec=(cmd,args)=>{expect(cmd).toBe('pnpm');expect(args).toEqual(['--store-dir',status.pnpm,'store','path']);return {status:0,stdout:versioned+'\n'}};
    expect(dependencyStorageMutationOwner({env,cwd:'/repo/a',exec,storage:store})).toBe(path.join(versioned,'links','.tr-store-mutation'));
    expect(dependencyStorageMutationOwner({env,cwd:'/repo/b',exec,storage:store})).toBe(path.join(versioned,'links','.tr-store-mutation'));
    expect(()=>dependencyStorageMutationOwner({env,storage:store,exec:()=>({status:0,stdout:'/other/v11'})})).toThrow(/verify/);
    expect(dependencyStorageMutationOwner({env,storage:()=>({configured:false})})).toBeNull();
  });
  it('selects an explicitly configured hot cache only for native workspace recovery and keeps other calls on the external store',()=>{
    const hot=path.join(home,'pnpm-store');
    fs.mkdirSync(hot);fs.mkdirSync(path.join(hot,'v11'));
    const status=configureDependencyStorage(root,{env,device,fastPnpm:hot});
    expect(status.fastPnpm).toBe(hot);
    expect(dependencyStoragePnpmArgs(['install'],env,{device})).toEqual(['--store-dir',status.pnpm,'install']);
    expect(dependencyStoragePnpmArgs(['install','--offline','--frozen-store'],env,{device,preferFast:true})).toEqual(['--store-dir',hot,'install','--offline','--frozen-store']);
    const exec=(cmd,args)=>{expect(args).toEqual(['--store-dir',hot,'store','path']);return {status:0,stdout:path.join(hot,'v11')+'\n'};};
    expect(dependencyStorageMutationOwner({env,exec,storage:()=>status,preferFast:true})).toBe(path.join(hot,'v11','links','.tr-store-mutation'));
    expect(configureDependencyStorage(root,{env,device,fastPnpmMode:'hydrate'}).fastPnpmMode).toBe('hydrate');
    expect(configureDependencyStorage(root,{env,device,fastPnpm:null}).fastPnpm).toBeUndefined();
    expect(fs.existsSync(hot)).toBe(true);
    expect(()=>configureDependencyStorage(root,{env,device,fastPnpm:root})).toThrow(/home volume/);
  });
  it('rejects managed store writes while unmanaged processes hold the native store index',()=>{
    const owner=path.join(root,'pnpm','v11','links','.tr-store-mutation');
    const exists=()=>true;
    const exec=(status,stdout='',stderr='')=>(cmd,args)=>{expect(cmd).toBe('lsof');expect(args).toContain(path.join(root,'pnpm','v11','index.db'));return {status,stdout,stderr};};
    expect(()=>assertDependencyStoreIdle(owner,{exists,exec:exec(1),platform:'darwin'})).not.toThrow();
    expect(()=>assertDependencyStoreIdle(owner,{exists,exec:exec(0,'p123\nnfixture\np456\nnfixture\n'),platform:'darwin'})).toThrow(/123, 456/);
    expect(()=>assertDependencyStoreIdle(owner,{exists,exec:exec(2),platform:'darwin'})).toThrow(/inventory unavailable/);
    expect(()=>assertDependencyStoreIdle(owner,{exists,exec:exec(1,'','warning'),platform:'darwin'})).toThrow(/inventory unavailable/);
    expect(()=>assertDependencyStoreIdle(owner,{exists,exec:exec(0),platform:'darwin'})).toThrow(/ambiguous/);
    expect(()=>assertDependencyStoreIdle(owner,{exists,platform:'win32'})).toThrow(/unavailable on Windows/);
    expect(()=>assertDependencyStoreIdle(owner,{exists:()=>false,platform:'win32'})).not.toThrow();
  });
  it('fails closed if the drive is no longer mounted or the configured directory disappears',()=>{
    configureDependencyStorage(root,{env,device});
    expect(()=>dependencyStorageEnv(env,{device:()=>1})).toThrow(/separate mounted volume/);
    fs.rmSync(root,{recursive:true});
    expect(()=>dependencyStorageEnv(env,{device})).toThrow();
    expect(fs.existsSync(root)).toBe(false);
  });
  it('rejects a symlinked storage directory and internal volume',()=>{
    expect(()=>configureDependencyStorage(root,{env,device:()=>1})).toThrow(/separate mounted volume/);
    fs.symlinkSync(home,path.join(root,'npm'),'dir');
    expect(()=>configureDependencyStorage(root,{env,device})).toThrow(/subdirectory/);
    expect(fs.existsSync(dependencyStorageFile(env))).toBe(false);
  });
});
