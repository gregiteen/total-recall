import {describe,it,expect,vi} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {updateGlobalBrainPackages} from './global-brain-updates.mjs';
import {updateMeshBrainPackages} from './mesh-brain-updates.mjs';
const versions={'total-recall-brain':'3.40.2','@gregiteen/ssss-cli':'0.11.2'};
describe('automatic global and mesh package updates',()=>{
 it('verifies actual global installs after npm and refuses source checkout replacement',()=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'tr-global-update-'));
  const root=path.join(base,'lib/node_modules');
  const installed=(name,version)=>{const dir=path.join(root,name);fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({version}));};
  try{
   installed('total-recall-brain','3.40.1');fs.mkdirSync(path.join(root,'total-recall-brain/.git'));
   // The update stages the CLI in a private prefix; the fake npm writes a runnable package there.
   const exec=vi.fn((binary,args,options)=>{
    if(binary!=='npm')return spawnSync(binary,args,options);
    if(args[0]==='root')return {status:0,stdout:root};
    const staged=path.join(args[args.indexOf('--prefix')+1],'lib/node_modules/@gregiteen/ssss-cli');
    fs.mkdirSync(path.join(staged,'bin'),{recursive:true});
    fs.writeFileSync(path.join(staged,'bin/ssss.mjs'),`console.log(${JSON.stringify(versions['@gregiteen/ssss-cli'])});`,{mode:0o755});
    fs.writeFileSync(path.join(staged,'package.json'),JSON.stringify({name:'@gregiteen/ssss-cli',version:versions['@gregiteen/ssss-cli'],bin:{ssss:'bin/ssss.mjs'}}));
    return {status:0};
   });
   const result=updateGlobalBrainPackages({versions,exec,sourceUpdate:()=>({ok:false,error:'uncommitted changes'})});
   expect(result.failed).toBe(1);expect(result.results[0].error).toContain('Source checkout');
   expect(result.results[1].status).toBe('updated');
   expect(exec.mock.calls[1][1]).not.toContain('total-recall-brain@3.40.2');
  }finally{fs.rmSync(base,{recursive:true,force:true});}
 });
 it('does not verify a peer whose server still runs an old release, and does not dispatch again',async()=>{
  const versions={'total-recall-brain':'3.43.2','@gregiteen/ssss-cli':'0.14.4'};
  const nodes=[{ip:'peer',online:true,access:{ssh_user:'alice'}}];
  const exec=vi.fn(async()=>({success:true,stdout:JSON.stringify({last:{failed:0,checkedAt:1000,versions},default_plugin_gaps:[],server:{status:'stale',running:'3.41.2',latest:'3.43.2',reason:'old process'}})}));
  const startJob=vi.fn();
  const report=await updateMeshBrainPackages({version:versions['total-recall-brain'],versions,listNodes:()=>nodes,exec,startJob,now:()=>2000});
  expect(report.results[0]).toMatchObject({node:'peer',status:'failed',error:'old process',server:{running:'3.41.2'}});
  expect(exec).toHaveBeenCalledTimes(1);
  expect(startJob).not.toHaveBeenCalled();
 });
 it('reports unreachable and unconfigured peers and checks both package versions',async()=>{
  const nodes=[{self:true,ip:'self'},{ip:'phone',online:true},{hostname:'no-address',online:true,access:{ssh_user:'alice'}},{ip:'offline',online:false,access:{ssh_user:'alice'}},{ip:'old',online:true,access:{ssh_user:'alice'}},{ip:'current',online:true,access:{ssh_user:'alice'}}];
  const exec=vi.fn(async(node)=>({success:true,stdout:JSON.stringify({last:{failed:0,checkedAt:1000,versions:node==='old'?{...versions,'@gregiteen/ssss-cli':'0.10.0'}:versions},default_plugin_gaps:[]})}));
  const startJob=vi.fn(async()=>({job:'20261129190000-0a1b2c3d',log:'job.log'}));
  const report=await updateMeshBrainPackages({version:versions['total-recall-brain'],versions,listNodes:()=>nodes,exec,startJob,now:()=>2000});
  expect(report.failed).toBe(4);
  expect(report.results.map(row=>[row.node,row.status])).toEqual([['phone','failed'],['no-address','failed'],['offline','failed'],['old','dispatched'],['current','verified']]);
  expect(report.results[0].error).toContain('no configured update transport');
  expect(report.results[1].error).toContain('no configured update transport');
  expect(report.results[2].error).toContain('offline');
  expect(startJob).toHaveBeenCalledTimes(1);
  expect(startJob.mock.calls[0][0]).toBe('old');
  expect(startJob.mock.calls[0][1]).toContain('--local-only');
  expect(startJob.mock.calls[0][1]).not.toContain('nohup');
  expect(exec.mock.calls.some(([node])=>['phone','no-address','self','offline'].includes(node))).toBe(false);
 });
 it('judges a peer by its own maintenance, not by its view of other peers',async()=>{
  const nodes=[{ip:'fleet',online:true,access:{ssh_user:'alice'}},{ip:'legacy',online:true,access:{ssh_user:'alice'}},{ip:'broken',online:true,access:{ssh_user:'alice'}}];
  const reports={
   // A peer whose only failures are its own pending dispatches to us is current.
   fleet:{failed:2,local_failed:0,mesh:{failed:2},checkedAt:1000,versions},
   // Reports written before local_failed existed fall back to subtracting mesh.
   legacy:{failed:1,mesh:{failed:1},checkedAt:1000,versions},
   broken:{failed:5,local_failed:3,mesh:{failed:2},checkedAt:1000,versions},
  };
  const exec=vi.fn(async(node)=>({success:true,stdout:JSON.stringify({last:reports[node],default_plugin_gaps:[]})}));
  const startJob=vi.fn(async()=>({job:'20261129190000-0a1b2c3d',log:'job.log'}));
  const report=await updateMeshBrainPackages({version:versions['total-recall-brain'],versions,listNodes:()=>nodes,exec,startJob,now:()=>2000});
  expect(report.results.map(row=>row.status)).toEqual(['verified','verified','dispatched']);
  expect(report.results[2].error).toContain('3 local maintenance failure');
  expect(report.failed).toBe(1);
 });
});
