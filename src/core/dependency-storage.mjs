/** Host-local dependency storage. Never silently recreate a missing external volume. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { packageManagerSpawnSync } from './pnpm-launcher.mjs';

export function dependencyStorageFile(env = process.env) {
  const home = env.HOME || os.homedir();
  const config = env.XDG_CONFIG_HOME || path.join(home, '.config');
  if (!path.isAbsolute(config)) throw new Error('Host configuration directory must be absolute');
  return path.join(config, 'total-recall', 'dependency-storage.json');
}

function verifyRoot(root, {home = os.homedir(), device = p => fs.statSync(p).dev} = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\r\n\0]/.test(root)) throw new Error('Dependency storage must be an absolute directory path');
  const real = fs.realpathSync(root);
  if (real !== path.resolve(root) || !fs.lstatSync(real).isDirectory()) throw new Error('Dependency storage root must be a real directory');
  if (device(real) === device(home)) throw new Error('Configured dependency storage is not on a separate mounted volume');
  fs.accessSync(real, fs.constants.W_OK);
  return real;
}

function pathsFor(root, {create = false, device = p => fs.statSync(p).dev} = {}) {
  const paths = {npm: path.join(root,'npm'), pnpm: path.join(root,'pnpm')};
  for (const directory of Object.values(paths)) {
    if (create && !fs.existsSync(directory)) fs.mkdirSync(directory, {mode:0o700});
    if (!fs.lstatSync(directory).isDirectory() || fs.realpathSync(directory) !== directory || device(directory) !== device(root)) {
      throw new Error('Dependency storage subdirectory is not on the configured volume');
    }
    fs.accessSync(directory, fs.constants.W_OK);
  }
  return paths;
}

/** Explicit existing hot cache on the home volume. Never create or move it implicitly. */
export function verifyFastPnpmStore(directory, {home=os.homedir(), device=p=>fs.statSync(p).dev}={}) {
  if(typeof directory!=='string'||!path.isAbsolute(directory)||/[\r\n\0]/.test(directory)) throw new Error('Fast pnpm store must be an absolute path');
  if(fs.realpathSync(directory)!==directory||!fs.lstatSync(directory).isDirectory()||device(directory)!==device(home)) throw new Error('Fast pnpm store must be a physical directory on the home volume');
  fs.accessSync(directory,fs.constants.W_OK);
  return directory;
}

export function dependencyStorageStatus({env = process.env, home = env.HOME || os.homedir(), device} = {}) {
  const file = dependencyStorageFile(env);
  let policy;
  try { policy = JSON.parse(fs.readFileSync(file,'utf8')); }
  catch(error) { if(error.code === 'ENOENT') return {configured:false}; throw new Error('Invalid dependency storage configuration'); }
  if (policy.version !== 1 || typeof policy.root !== 'string') throw new Error('Invalid dependency storage configuration');
  const root = verifyRoot(policy.root,{home,device});
  const stores = pathsFor(root,{device});
  const diskBudget = policy.diskBudget;
  if (diskBudget !== undefined) {
    if (!diskBudget || typeof diskBudget !== 'object' || Array.isArray(diskBudget) ||
        Object.keys(diskBudget).some(key=>!['reserveGiB','minimumStageGiB','cacheReserveGiB'].includes(key))) throw new Error('Invalid dependency disk budget');
    for (const [key,min] of Object.entries({reserveGiB:10,minimumStageGiB:4,cacheReserveGiB:8})) {
      const value = diskBudget[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > 1024)) throw new Error('Invalid dependency disk budget: '+key);
    }
  }
  const fastPnpm = policy.fastPnpm === undefined ? undefined : verifyFastPnpmStore(policy.fastPnpm,{home,device});
  if (policy.fastPnpmMode!==undefined && (!fastPnpm || !['frozen','hydrate'].includes(policy.fastPnpmMode))) throw new Error('Invalid fast pnpm mode');
  return {configured:true,root,...stores,...(diskBudget===undefined?{}:{diskBudget}),...(fastPnpm===undefined?{}:{fastPnpm,fastPnpmMode:policy.fastPnpmMode??'frozen'})};
}

