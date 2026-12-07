/** Daemon-owned change detection for CLI inventories and every registered surface. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { listLocalBrains } from './brain-registry.mjs';
import { buildPluginCatalogWithProviders } from './plugin-catalog.mjs';
import { discoverPlugins, PACKAGE_ROOT } from './plugin-loader.mjs';
import { runBounded } from './startup-health.mjs';
import { logger } from './logger.mjs';

export async function cliInputFingerprint(root) {
  const hash=crypto.createHash('sha256');
  const add=file=>{try{const stat=fs.statSync(file);hash.update(`${file}:${stat.mtimeMs}:${stat.size}\n`);}catch{hash.update(`missing:${file}\n`);}};
  for(const file of ['bin/total-recall.mjs','src/core/cli-commands.mjs','src/core/cli-quick-reference.mjs'])add(path.join(PACKAGE_ROOT,file));
  const walk=directory=>{for(const item of fs.readdirSync(directory,{withFileTypes:true})){const file=path.join(directory,item.name);if(item.isDirectory())walk(file);else if(item.name.endsWith('.mjs'))add(file);}};
  walk(path.join(PACKAGE_ROOT,'src/cli'));
  hash.update((await buildPluginCatalogWithProviders(root)).fingerprint);
  for(const plugin of discoverPlugins(root)){add(plugin.manifestPath);if(plugin.manifest.cli?.handler)add(path.join(plugin.dir,plugin.manifest.cli.handler));}
  return hash.digest('hex');
}

export async function maintainCliSurfaces({brainDir,brains,force=false,run=runBounded,fingerprint=cliInputFingerprint}={}) {
  const results=[];
  // By default only the global brain: entry files are static and each repository reads its
  // rules and commands on demand, so the daemon never fans a refresh out across registered
  // repositories (ON-DEMAND-CONTEXT-01). An explicit brain list is still honoured.
  for(const brain of brains || listLocalBrains({globalBrainDir:brainDir}).filter(item=>item.kind==='global')) {
    if(!brain.exists || brain.enabled===false)continue;
    const root=brain.root || path.dirname(path.dirname(brain.brainDir));
    const file=path.join(brain.brainDir,'memory-derived/cli-maintenance.json');
    let previous;try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
    const current=await fingerprint(root);
    if(!force && previous?.fingerprint===current){results.push({root,status:'current'});continue;}
    const result=await run(process.execPath,[path.join(PACKAGE_ROOT,'bin/total-recall.mjs'),'plugin','refresh',...(brain.kind==='global'?['--global']:[])],{cwd:root,timeoutMs:600000,maxBytes:262144});
    if(result.code!==0){results.push({root,status:'failed',error:result.reason || (result.stderr || result.output)?.trim().slice(-1000) || `CLI compilation failed (exit ${result.code})`});continue;}
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const temp=`${file}.${process.pid}.tmp`;fs.writeFileSync(temp,JSON.stringify({fingerprint:current,compiledAt:new Date().toISOString()}));fs.renameSync(temp,file);
    results.push({root,status:'refreshed'});
  }
  return {ok:results.every(row=>row.status!=='failed'),results};
}

export function startCliSurfaceMaintenance({brainDir,intervalMs=30000}={}) {
  let busy=false;
  const tick=async()=>{if(busy)return;busy=true;try{const result=await maintainCliSurfaces({brainDir});if(!result.ok)logger.error('cli-maintenance',JSON.stringify(result));}catch(error){logger.error('cli-maintenance',error.message);}finally{busy=false;}};
  const timer=setInterval(tick,intervalMs);timer.unref?.();void tick();
  return {stop(){clearInterval(timer);}};
}
