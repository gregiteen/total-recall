// @vitest-environment node
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {npmStagePrefix,pnpmStagePrefix,registerNpmStage,markNpmInstallerComplete,recoverAbandonedNpmStages,recoverAbandonedPnpmStages} from './npm-stage-recovery.mjs';

const moduleUrl = new URL('./npm-stage-recovery.mjs',import.meta.url).href;
const script = `import fs from 'node:fs'; import path from 'node:path';
import {npmStagePrefix,pnpmStagePrefix,registerNpmStage,markNpmInstallerComplete} from ${JSON.stringify(moduleUrl)};
const [root,phase,manager] = process.argv.slice(1);
const stage = fs.mkdtempSync(path.join(path.dirname(root),(manager==='pnpm'?pnpmStagePrefix:npmStagePrefix)(root)));
registerNpmStage(stage,root);
fs.writeFileSync(path.join(stage,'fixture'),'data');
if(phase==='complete')markNpmInstallerComplete(stage,root);
console.log(stage);
if(phase==='hold')setInterval(()=>{},1000);
`;
describe('conservative abandoned npm stage recovery',()=>{
  let tmp,root;
  beforeEach(()=>{
    tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-stage-recovery-')));
    root=path.join(tmp,'repo');fs.mkdirSync(root);
  });
  afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const create=(phase,manager='npm')=>{
    const r=spawnSync(process.execPath,['--input-type=module','-e',script,root,phase,manager],{encoding:'utf8'});
    expect(r.status,r.stderr).toBe(0);
    return r.stdout.trim();
  };
  it('removes only completed abandoned stages and preserves incomplete or foreign stages',()=>{
    const complete=create('complete'),incomplete=create('incomplete');
    const foreign=path.join(tmp,'other-repo');fs.mkdirSync(foreign);
    const other=fs.mkdtempSync(path.join(tmp,npmStagePrefix(foreign)));
    registerNpmStage(other,foreign);markNpmInstallerComplete(other,foreign);
    const report=recoverAbandonedNpmStages(root);
    expect(report.removed).toEqual([complete]);
    expect(report.retained).toEqual([{stage:incomplete,reason:'installer-completion-unverified'}]);
    expect(fs.existsSync(complete)).toBe(false);
    expect(fs.readFileSync(path.join(incomplete,'fixture'),'utf8')).toBe('data');
    expect(fs.existsSync(other)).toBe(true);
  });
  it('recovers completed pnpm stages only after journal removal, never incomplete stages',()=>{
    const complete=create('complete','pnpm'),incomplete=create('incomplete','pnpm'),npm=create('complete');
    const journal=path.join(root,'.total-recall-pnpm-promotion.json');
    fs.writeFileSync(journal,'{}');
    expect(recoverAbandonedPnpmStages(root)).toMatchObject({pendingPromotion:true,removed:[]});
    expect(fs.existsSync(complete)).toBe(true);
    fs.unlinkSync(journal);
    expect(recoverAbandonedPnpmStages(root)).toEqual({removed:[complete],retained:[{stage:incomplete,reason:'installer-completion-unverified'}]});
    expect(fs.existsSync(npm)).toBe(true);
    expect(fs.existsSync(incomplete)).toBe(true);
  });
  it('never deletes a live stage and retains a killed installer with unverified completion',async()=>{
    const child=spawn(process.execPath,['--input-type=module','-e',script,root,'hold'],{stdio:['ignore','pipe','pipe']});
    const exited=once(child,'exit');
    try {
      const stage=await new Promise((resolve,reject)=>{
        let out='';child.stdout.on('data',chunk=>{out+=chunk;if(out.includes('\n'))resolve(out.trim());});
        child.once('error',reject);
      });
      expect(recoverAbandonedNpmStages(root)).toEqual({removed:[],retained:[]});
      child.kill('SIGKILL');await exited;
      expect(recoverAbandonedNpmStages(root)).toEqual({removed:[],retained:[{stage,reason:'installer-completion-unverified'}]});
      expect(fs.existsSync(stage)).toBe(true);
    } finally {if(child.exitCode===null&&!child.signalCode){child.kill('SIGKILL');await exited;}}
  },10000);
  it('does not follow an attacker-created symlink or delete an unverified directory',()=>{
    const precious=path.join(tmp,'precious');fs.mkdirSync(precious);fs.writeFileSync(path.join(precious,'keep'),'keep');
    const link=path.join(tmp,npmStagePrefix(root)+'link');fs.symlinkSync(precious,link,'dir');
    const unknown=fs.mkdtempSync(path.join(tmp,npmStagePrefix(root)));
    const report=recoverAbandonedNpmStages(root);
    expect(report.removed).toEqual([]);
    expect(report.retained.map(r=>r.stage).sort()).toEqual([link,unknown].sort());
    expect(fs.readFileSync(path.join(precious,'keep'),'utf8')).toBe('keep');
    expect(fs.existsSync(unknown)).toBe(true);
  });
});
