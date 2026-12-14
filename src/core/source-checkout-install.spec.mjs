// @vitest-environment node
import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {installSourceDependencies, sourceDependencyPublicationPending} from './source-checkout-install.mjs';
import {brainUpdateLockPath} from './brain-update-lock.mjs';

describe('source release dependency staging',()=>{
  let tmp,root,initial,target;
  const git=(...args)=>{
    const r=spawnSync('git',args,{cwd:root,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@example.test'}});
    if(r.status!==0)throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const json=(rel,value)=>fs.writeFileSync(path.join(root,rel),JSON.stringify(value));
  const read=()=>JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version;
  const lock=version=>({lockfileVersion:3,packages:{'':{name:'source-fixture',version}}});
  const setup=(version)=>{
    json('package.json',{name:'source-fixture',version});
    json('package-lock.json',lock(version));
    git('add','package.json','package-lock.json');
    git('commit','-qm',version);
    return git('rev-parse','HEAD');
  };
  beforeEach(()=>{
    tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-source-stage-')));
    root=path.join(tmp,'repo');fs.mkdirSync(root);
    git('init','-q','-b','main');
    fs.writeFileSync(path.join(root,'.gitignore'),'node_modules/\n');git('add','.gitignore');
    initial=setup('1.0.0');target=setup('2.0.0');
    git('switch','--detach',initial);
    fs.mkdirSync(path.join(root,'node_modules'));
    fs.writeFileSync(path.join(root,'node_modules','old-tree'),'old');
  });
  afterEach(()=>{vi.unstubAllEnvs();fs.rmSync(tmp,{recursive:true,force:true});});
  const run=opts=>installSourceDependencies(root,{commit:target,diskPressure:()=>null,serving:()=>false,...opts});
  const preserved=()=>{
    expect(git('rev-parse','HEAD')).toBe(initial);
    expect(read()).toBe('1.0.0');
    expect(fs.readFileSync(path.join(root,'node_modules','old-tree'),'utf8')).toBe('old');
    expect(fs.readdirSync(tmp)).toEqual(['repo']);
  };

  it('uses real git and npm before fast-forward, and strips production omission flags',()=>{
    vi.stubEnv('NODE_ENV','production');vi.stubEnv('npm_config_omit','dev');vi.stubEnv('npm_config_offline','true');
    const exec=vi.fn((binary,args,options)=>{
      if(binary==='npm'){
        expect(options.cwd).not.toBe(root);
        expect(options.env.NODE_ENV).toBeUndefined();
        expect(options.env.npm_config_omit).toBeUndefined();
        expect(args).toContain('--include=dev');
        expect(git('rev-parse','HEAD')).toBe(initial);
        expect(fs.existsSync(path.join(root,'node_modules','old-tree'))).toBe(true);
      }
      return spawnSync(binary,args,options);
    });
    const result=run({exec});expect(result.ok,result.error).toBe(true);expect(result).toMatchObject({ok:true,commit:target,atomic:true});
    expect(read()).toBe('2.0.0');
    expect(git('rev-parse','HEAD')).toBe(target);
    expect(fs.existsSync(path.join(root,'node_modules','old-tree'))).toBe(false);
    expect(fs.readdirSync(tmp)).toEqual(['repo']);
  },30000);
  it('does not advance source or replace existing dependencies when npm fails',()=>{
    const exec=(binary,args,options)=>binary==='npm'?{status:9,stderr:'fixture failure'}:spawnSync(binary,args,options);
    expect(run({exec})).toMatchObject({ok:false,error:'fixture failure'});
    preserved();
  });
  it('records interrupted publication and repairs the same source commit without reverting it',()=>{
    vi.stubEnv('npm_config_offline','true');
    const interrupted=run({publish:()=>{throw new Error('fixture exchange failure');}});
    expect(interrupted).toMatchObject({ok:false,sourceAdvanced:true,error:'fixture exchange failure'});
    expect(git('rev-parse','HEAD')).toBe(target);
    expect(sourceDependencyPublicationPending(root)).toBe(true);
    expect(fs.existsSync(path.join(root,'node_modules','old-tree'))).toBe(true);
    expect(run({commit:undefined})).toMatchObject({ok:true,atomic:true,commit:target});
    expect(sourceDependencyPublicationPending(root)).toBe(false);
    expect(fs.existsSync(path.join(root,'node_modules','old-tree'))).toBe(false);
  },30000);
  it('defers on disk pressure before staging or changing HEAD',()=>{
    expect(run({diskPressure:()=>({reason:'disk-pressure'})})).toMatchObject({ok:false,diskPressure:{reason:'disk-pressure'}});
    preserved();
  });
  it('defers if a runtime appears during staging',()=>{
    const serving=vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    vi.stubEnv('npm_config_offline','true');
    const result=run({serving});expect(result.serving,result.error).toBe(true);expect(result.ok).toBe(false);
    preserved();
  },30000);
  it('does not stage or merge when a cooperative update holds the owner lock',()=>{
    const lock=brainUpdateLockPath(root);fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
    try{expect(run({})).toMatchObject({ok:false,error:expect.stringContaining('still holds')});preserved();}
    finally{fs.unlinkSync(lock);}
  });
  it('rejects untracked local npm configuration before a source merge',()=>{
    fs.writeFileSync(path.join(root,'.npmrc'),'audit=false\n');
    expect(run({})).toMatchObject({ok:false});
    preserved();
  });
});
