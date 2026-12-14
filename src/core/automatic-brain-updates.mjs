import { maintainPortableSkills } from './portable-skills-maintenance.mjs';
/** The existing TR daemon maintains both published brain packages, not only TR. */
import fs from 'node:fs';
import path from 'node:path';
import { updateDiskPressure } from './update-disk-pressure.mjs';
import { updateAllBrains } from './brain-updates.mjs';
import { isPackageAutoUpdateEnabled } from './package-auto-update.mjs';
import { maintainCliSurfaces } from './cli-maintenance.mjs';
import { runBounded, cliEntry } from './startup-health.mjs';
import { logger } from './logger.mjs';
import { readProcessCommand, shouldHonorPidLock } from './pid-lock.mjs';
import { updateGlobalBrainPackages } from './global-brain-updates.mjs';
import { updateMeshBrainPackages } from './mesh-brain-updates.mjs';
import { updateSourceBrainPackages } from './source-brain-updates.mjs';
import { updateInstalledPlugins } from './plugin-updates.mjs';
import { runningServerStatus } from './running-server.mjs';
import { replaceStaleServer } from './server-restart.mjs';
import { handOffDefaultsToRelease } from './release-defaults-handoff.mjs';
import { findDefaultPluginGaps } from './required-plugins.mjs';

const maintenancePressure = check => check(path.resolve(path.dirname(cliEntry), '..'));

export function automaticUpdateStatus(brainDir) {
  let last;
  try { last=JSON.parse(fs.readFileSync(path.join(brainDir,'memory-derived/automatic-brain-updates.json'),'utf8')); } catch {}
  return {enabled:isPackageAutoUpdateEnabled(), intervalMs:60*60*1000, capabilities:{automaticLocalUpdate:true},
    pressure:updateDiskPressure(brainDir) || maintenancePressure(updateDiskPressure),
    default_plugin_gaps:findDefaultPluginGaps(), last:last || null};
}

// Keep synchronous package-manager work outside the daemon's event loop. This
// timer runs even when the task queue is empty; it does not create a scheduler.
export function startAutomaticBrainUpdates({brainDir,intervalMs=60*60*1000,run=runBounded,onError=message=>logger.error('automatic-brain-updates',message)}={}) {
  let busy=false,stopped=false;
  const tick=async()=>{
    if(busy || stopped)return;
    busy=true;
    try {
      const result=await run(process.execPath,[cliEntry,'update','--automatic','--json'],{cwd:path.resolve(brainDir,'../../..'),timeoutMs:55*60*1000,maxBytes:8*1024*1024});
      if(result.code!==0)onError(result.reason || result.output || 'Automatic update failed');
    } catch(error){onError(error.message);} finally{busy=false;}
  };
  // Wake frequently enough to retry failures; successful checks remain hourly.
  const timer=setInterval(tick,Math.min(intervalMs,5*60*1000));timer.unref?.();void tick();
  return {tick,stop(){stopped=true;clearInterval(timer);}};
}

