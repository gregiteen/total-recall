/** Source-checkout runtime admission. No npm dependencies: run before the
 * server or daemon imports the mutable application dependency graph. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { brainUpdateLockPath, acquireBrainUpdateLock } from './brain-update-lock.mjs';

const pendingName = 'tr-dependency-publication-pending.json';
const leaseName = 'tr-source-runtime-leases';
const alive = pid => { try { process.kill(pid,0); return true; } catch(error) { return error.code !== 'ESRCH'; } };

function gitPath(root,name) {
  const result=spawnSync('git',['rev-parse','--git-path',name],{cwd:root,encoding:'utf8',timeout:5000});
  if(result.status!==0||!result.stdout?.trim())throw new Error('Cannot verify source checkout runtime state');
  return path.resolve(root,result.stdout.trim());
}
function isCheckout(root){return Boolean(fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false}));}
function secure(file,directory){
  const stat=fs.lstatSync(file);
  if(!(directory?stat.isDirectory():stat.isFile())||stat.isSymbolicLink()||
    (process.platform!=='win32'&&(stat.uid!==process.getuid()||(stat.mode&0o077))))throw new Error('Unsafe source runtime lease path');
}
function leaseDirectory(root,{create=false}={}){
  const dir=gitPath(root,leaseName);
  if(create){try{fs.mkdirSync(dir,{mode:0o700});}catch(error){if(error.code!=='EEXIST')throw error;}}
  if(!fs.lstatSync(dir,{throwIfNoEntry:false}))return null;
  secure(dir,true);
  return dir;
}

/** Called while holding the shared update lock. Unknown lease records block
 * publication, while dead, well-formed PID records can be safely removed. */
export function sourceRuntimeLeasesActive(directory){
  try{
    const root=fs.realpathSync(directory);
    if(!isCheckout(root))return false;
    const dir=leaseDirectory(root);
    if(!dir)return false;
    for(const name of fs.readdirSync(dir)){
      const match=/^([1-9][0-9]*)\.lease$/.exec(name);
      if(!match)return true;
      const file=path.join(dir,name);secure(file,false);
      const pid=Number(match[1]), record=JSON.parse(fs.readFileSync(file,'utf8'));
      if(!Number.isSafeInteger(pid)||record.pid!==pid||record.root!==root)return true;
      if(alive(pid))return true;
      fs.unlinkSync(file);
    }
    return false;
  }catch{return true;}
}

const registered=new Map();
export function acquireSourceRuntimeLease(directory){
  const root=fs.realpathSync(directory);
  if(fs.lstatSync(path.join(root,'.total-recall-pnpm-promotion.json'),{throwIfNoEntry:false}))throw new Error('Workspace dependency promotion is incomplete; recover it before starting services');
  // Packaged installations have no source checkout to fast-forward.
  if(!isCheckout(root))return ()=>{};
  if(registered.has(root))return registered.get(root);
  const lock=brainUpdateLockPath(root);
  const fd=acquireBrainUpdateLock(lock,{waitMs:0});
  let file;
  try{
    if(fs.lstatSync(path.join(root,'.total-recall-pnpm-promotion.json'),{throwIfNoEntry:false}))throw new Error('Workspace dependency promotion is incomplete; recover it before starting services');
    if(fs.lstatSync(gitPath(root,pendingName),{throwIfNoEntry:false}))throw new Error('Source dependency publication is incomplete; repair it before starting services');
    const dir=leaseDirectory(root,{create:true});
    file=path.join(dir,process.pid+'.lease');
    fs.writeFileSync(file,JSON.stringify({pid:process.pid,root}),{mode:0o600,flag:'wx'});
    const release=()=>{
      if(registered.get(root)!==release)return;
      registered.delete(root);
      try{fs.unlinkSync(file);}catch{}
      process.removeListener('exit',release);
    };
    registered.set(root,release);
    process.once('exit',release);
    return release;
  }finally{fs.closeSync(fd);fs.unlinkSync(lock);}
}
