/** Admission for trusted release artifacts on a memory-only daemon host. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {resolveDaemonMode,readDaemonRuntimeMode} from './daemon-memory-mode.mjs';
import {globalBrainDirFor} from './brain-registry.mjs';

export function requiredReleaseDaemonMode(brainDir=globalBrainDirFor(), env=process.env) {
  const configured=resolveDaemonMode(brainDir,env.TR_DAEMON_MODE);
  if(configured==='memory-only')return configured;
  const pidFile=path.join(brainDir,'daemon.pid');
  try {
    const pid=Number(fs.readFileSync(pidFile,'utf8').trim());
    if(Number.isSafeInteger(pid)&&pid>0&&readDaemonRuntimeMode(pidFile,pid)==='memory-only'){
      let live;
      try{process.kill(pid,0);live=true;}
      catch(error){live=error.code!=='ESRCH';}
      if(live)throw new Error('A restricted daemon is running without a persistent restriction; retain the existing runtime until its restart configuration is verified');
    }
  }catch(error){if(error.code!=='ENOENT')throw error;}
  return 'full';
}

export function verifyRestrictedRelease(directory,{requiredMode,brainDir,env=process.env}={}) {
  if((requiredMode||requiredReleaseDaemonMode(brainDir,env))!=='memory-only')return;
  const source=path.join(directory,'src/core/daemon-memory-mode.mjs');
  const entry=fs.readFileSync(path.join(directory,'src/core/daemon-loop.mjs'),'utf8');
  // A mode helper alone is insufficient: require the daemon integration.
  if(!entry.includes('resolveDaemonMode(')||!entry.includes('recordDaemonRuntimeMode(')||!entry.includes('runMemoryMaintenanceLoop('))
    throw new Error('Restricted daemon release lacks runtime mode integration');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'tr-restricted-release-'));
  try{
    const probe=`
      import fs from 'node:fs';import path from 'node:path';import {pathToFileURL} from 'node:url';
      const [file,brain]=process.argv.slice(1);
      const m=await import(pathToFileURL(file).href);
      fs.mkdirSync(path.join(brain,'config'),{recursive:true});
      const config=path.join(brain,'config','daemon-mode');
      fs.writeFileSync(config,'memory-only\\n');
      if(m.resolveDaemonMode(brain,undefined)!=='memory-only'||m.resolveDaemonMode(brain,'full')!=='memory-only')throw Error('restriction lost');
      const pid=path.join(brain,'daemon.pid');fs.writeFileSync(pid,String(process.pid));
      m.recordDaemonRuntimeMode(pid,'memory-only');
      if(m.readDaemonRuntimeMode(pid,process.pid)!=='memory-only')throw Error('receipt missing');
      fs.writeFileSync(config,'invalid');
      let denied=false;try{m.resolveDaemonMode(brain,'full');}catch{denied=true;}
      if(!denied)throw Error('invalid configuration accepted');
      console.log('restricted-release-ok');
    `;
    const result=spawnSync(process.execPath,['--input-type=module','-e',probe,source,temp],{
      cwd:temp,env:{HOME:temp,TMPDIR:temp,PATH:env.PATH||''},encoding:'utf8',timeout:10000,maxBuffer:65536
    });
    if(result.status!==0||result.stdout.trim()!=='restricted-release-ok')throw new Error('Restricted daemon release did not pass isolated mode and receipt checks');
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
}
