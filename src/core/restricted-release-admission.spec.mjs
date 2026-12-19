// @vitest-environment node
import {beforeEach,afterEach,describe,expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyRestrictedRelease,requiredReleaseDaemonMode} from './restricted-release-admission.mjs';
import {setDaemonMode,recordDaemonRuntimeMode} from './daemon-memory-mode.mjs';
import {updateGlobalBrainPackages} from './global-brain-updates.mjs';

const actual=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
describe('restricted daemon release admission',()=>{
 let tmp,brain,pkg;
 const copyCurrent=directory=>{
   fs.mkdirSync(path.join(directory,'src/core'),{recursive:true});
   for(const f of ['daemon-loop.mjs','daemon-memory-mode.mjs'])fs.copyFileSync(path.join(actual,'src/core',f),path.join(directory,'src/core',f));
 };
 beforeEach(()=>{tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tr-restricted-admission-'));brain=path.join(tmp,'brain');pkg=path.join(tmp,'pkg');fs.mkdirSync(brain);fs.mkdirSync(pkg);});
 afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 it('checks current release in a separate process against persisted mode and malformed config',()=>{
   setDaemonMode(brain,'memory-only');copyCurrent(pkg);
   expect(requiredReleaseDaemonMode(brain,{})).toBe('memory-only');
   expect(()=>verifyRestrictedRelease(pkg,{brainDir:brain})).not.toThrow();
   fs.writeFileSync(path.join(pkg,'src/core/daemon-memory-mode.mjs'),"export const resolveDaemonMode=()=> 'full';");
   expect(()=>verifyRestrictedRelease(pkg,{brainDir:brain})).toThrow(/isolated mode/);
 });
 it('rejects an older daemon and a running restriction absent from restart configuration',()=>{
   setDaemonMode(brain,'memory-only');
   fs.mkdirSync(path.join(pkg,'src/core'),{recursive:true});fs.writeFileSync(path.join(pkg,'src/core/daemon-loop.mjs'),'// old unrestricted entry');
   expect(()=>verifyRestrictedRelease(pkg,{brainDir:brain})).toThrow(/lacks runtime mode integration/);
   setDaemonMode(brain,'full');
   const file=path.join(brain,'daemon.pid');fs.writeFileSync(file,String(process.pid));recordDaemonRuntimeMode(file,'memory-only');
   expect(()=>requiredReleaseDaemonMode(brain,{})).toThrow(/without a persistent restriction/);
 });
 it('refuses an incompatible staged global package before exchanging the live package',()=>{
   setDaemonMode(brain,'memory-only');
   const root=path.join(tmp,'lib/node_modules'), live=path.join(root,'total-recall-brain');
   fs.mkdirSync(live,{recursive:true});
   fs.writeFileSync(path.join(live,'package.json'),JSON.stringify({name:'total-recall-brain',version:'3.52.25'}));
   let exchanged=false;
   const result=updateGlobalBrainPackages({brainDir:brain,versions:{'total-recall-brain':'3.52.26'},runtimeRoot:actual,
     exec:(binary,args)=>{
       if(binary==='npm'&&args[0]==='root')return {status:0,stdout:root};
       if(binary==='npm'&&args[0]==='view')return {status:0,stdout:JSON.stringify({name:'total-recall-brain',version:'3.52.26',allowScripts:{}})};
       if(binary==='npm'&&args[0]==='--version')return {status:0,stdout:'12.2.3'};
       if(binary==='npm'&&args[0]==='install'){
         const staged=path.join(args[args.indexOf('--prefix')+1],'lib/node_modules/total-recall-brain');
         fs.mkdirSync(path.join(staged,'src/core'),{recursive:true});
         fs.writeFileSync(path.join(staged,'package.json'),JSON.stringify({name:'total-recall-brain',version:'3.52.26'}));
         fs.writeFileSync(path.join(staged,'src/core/daemon-loop.mjs'),'// no restriction');
         return {status:0};
       }return {status:1,stderr:'unexpected'};
     },exchange:()=>{exchanged=true;}});
   expect(result.results[0]).toMatchObject({status:'failed',error:expect.stringContaining('lacks runtime mode integration')});
   expect(exchanged).toBe(false);
   expect(JSON.parse(fs.readFileSync(path.join(live,'package.json'))).version).toBe('3.52.25');
 });
});
