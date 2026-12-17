// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {preparePnpmWorkspaceStage} from './staged-pnpm-dependencies.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';
import {dependencyStorageStatus,dependencyStorageMutationOwner,assertDependencyStoreIdle,dependencyStorageEnv} from './dependency-storage.mjs';
import {pnpmLaunchSpec} from './pnpm-launcher.mjs';
import {updateDiskPressure} from './update-disk-pressure.mjs';
import {hasPnpmPromotion} from './pnpm-promotion.mjs';

// Explicit real-store probe. Never run lifecycle scripts or publish its output.
it.skipIf(!process.env.TR_PNPM_DIAGNOSTIC_ROOT)('reports isolated frozen offline store admission and linking',async()=>{
  const root=fs.realpathSync(process.env.TR_PNPM_DIAGNOSTIC_ROOT);
  const storage=dependencyStorageStatus();
  expect(storage.configured).toBe(true);
  expect(updateDiskPressure(root,{operation:'pnpm-external-stage'})).toBe(null);
  const locks=[];
  const acquire=owner=>{
    const file=brainUpdateLockPath(owner),fd=acquireBrainUpdateLock(file,{waitMs:0});
    locks.push({file,fd});
  };
  let prepared,started=false,closed=false;
  try{
    acquire(root);
    expect(hasPnpmPromotion(root)).toBe(false);
    const owner=dependencyStorageMutationOwner({cwd:root});
    expect(owner).toBeTruthy();
    acquire(owner);
    assertDependencyStoreIdle(owner);
    prepared=preparePnpmWorkspaceStage(root,{stageParent:storage.root});
    const args=['--store-dir',storage.pnpm,'install','--frozen-lockfile','--offline','--frozen-store','--ignore-scripts','--reporter','ndjson'];
    const env={...dependencyStorageEnv(),CI:'true'};
    const launch=pnpmLaunchSpec('pnpm',args,{cwd:prepared.stage,env});
    const startedAt=Date.now();
    let outputBytes=0,lastOutput=null,tail='',timedOut=false,spawnError;
    const result=await new Promise(resolve=>{
      const child=spawn(launch.command,launch.args,{cwd:prepared.stage,env,detached:true,stdio:['ignore','pipe','pipe']});
      started=true;
      const collect=chunk=>{
        outputBytes+=chunk.length;lastOutput=Date.now();
        tail=(tail+chunk.toString()).slice(-32768);
      };
      child.stdout.on('data',collect);child.stderr.on('data',collect);
      child.on('error',error=>{spawnError=error.code??'spawn-error';});
      const timer=setTimeout(()=>{timedOut=true;try{process.kill(-child.pid,'SIGKILL');}catch{}},40000);
      child.on('close',(code,signal)=>{clearTimeout(timer);closed=true;resolve({code,signal});});
    });
    prepared.markInstallerComplete();
    const codes=[...new Set(tail.match(/\b(?:ERR_PNPM_[A-Z0-9_]+|SQLITE_[A-Z0-9_]+|EACCES|EROFS|ENOENT|ETIMEDOUT)\b/g)??[])];
    const eventNames=[...new Set(tail.split('\n').flatMap(line=>{try{const x=JSON.parse(line);return typeof x.name==='string'&&/^pnpm:[a-z0-9:_-]+$/i.test(x.name)?[x.name]:[];}catch{return [];}}))];
    const verificationEvents=tail.split('\n').flatMap(line=>{
      try{
        const event=JSON.parse(line);
        if(event.name!=='pnpm:lockfile-verification')return [];
        return [Object.fromEntries(Object.entries(event).filter(([key,value])=>['status','stage','level','total','verified','cached','skipped','durationMs'].includes(key)&&['string','number','boolean'].includes(typeof value)))];
      }catch{return [];}
    }).slice(-5);
    const materialized=prepared.workspaces.filter(rel=>fs.existsSync(path.join(prepared.stage,rel,'node_modules')));
    console.log('PNPM_DIAGNOSTIC '+JSON.stringify({ ...result,timedOut,spawnError,elapsedMs:Date.now()-startedAt,outputBytes,lastOutputAgeMs:lastOutput===null?null:Date.now()-lastOutput,codes,eventNames,verificationEvents,importers:prepared.workspaces.length,materializedImporters:materialized.length}));
    prepared.checkInputs();
    prepared.checkCandidateInputs();
    expect(hasPnpmPromotion(root)).toBe(false);
  }finally{
    try{if(prepared&&(!started||closed))prepared.dispose();}
    finally{for(const {file,fd} of locks.reverse()){fs.closeSync(fd);fs.unlinkSync(file);}}
  }
},65000);
