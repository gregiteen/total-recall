/** Recover only our own verified, clean, detached staging worktrees. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const prefix = root => '.total-recall-source-stage-' + digest(root).slice(0,24) + '-';
const marker = container => path.join(container, 'owner.json');
const candidate = container => path.join(container, 'checkout');
const alive = pid => { try { process.kill(pid,0); return true; } catch(error) { return error.code !== 'ESRCH'; } };
const secure = (stat,dir) => (dir ? stat.isDirectory() : stat.isFile()) && !stat.isSymbolicLink() &&
  (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077)));
const git = (root,args,exec=spawnSync) => {
  const result=exec('git',args,{cwd:root,encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024});
  if (result.status!==0) throw new Error(result.error?.message || result.stderr?.trim() || 'git command failed');
  return result.stdout?.trim() || '';
};
const commonDir = (root,exec) => fs.realpathSync(path.resolve(root,git(root,['rev-parse','--git-common-dir'],exec)));
function read(container,root) {
  const stat=fs.lstatSync(container);
  if(!secure(stat,true)||!secure(fs.lstatSync(marker(container)),false))throw new Error('Unsafe source staging ownership');
  const r=JSON.parse(fs.readFileSync(marker(container),'utf8'));
  if(r.version!==1||r.owner!==digest(root)||r.dev!==String(stat.dev)||r.ino!==String(stat.ino)||
    !Number.isSafeInteger(r.pid)||r.pid<1||!(/^[a-f0-9]{40}$/.test(r.commit))||!['creating','ready'].includes(r.phase))
    throw new Error('Unverified source staging ownership');
  return r;
}
function write(container,record){
  const temp=marker(container)+'.'+crypto.randomUUID();
  try{fs.writeFileSync(temp,JSON.stringify(record),{mode:0o600,flag:'wx'});fs.renameSync(temp,marker(container));}
  finally{fs.rmSync(temp,{force:true});}
}

export function allocateSourceWorktree(root,commit){
  const container=fs.mkdtempSync(path.join(path.dirname(root),prefix(root)));
  try{
    const stat=fs.lstatSync(container);
    write(container,{version:1,owner:digest(root),pid:process.pid,dev:String(stat.dev),ino:String(stat.ino),commit,phase:'creating'});
    return {container,candidate:candidate(container)};
  }catch(error){fs.rmSync(container,{recursive:true,force:true});throw error;}
}
export function markSourceWorktreeReady(root,stage){
  const r=read(stage.container,root);
  if(r.pid!==process.pid)throw new Error('Cannot mark another process’s worktree ready');
  write(stage.container,{...r,phase:'ready'});
}

export function removeVerifiedSourceWorktree(root,container,{exec=spawnSync,ownedBySelf=false}={}){
  const record=read(container,root),dir=candidate(container);
  if(record.pid!==process.pid || !ownedBySelf){if(alive(record.pid))throw new Error('Source staging owner remains active');}
  if(record.phase!=='ready')throw new Error('Source checkout creation unverified');
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||stat.isSymbolicLink()||commonDir(dir,exec)!==commonDir(root,exec))throw new Error('Worktree repository identity changed');
  if(git(dir,['rev-parse','HEAD'],exec)!==record.commit || git(dir,['rev-parse','--abbrev-ref','HEAD'],exec)!=='HEAD')throw new Error('Worktree commit or branch changed');
  if(git(dir,['status','--porcelain','--untracked-files=all','--ignored=matching'],exec))throw new Error('Worktree contains local changes or artifacts');
  // No force or broad prune: Git independently rejects a locked or dirty worktree.
  git(root,['worktree','remove',dir],exec);
  fs.unlinkSync(marker(container));
  fs.rmdirSync(container);
}
export function recoverAbandonedSourceWorktrees(root,{exec=spawnSync}={}){
  const report={removed:[],retained:[]};
  for(const entry of fs.readdirSync(path.dirname(root),{withFileTypes:true})){
    if(!entry.name.startsWith(prefix(root)))continue;
    const container=path.join(path.dirname(root),entry.name);
    try{
      const record=read(container,root);
      if(alive(record.pid))continue;
      removeVerifiedSourceWorktree(root,container,{exec});
      report.removed.push(container);
    }catch(error){report.retained.push({container,reason:error.message});}
  }
  return report;
}
