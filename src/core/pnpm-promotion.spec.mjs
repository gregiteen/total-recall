import {beforeEach,afterEach,describe,it,expect} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';
import {preparePnpmWorkspaceStage} from './staged-pnpm-dependencies.mjs';
import {promotePnpmWorkspaceStage,recoverPnpmPromotion,hasPnpmPromotion} from './pnpm-promotion.mjs';
import {pnpmProjectTreeMatchesLock} from './ensure-dependencies.mjs';

describe('journaled pnpm workspace promotion',()=>{
  let parent,root,lock,fd,prepared;
  const write=(base,rel,value)=>{
    const file=path.join(base,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,value);
  };
  const read=(rel)=>fs.readFileSync(path.join(root,rel),'utf8');
  const manifest=JSON.stringify({name:'fixture',packageManager:'pnpm@12.29.0'});
  const nextManifest=JSON.stringify({...JSON.parse(manifest),dependencies:{dep:'1.0.0'}});
  const acquire=()=>{fd=acquireBrainUpdateLock(lock,{waitMs:0});};
  const release=()=>{if(fd!==undefined){fs.closeSync(fd);fs.unlinkSync(lock);fd=undefined;}};
  const prepare=()=>{
    prepared=preparePnpmWorkspaceStage(root,{replacements:new Map([['package.json',nextManifest]])});
    write(prepared.stage,'node_modules/marker','new root');
    write(prepared.stage,'apps/a/node_modules/marker','new child');
    write(prepared.stage,'apps/b/node_modules/marker','new absent child');
    write(prepared.stage,'pnpm-lock.yaml','new lock');
  };
  const original=()=>{
    expect(read('node_modules/marker')).toBe('old root');
    expect(read('apps/a/node_modules/marker')).toBe('old child');
    expect(read('package.json')).toBe(manifest);
    expect(read('pnpm-lock.yaml')).toBe('old lock');
    expect(fs.existsSync(path.join(root,'apps/b/node_modules'))).toBe(false);
  };
  beforeEach(()=>{
    parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-pnpm-promote-')));
    root=path.join(parent,'repo');
    lock=brainUpdateLockPath(root);
    write(root,'package.json',manifest);
    write(root,'pnpm-workspace.yaml','virtualStoreType: project\npackages: [apps/*]\n');
    write(root,'pnpm-lock.yaml','old lock');
    write(root,'apps/a/package.json','{"name":"a"}');
    write(root,'apps/b/package.json','{"name":"b"}');
    write(root,'node_modules/marker','old root');
    write(root,'apps/a/node_modules/marker','old child');
  });
  afterEach(()=>{
    if(hasPnpmPromotion(root)&&fd!==undefined){
      try{recoverPnpmPromotion(root,{lockFd:fd});}catch{}
    }
    release();prepared=null;
    fs.rmSync(parent,{recursive:true,force:true});
  });
  const options=()=>({lockFd:fd,verify:async()=>true,verifyPublished:async()=>true});
  it('publishes verified candidates and retains old trees until explicit disposal',async()=>{
    acquire();prepare();
    expect(await promotePnpmWorkspaceStage(prepared,options())).toEqual({promoted:true,entries:5});
    expect(read('node_modules/marker')).toBe('new root');
    expect(read('apps/a/node_modules/marker')).toBe('new child');
    expect(read('apps/b/node_modules/marker')).toBe('new absent child');
    expect(read('package.json')).toBe(nextManifest);
    expect(read('pnpm-lock.yaml')).toBe('new lock');
    expect(hasPnpmPromotion(root)).toBe(false);
    expect(fs.readFileSync(path.join(prepared.stage,'.tr-pnpm-backup/node_modules/marker'),'utf8')).toBe('old root');
    prepared.dispose();
  });
  it('promotes a real offline pnpm 12 native workspace installation',async()=>{
    // All dependencies are workspace links; the native installer needs no registry access.
    fs.rmSync(path.join(root,'node_modules'),{recursive:true});
    fs.rmSync(path.join(root,'apps/a/node_modules'),{recursive:true});
    fs.rmSync(path.join(root,'pnpm-lock.yaml'));
    const pkg={name:'fixture',packageManager:'pnpm@12.29.0',dependencies:{a:'workspace:*'}};
    write(root,'package.json',JSON.stringify(pkg));
    write(root,'apps/a/package.json',JSON.stringify({name:'a',version:'1.0.0',dependencies:{b:'workspace:*'}}));
    write(root,'apps/b/package.json',JSON.stringify({name:'b',version:'1.0.0'}));
    const native=cwd=>spawnSync('pnpm',['--store-dir',path.join(parent,'store'),'install','--offline','--no-frozen-lockfile'],{cwd,encoding:'utf8',timeout:30000,env:{...process.env,CI:'true'}});
    const initial=native(root);
    expect(initial.status,initial.stdout+'\n'+initial.stderr).toBe(0);
    const verify=dir=>pnpmProjectTreeMatchesLock(dir,JSON.parse(fs.readFileSync(path.join(dir,'package.json'))),()=>({configured:false}));
    expect(await verify(root)).toBe(true);
    acquire();
    prepared=preparePnpmWorkspaceStage(root,{replacements:new Map([['package.json',JSON.stringify({...pkg,dependencies:{a:'workspace:^'}})]])});
    const installed=native(prepared.stage);
    expect(installed.status,installed.stdout+'\n'+installed.stderr).toBe(0);
    prepared.checkCandidateInputs();
    expect(await promotePnpmWorkspaceStage(prepared,{lockFd:fd,verify,verifyPublished:verify})).toMatchObject({promoted:true});
    expect(await verify(root)).toBe(true);
    expect(fs.realpathSync(path.join(root,'node_modules/a'))).toBe(path.join(root,'apps/a'));
    expect(fs.realpathSync(path.join(root,'apps/a/node_modules/b'))).toBe(path.join(root,'apps/b'));
    expect(JSON.parse(read('package.json')).dependencies.a).toBe('workspace:^');
    prepared.dispose();
  },90000);
  it('requires the current owner lock',async()=>{
    prepare();
    await expect(promotePnpmWorkspaceStage(prepared,options())).rejects.toThrow(/owner lock/);
    original();
  });
  it('rolls back every published entry if final graph verification fails',async()=>{
    acquire();prepare();
    await expect(promotePnpmWorkspaceStage(prepared,{...options(),verifyPublished:async()=>false})).rejects.toThrow(/Published pnpm graph/);
    original();expect(hasPnpmPromotion(root)).toBe(false);
  });
  it.each([1,2,3,4,5,6,7,8,9])('rolls back an error after move %i',async stop=>{
    acquire();prepare();let count=0;
    await expect(promotePnpmWorkspaceStage(prepared,{...options(),afterMove:()=>{if(++count===stop)throw new Error('interruption');}})).rejects.toThrow('interruption');
    original();expect(hasPnpmPromotion(root)).toBe(false);
  });
  it('recovers after a real process exits between tree renames',()=>{
    const script=`
      import fs from 'node:fs';
      import path from 'node:path';
      import {acquireBrainUpdateLock,brainUpdateLockPath} from ${JSON.stringify(path.resolve(process.cwd(),'src/core/brain-update-lock.mjs'))};
      import {preparePnpmWorkspaceStage} from ${JSON.stringify(path.resolve(process.cwd(),'src/core/staged-pnpm-dependencies.mjs'))};
      import {promotePnpmWorkspaceStage} from ${JSON.stringify(path.resolve(process.cwd(),'src/core/pnpm-promotion.mjs'))};
      const root=process.argv[1];
      const fd=acquireBrainUpdateLock(brainUpdateLockPath(root),{waitMs:0});
      const p=preparePnpmWorkspaceStage(root);
      for(const rel of ['node_modules','apps/a/node_modules','apps/b/node_modules']){
        fs.mkdirSync(path.join(p.stage,rel),{recursive:true});
        fs.writeFileSync(path.join(p.stage,rel,'marker'),'candidate');
      }
      await promotePnpmWorkspaceStage(p,{lockFd:fd,verify:async()=>true,verifyPublished:async()=>true,afterMove:()=>process.exit(73)});
    `;
    const child=spawnSync(process.execPath,['--input-type=module','-e',script,root],{encoding:'utf8'});
    expect(child.status,child.stderr).toBe(73);
    expect(hasPnpmPromotion(root)).toBe(true);
    acquire();
    expect(recoverPnpmPromotion(root,{lockFd:fd}).recovered).toBe(true);
    original();expect(recoverPnpmPromotion(root,{lockFd:fd})).toEqual({recovered:false});
  });
  it('retains journal and backups if an unrecognized tree appears during promotion',async()=>{
    acquire();prepare();
    await expect(promotePnpmWorkspaceStage(prepared,{...options(),afterMove:(rel,phase)=>{
      if(rel==='node_modules'&&phase==='backup'){
        write(root,'node_modules/unknown','do not delete');
        throw new Error('concurrent writer');
      }
    }})).rejects.toThrow(/journal and backups retained/);
    expect(hasPnpmPromotion(root)).toBe(true);
    expect(read('node_modules/unknown')).toBe('do not delete');
    expect(()=>prepared.dispose()).toThrow(/Pending promotion/);
    expect(()=>recoverPnpmPromotion(root,{lockFd:fd})).toThrow(/Ambiguous promotion state/);
  });
});
