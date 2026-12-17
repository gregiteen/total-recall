import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {preparePnpmWorkspaceStage,validatePnpmWorkspaceStage} from './staged-pnpm-dependencies.mjs';
import {pnpmProjectTreeMatchesLock} from './ensure-dependencies.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';

describe('isolated pnpm workspace staging',()=>{
  let parent,root,prepared;
  const write=(rel,value,base=root)=>{
    const file=path.join(base,rel);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value));
  };
  const pkg={name:'fixture',packageManager:'pnpm@12.29.0',dependencies:{dep:'1.0.0'}};
  const config='virtualStoreType: project\npackages:\n  - apps/*\n';
  beforeEach(()=>{
    parent=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-pnpm-stage-test-')));
    root=path.join(parent,'repo');
    write('package.json',pkg);
    write('pnpm-workspace.yaml',config);
    write('pnpm-lock.yaml','lockfileVersion: "9.0"\n');
    write('apps/a/package.json',{name:'a'});
    write('apps/b/package.json',{name:'b'});
    write('node_modules/existing.txt','preserve root');
    write('apps/a/node_modules/existing.txt','preserve child');
  });
  afterEach(()=>{prepared?.dispose();prepared=null;fs.rmSync(parent,{recursive:true,force:true});});
  it('stages all workspace manifests, not source or existing trees, with new pins only in candidate',()=>{
    write('apps/a/private.txt','not staging input');
    prepared=preparePnpmWorkspaceStage(root,{replacements:new Map([['package.json',JSON.stringify({...pkg,dependencies:{dep:'2.0.0'}})]])});
    expect(prepared.workspaces).toEqual(['.','apps/a','apps/b']);
    expect(JSON.parse(fs.readFileSync(path.join(prepared.stage,'package.json'))).dependencies.dep).toBe('2.0.0');
    expect(JSON.parse(fs.readFileSync(path.join(root,'package.json'))).dependencies.dep).toBe('1.0.0');
    expect(fs.existsSync(path.join(prepared.stage,'apps/a/private.txt'))).toBe(false);
    expect(fs.existsSync(path.join(prepared.stage,'node_modules'))).toBe(false);
    expect(fs.readFileSync(path.join(root,'apps/a/node_modules/existing.txt'),'utf8')).toBe('preserve child');
    expect(fs.statSync(prepared.stage).dev).toBe(fs.statSync(root).dev);
  });
  it.each(['manifest','membership','tree','new config'])('refuses promotion after concurrent %s change',async kind=>{
    prepared=preparePnpmWorkspaceStage(root);
    if(kind==='manifest')write('apps/a/package.json',{name:'changed'});
    if(kind==='membership')write('apps/c/package.json',{name:'c'});
    if(kind==='tree'){
      fs.renameSync(path.join(root,'node_modules'),path.join(root,'old-tree'));
      fs.mkdirSync(path.join(root,'node_modules'));
    }
    if(kind==='new config')write('apps/a/.npmrc','node-linker=hoisted');
    const verify=vi.fn(async()=>true);
    await expect(validatePnpmWorkspaceStage(prepared,{verify})).rejects.toThrow(/changed|New npm configuration/);
    expect(verify).not.toHaveBeenCalled();
  });
  it('refuses workspace lifecycle scripts and local file dependencies',()=>{
    write('apps/a/package.json',{name:'a',scripts:{postinstall:'echo test'}});
    expect(()=>preparePnpmWorkspaceStage(root)).toThrow(/lifecycle/);
    write('apps/a/package.json',{name:'a',dependencies:{local:'file:../b'}});
    expect(()=>preparePnpmWorkspaceStage(root)).toThrow(/local dependency/);
  });
  it('refuses changing workspace policy or unrelated manifest fields',()=>{
    expect(()=>preparePnpmWorkspaceStage(root,{replacements:new Map([['pnpm-workspace.yaml',config+'allowBuilds:\n  dep: true\n']])})).toThrow(/install policy/);
    expect(()=>preparePnpmWorkspaceStage(root,{replacements:new Map([['package.json',JSON.stringify({...pkg,name:'other'})]])})).toThrow(/non-dependency/);
  });
  it('rejects installer edits to candidate supply-chain policy',()=>{
    prepared=preparePnpmWorkspaceStage(root);
    write('pnpm-workspace.yaml',config+'minimumReleaseAgeExclude: [unverified]\n',prepared.stage);
    expect(()=>prepared.checkCandidateInputs()).toThrow(/Installer modified candidate input/);
    expect(fs.readFileSync(path.join(root,'pnpm-workspace.yaml'),'utf8')).toBe(config);
  });
  it('claims only explicitly paused candidates and checks exact frozen inputs',()=>{
    prepared=preparePnpmWorkspaceStage(root);
    const stage=prepared.stage;
    expect(()=>preparePnpmWorkspaceStage(root,{resumeStage:stage})).toThrow(/unavailable/);
    expect(fs.existsSync(stage)).toBe(true);
    prepared.markInstallerComplete();
    prepared.pauseVerified();
    prepared=preparePnpmWorkspaceStage(root,{resumeStage:stage});
    expect(prepared.resumed).toBe(true);
    expect(prepared.stage).toBe(stage);
    prepared.pauseVerified();
    write('pnpm-lock.yaml','lockfileVersion: "9.0"\n# changed\n');
    prepared=null;
    expect(()=>preparePnpmWorkspaceStage(root,{resumeStage:stage})).toThrow(/Paused pnpm input changed/);
    expect(fs.existsSync(stage)).toBe(false);
    expect(fs.readFileSync(path.join(root,'node_modules/existing.txt'),'utf8')).toBe('preserve root');
  });
  it('rejects unknown candidate policy before checkpoint or promotion',()=>{
    prepared=preparePnpmWorkspaceStage(root);
    prepared.markInstallerComplete();
    write('apps/a/.npmrc','node-linker=hoisted',prepared.stage);
    expect(()=>prepared.pauseVerified()).toThrow(/Unexpected candidate npm configuration/);
  });
  it('rejects unverified graph without touching live files',async()=>{
    prepared=preparePnpmWorkspaceStage(root);
    await expect(validatePnpmWorkspaceStage(prepared,{verify:async()=>false})).rejects.toThrow(/graph or importer/);
    expect(fs.readFileSync(path.join(root,'node_modules/existing.txt'),'utf8')).toBe('preserve root');
  });
  it('accepts relocatable links but rejects absolute or escaping links',async()=>{
    prepared=preparePnpmWorkspaceStage(root);
    write('node_modules/.pnpm/dep/package.json',{name:'dep'},prepared.stage);
    const link=path.join(prepared.stage,'node_modules/dep');
    fs.symlinkSync('.pnpm/dep',link);
    const verify=async()=>true;
    expect(await validatePnpmWorkspaceStage(prepared,{verify})).toBe(true);
    fs.unlinkSync(link);
    fs.symlinkSync(path.join(prepared.stage,'node_modules/.pnpm/dep'),link);
    await expect(validatePnpmWorkspaceStage(prepared,{verify})).rejects.toThrow(/Nonrelocatable/);
    fs.unlinkSync(link);
    fs.symlinkSync(path.relative(path.dirname(link),path.join(root,'node_modules')),link);
    await expect(validatePnpmWorkspaceStage(prepared,{verify})).rejects.toThrow(/Nonrelocatable/);
  });
});

// Explicit real-workspace acceptance: no installer, no source/tree replacement.
it.skipIf(!process.env.TR_PNPM_STAGE_ACCEPTANCE_ROOT)('captures real workspace inputs and independently verifies the installed graph',async()=>{
  const root=fs.realpathSync(process.env.TR_PNPM_STAGE_ACCEPTANCE_ROOT);
  const lock=brainUpdateLockPath(root),fd=acquireBrainUpdateLock(lock,{waitMs:0});
  let prepared;
  try{
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    let failure=null;
    const ok=await pnpmProjectTreeMatchesLock(root,manifest,undefined,reason=>{failure=reason;});
    if(!ok)console.log('PNPM_PROJECT_GRAPH_REJECTION '+JSON.stringify(failure));
    expect(ok).toBe(true);
    prepared=preparePnpmWorkspaceStage(root);
    prepared.checkInputs();prepared.checkCandidateInputs();
    console.log('Verified real workspace importers:',prepared.workspaces.length);
    expect(prepared.workspaces.length).toBeGreaterThan(1);
  }finally{try{prepared?.dispose();}finally{fs.closeSync(fd);fs.unlinkSync(lock);}}
},30000);