export function configureDependencyStorage(root, {env=process.env,home=env.HOME||os.homedir(),device,fastPnpm,fastPnpmMode}={}) {
  root=verifyRoot(root,{home,device});
  pathsFor(root,{create:true,device});
  const file=dependencyStorageFile(env);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  let prior;
  try { prior=JSON.parse(fs.readFileSync(file,'utf8')); } catch(error) { if(error.code!=='ENOENT')throw error; }
  const hot = fastPnpm === undefined ? prior?.fastPnpm : fastPnpm;
  if(hot!==undefined && hot!==null) verifyFastPnpmStore(hot,{home,device});
  const hotMode=fastPnpmMode??prior?.fastPnpmMode??'frozen';
  if(!['frozen','hydrate'].includes(hotMode) || (fastPnpmMode!==undefined && hot==null)) throw new Error('Invalid fast pnpm mode');
  const temporary=file+'.'+crypto.randomUUID();
  try {
    fs.writeFileSync(temporary,JSON.stringify({version:1,root,...(prior?.diskBudget!==undefined?{diskBudget:prior.diskBudget}:{}),...(hot==null?{}:{fastPnpm:hot,fastPnpmMode:hotMode})},null,2)+'\n',{mode:0o600,flag:'wx'});
    fs.renameSync(temporary,file);
  } finally {fs.rmSync(temporary,{force:true});}
  return dependencyStorageStatus({env,home,device});
}

/** Use the configured npm content cache and pnpm store even when a harness
 * inherits a stale cache environment variable. Do not alter another project's
 * package-manager selection, lockfile, or virtual-store policy.
 */
export function dependencyStorageEnv(env=process.env,options={}) {
  const status=dependencyStorageStatus({env,...options});
  if(!status.configured)return env;
  const {NPM_CONFIG_CACHE,npm_config_cache,PNPM_CONFIG_STORE_DIR,pnpm_config_store_dir,NPM_CONFIG_STORE_DIR,npm_config_store_dir,...rest}=env;
  return {...rest,npm_config_cache:status.npm};
}

/** pnpm 12 does not honor npm_config_store_dir; use its real CLI flag. */
export function dependencyStoragePnpmArgs(args, env=process.env, options={}) {
  const status=dependencyStorageStatus({env,...options});
  const selected=options.preferFast && status.fastPnpm ? status.fastPnpm : status.pnpm;
  return status.configured ? ['--store-dir',selected,...args] : args;
}

/** Same store mutation owner used by Plugin Manager. Its canonical lock
 * serializes managed pnpm writes across Core versions and project roots. */
export function dependencyStorageMutationOwner({env=process.env,cwd=process.cwd(),exec=packageManagerSpawnSync,storage=dependencyStorageStatus,preferFast=false}={}) {
  const status=storage({env});
  if(!status.configured)return null;
  const selected=preferFast && status.fastPnpm ? status.fastPnpm : status.pnpm;
  const query=exec('pnpm',['--store-dir',selected,'store','path'],{
    cwd,env,encoding:'utf8',timeout:15000,maxBuffer:65536,
  });
  const store=query.stdout?.trim();
  if(query.status!==0||!path.isAbsolute(store||'')||path.dirname(store)!==selected||!/^v\d+$/.test(path.basename(store))) {
    throw new Error('Unable to verify the configured pnpm store for mutation');
  }
  const stat=fs.lstatSync(store,{throwIfNoEntry:false});
  if(stat&&(!stat.isDirectory()||fs.realpathSync(store)!==store))throw new Error('Unsafe pnpm store mutation path');
  return path.join(store,'links','.tr-store-mutation');
}

/** Older or manually invoked pnpm processes may not honor the managed
 * mutation lock. Check the native content index while holding that lock.
 * Fail closed when ownership cannot be established. */
export function assertDependencyStoreIdle(mutationOwner,{exec=packageManagerSpawnSync,exists=p=>fs.lstatSync(p,{throwIfNoEntry:false}),platform=process.platform}={}) {
  if(!mutationOwner)return;
  if(path.basename(mutationOwner)!=='.tr-store-mutation'||path.basename(path.dirname(mutationOwner))!=='links')throw new Error('Invalid shared store mutation owner');
  const store=path.dirname(path.dirname(mutationOwner));
  const files=['index.db','index.db-wal','index.db-shm'].map(name=>path.join(store,name)).filter(exists);
  if(!files.length)return;
  if(platform==='win32')throw new Error('Shared pnpm store ownership inventory unavailable on Windows');
  const result=exec('lsof',['-nP','-Fpn',...files],{encoding:'utf8',timeout:30000,maxBuffer:2*1024*1024});
  if(result.error||![0,1].includes(result.status)||result.stderr?.trim())throw new Error('Shared pnpm store ownership inventory unavailable');
  const pids=[...new Set((result.stdout||'').split('\n').filter(line=>/^p[1-9]\d*$/.test(line)).map(line=>line.slice(1)))];
  if(pids.length)throw new Error('Shared pnpm store index in use by PID(s) '+pids.join(', '));
  if(result.status===0)throw new Error('Shared pnpm store ownership inventory ambiguous');
}