export async function runAutomaticBrainUpdates({brainDir,fleet=false,force=false,skipThrottle=false,intervalMs=60*60*1000,update=updateAllBrains,compile=maintainCliSurfaces,globalUpdate=updateGlobalBrainPackages,meshUpdate=updateMeshBrainPackages,sourceUpdate=updateSourceBrainPackages,pluginUpdate=updateInstalledPlugins,defaultsHandoff=handOffDefaultsToRelease,skillMaintenance=maintainPortableSkills,serverCheck=runningServerStatus,replaceServer=replaceStaleServer,inspectDefaults=findDefaultPluginGaps,now=Date.now,diskPressure=updateDiskPressure}={}) {
  if(!force && !isPackageAutoUpdateEnabled())return {skipped:true,reason:'disabled',results:[]};
  const pressureHold=()=>{
    const pressure=diskPressure(brainDir) || maintenancePressure(diskPressure);
    if(!pressure)return null;
    logger.info('automatic-brain-updates', `Deferred package maintenance: ${pressure.reason}, available=${pressure.freeBytes}, minimum=${pressure.minimumFreeBytes}`);
    return {skipped:true,reason:pressure.reason,pressure,results:[]};
  };
  let hold=pressureHold();
  if(hold)return hold;
  const file=path.join(brainDir,'memory-derived/automatic-brain-updates.json');
  let saved;try{saved=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
  // Fast retry is for this machine's own failures. A peer with no update transport fails every
  // run, and counting it made maintenance run back to back forever.
  const priorFailure=saved?.local_failed??saved?.failed;
  const delay=priorFailure?Math.min(intervalMs,5*60*1000):intervalMs;
  // New on-disk drift invalidates a successful receipt, while repeated failures retain backoff.
  if(!force && !skipThrottle && saved?.checkedAt && now()>=saved.checkedAt && now()-saved.checkedAt<delay
    && (priorFailure || inspectDefaults().length===0))return {skipped:true,reason:'throttled',results:[]};
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const lock=`${file}.lock`;
  let fd;
  if(fs.existsSync(lock)){
    const text=fs.readFileSync(lock,'utf8');
    const verdict=Number(text)===process.pid ? {honor:true} : shouldHonorPidLock(Number(text),{isAlive:pid=>{try{process.kill(pid,0);return true;}catch{return false;}},readCommand:readProcessCommand,entryHint:'total-recall'});
    if(!verdict.honor && fs.readFileSync(lock,'utf8')===text)fs.unlinkSync(lock);
  }
  try {fd=fs.openSync(lock,'wx',0o600);fs.writeFileSync(fd,String(process.pid));}
  catch(error){if(error.code==='EEXIST')return {skipped:true,reason:'maintenance-already-running',failed:1,results:[]};throw error;}
  try {
    let report;
    try {
      hold=pressureHold();
      if(hold)return hold;
      const summary=await update({brainDir,dryRun:false,ensureDefaults:true,automatic:true,diskPressure});
      hold=pressureHold();
      if(hold)return {...hold,results:summary.results};
      const global=summary.versions?await globalUpdate({versions:summary.versions,brainDir}):{failed:1,results:[],error:'Cannot maintain global packages without verified published versions'};
      hold=pressureHold();
      if(hold)return {...hold,results:summary.results,global};
      const sources=summary.versions?await sourceUpdate({brainDir,versions:summary.versions}):{failed:1,results:[]};
      hold=pressureHold();
      if(hold)return {...hold,results:summary.results,global,sources};
      // The defaults above came from the running code, which is the release being replaced. A newer
      // release installed just now refreshes them with its own code and bundled copies, this pass.
      const defaults=await defaultsHandoff({global,sources});
      hold=pressureHold();
      if(hold)return {...hold,results:summary.results,global,sources,defaults};
      // The shared plugin folder follows the source each plugin was installed from (git, mesh peer, directory).
      const plugins=await pluginUpdate({roots:[path.resolve(brainDir,'../../..')],automatic:true});
      hold=pressureHold();
      if(hold)return {...hold,results:summary.results,global,sources,defaults,plugins};
      const mesh=fleet && summary.versions?await meshUpdate({versions:summary.versions,version:summary.versions['total-recall-brain']}):{failed:0,results:[],scope:'local-only'};
      const changed=summary.updated>0 || plugins.updated>0 || defaults.status==='refreshed' || global.results.some(row=>row.status==='updated') || sources.results.some(row=>row.status==='updated') || JSON.stringify(saved?.versions)!==JSON.stringify(summary.versions);
      const skills=await skillMaintenance({brainDir});
      const surfaces=await compile({brainDir,force:changed || skills.updated > 0});
      // Last, so a replaced server starts on everything this run moved. Where maintenance cannot
      // replace it, a lagging server is reported and not counted as a failure, which would retry
      // every five minutes for nothing: in production that is a deploy decision. Where it can, a
      // hold or a failed attempt is this machine's own failure, which is what makes a peer dispatch it again.
      let server=await serverCheck({brainDir,latest:summary.versions?.['total-recall-brain']});
      if(server.status==='stale')server=await replaceServer({brainDir,server,globalRoot:global.root,previous:saved?.server});
      if(server.status==='stale' || server.status==='down')logger.error('automatic-brain-updates',`Running server: ${server.replacement?.reason || server.reason}`);
      const serverFailed=['held','failed'].includes(server.replacement?.state)?1:0;
      // local_failed is this node's own maintenance. Peers judge a node by it, not by
      // `failed`, which also counts the node's view of its peers: judging by that made
      // every fleet pass mark every peer failed forever, each because the others had.
      const local_failed=(summary.failed || 0)+global.failed+sources.failed+(defaults.status==='failed'?1:0)+plugins.failed+(skills.failed || 0)+(surfaces.ok?0:surfaces.results.filter(row=>row.status==='failed').length)+serverFailed;
      report={...summary,global,sources,defaults,plugins,mesh,server,skills,surfaces,local_failed,failed:local_failed+mesh.failed,checkedAt:now()};
    }catch(error){report={failed:1,error:error.message,checkedAt:now(),results:[]};}
    const temporary=`${file}.${process.pid}.tmp`;fs.writeFileSync(temporary,JSON.stringify(report,null,2));fs.renameSync(temporary,file);
    return report;
  } finally {fs.closeSync(fd);fs.unlinkSync(lock);}
}
