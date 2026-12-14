// @vitest-environment node
import {beforeEach,afterEach,describe,it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {sourceRuntimeLeasesActive,acquireSourceRuntimeLease} from './source-runtime-guard.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';
import {installSourceDependencies} from './source-checkout-install.mjs';

const moduleUrl=new URL('./source-runtime-guard.mjs',import.meta.url).href;
const script=`import fs from 'node:fs';import {acquireSourceRuntimeLease} from ${JSON.stringify(moduleUrl)};
const [root,ready]=process.argv.slice(1);try{acquireSourceRuntimeLease(root);if(ready){fs.writeFileSync(ready+'.tmp',String(process.pid));fs.renameSync(ready+'.tmp',ready);setInterval(()=>{},1000);}else console.log('admitted');}catch(e){console.error(e.message);process.exitCode=1;}`;
describe('source runtime startup admission',()=>{
 let tmp,root;
 const git=(...args)=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@example.test'}});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim();};
 const run=()=>spawnSync(process.execPath,['--input-type=module','-e',script,root],{encoding:'utf8'});
 beforeEach(()=>{tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-runtime-guard-')));root=path.join(tmp,'repo');fs.mkdirSync(root);git('init','-q','-b','main');git('commit','--allow-empty','-qm','fixture');});
 afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 it('blocks independent service startup during publication lock and pending recovery',()=>{
   const lock=brainUpdateLockPath(root),fd=acquireBrainUpdateLock(lock,{waitMs:0});
   try{const r=run();expect(r.status).toBe(1);expect(r.stderr).toContain('still holds');}
   finally{fs.closeSync(fd);fs.unlinkSync(lock);}
   const pending=path.join(root,'.git','tr-dependency-publication-pending.json');
   fs.writeFileSync(pending,'{}');
   const blocked=run();expect(blocked.status).toBe(1);expect(blocked.stderr).toContain('publication is incomplete');
   fs.unlinkSync(pending);expect(run().stdout.trim()).toBe('admitted');
   expect(sourceRuntimeLeasesActive(root)).toBe(false);
 });
 it('blocks an updater even when process discovery says no runtime, then recovers a killed service',async()=>{
   const ready=path.join(tmp,'ready');
   const child=spawn(process.execPath,['--input-type=module','-e',script,root,ready],{stdio:'ignore'});
   const exited=once(child,'exit');
   try{
     const deadline=Date.now()+5000;while(!fs.existsSync(ready)){if(Date.now()>deadline)throw new Error('service readiness missing');await new Promise(r=>setTimeout(r,20));}
     expect(sourceRuntimeLeasesActive(root)).toBe(true);
     expect(installSourceDependencies(root,{serving:()=>false,diskPressure:()=>null})).toMatchObject({ok:false,serving:true});
     child.kill('SIGKILL');await exited;
     expect(sourceRuntimeLeasesActive(root)).toBe(false);
     expect(run().stdout.trim()).toBe('admitted');
   }finally{if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');await exited;}}
 },10000);
 it('fails closed for unverifiable runtime leases and skips non-checkout package roots',()=>{
   const dir=path.join(root,'.git','tr-source-runtime-leases');fs.mkdirSync(dir,{mode:0o700});fs.writeFileSync(path.join(dir,'unknown'),'unknown',{mode:0o600});
   expect(sourceRuntimeLeasesActive(root)).toBe(true);
   const packageRoot=path.join(tmp,'installed');fs.mkdirSync(packageRoot);
   expect(()=>acquireSourceRuntimeLease(packageRoot)()).not.toThrow();
   expect(sourceRuntimeLeasesActive(packageRoot)).toBe(false);
 });
});
