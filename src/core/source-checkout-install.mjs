/** Dependency-changing git releases are prepared before touching the checkout. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { brainUpdateLockPath, acquireBrainUpdateLock } from './brain-update-lock.mjs';
import { updateDiskPressure } from './update-disk-pressure.mjs';
import { dependencyStorageEnv } from './dependency-storage.mjs';
import { npmTreeMatchesLock } from './ensure-dependencies.mjs';
import { prepareNpmStage, validateNpmStage, publishNpmStage } from './staged-npm-dependencies.mjs';
import { markNpmInstallerComplete, recoverAbandonedNpmStages } from './npm-stage-recovery.mjs';
import { verifyRestrictedRelease } from './restricted-release-admission.mjs';
import { sourceRuntimeLeasesActive } from './source-runtime-guard.mjs';
import { allocateSourceWorktree, markSourceWorktreeReady, removeVerifiedSourceWorktree, recoverAbandonedSourceWorktrees } from './source-worktree-recovery.mjs';

export function sourceRuntimeActive(directory, { exec = spawnSync, platform = process.platform } = {}) {
  const read = (binary,args) => exec(binary,args,{encoding:'utf8',timeout:5000});
  const listed = read('pgrep',['-f','src/server/(index|memory-server)\\.mjs|src/core/(daemon-loop|dream)\\.mjs|bin/total-recall\\.mjs start']);
  if (listed.status === 1) return false;
  if (listed.status !== 0) return true;
  let real; try { real = fs.realpathSync(directory); } catch { real = directory; }
  const within = value => value === directory || value === real || value.startsWith(directory + path.sep) || value.startsWith(real + path.sep);
  for (const pid of String(listed.stdout || '').split(/\s+/).filter(Boolean)) {
    const args = read('ps',['-o','args=','-p',pid]);
    if (args.status !== 0) return true;
    const prefix = /(\S*)(?:src\/server\/(?:index|memory-server)\.mjs|src\/core\/(?:daemon-loop|dream)\.mjs|bin\/total-recall\.mjs start)/.exec(args.stdout || '')?.[1];
    if (prefix === undefined) continue;
    if (prefix.startsWith('/')) { if (within(prefix.replace(/\/+$/,''))) return true; continue; }
    const cwd = platform === 'linux' ? read('readlink',[`/proc/${pid}/cwd`]) : read('lsof',['-a','-p',pid,'-d','cwd','-Fn']);
    if (cwd.status !== 0) return true;
    const dir = platform === 'linux' ? String(cwd.stdout || '').trim() : /^n(.+)$/m.exec(cwd.stdout || '')?.[1];
    if (!dir || within(dir)) return true;
  }
  return false;
}

const pendingName = 'tr-dependency-publication-pending.json';

export function sourceDependencyPublicationPending(root) {
  const result = spawnSync('git',['rev-parse','--git-path',pendingName],{cwd:root,encoding:'utf8',timeout:5000});
  if (result.status !== 0 || !result.stdout?.trim()) return false;
  return fs.existsSync(path.resolve(root,result.stdout.trim()));
}

const cleanEnv = env => {
  const { NODE_ENV, npm_config_omit, NPM_CONFIG_OMIT, npm_config_production, NPM_CONFIG_PRODUCTION, ...kept } = env;
  return dependencyStorageEnv(kept);
};
export function installSourceDependencies(directory, { commit, exec = spawnSync, serving = sourceRuntimeActive, diskPressure = updateDiskPressure, publish = publishNpmStage, brainDir } = {}) {
  let root, lock, fd, candidate, sourceStage, prepared, merged = false, installerComplete = false, recovery, worktreeRecovery;
  const command = (binary,args,cwd,timeout = 30000,env = process.env) => {
    const result = exec(binary,args,{cwd,encoding:'utf8',timeout,maxBuffer:8*1024*1024,env});
    if (result.status !== 0) {
      const error = new Error(result.error?.message || result.stderr?.trim().slice(-1000) || binary + ' failed');
      error.installerExited = binary === 'npm' && Number.isInteger(result.status);
      throw error;
    }
    return result.stdout?.trim() || '';
  };
  const defer = () => ({ ok:false, serving:true, error:'A live or unreadable runtime may use this checkout; dependency replacement deferred.' });
  try {
    root = fs.realpathSync(directory);
    lock = brainUpdateLockPath(root);
    fd = acquireBrainUpdateLock(lock,{waitMs:0});
    recovery = recoverAbandonedNpmStages(root);
    worktreeRecovery = recoverAbandonedSourceWorktrees(root,{exec});
    if (sourceRuntimeLeasesActive(root) || serving(root)) return defer();
    const pressure = diskPressure(root,{operation:'source-stage'});
    if (pressure) return {ok:false,error:'Insufficient verified disk space for dependency staging',diskPressure:pressure};
    const initial = command('git',['rev-parse','HEAD'],root);
    const clean = () => !command('git',['status','--porcelain','--untracked-files=no','--ignore-submodules=all'],root);
    if (!clean()) throw new Error('Source checkout has uncommitted changes');
    const target = commit || initial;
    if (!/^[a-f0-9]{40}$/.test(target)) throw new Error('Source staging requires an exact commit');
    if (target !== initial) {
      command('git',['merge-base','--is-ancestor',initial,target],root);
      sourceStage = allocateSourceWorktree(root,target);
      candidate = sourceStage.candidate;
      command('git',['worktree','add','--detach',candidate,target],root,120000);
      markSourceWorktreeReady(root,sourceStage);
    }
    const input = candidate || root;
    const isCore = JSON.parse(fs.readFileSync(path.join(input,'package.json'),'utf8')).name==='total-recall-brain';
    if(isCore)verifyRestrictedRelease(input,{brainDir});
    const lockfile = 'package-lock.json';
    if (fs.existsSync(path.join(input,'npm-shrinkwrap.json'))) throw new Error('Source shrinkwrap staging requires explicit maintenance');
    if (candidate && fs.existsSync(path.join(root,'.npmrc'))) {
      // Untracked operator-local config must not vanish from the staged
      // install or be overwritten by a later merge.
      command('git',['ls-files','--error-unmatch','.npmrc'],root);
    }
    if (!fs.existsSync(path.join(input,lockfile))) throw new Error('Source dependency staging requires a modern npm lockfile');
    prepared = prepareNpmStage(input,lockfile,{targetRoot:root});
    const verify = stage => npmTreeMatchesLock(stage,lockfile);
    const stamp = () => {};
    try {
      command('npm',['ci','--include=dev','--no-audit','--no-fund','--global=false','--prefix',prepared.stage],prepared.stage,600000,cleanEnv(process.env));
      installerComplete = true;
    } catch (error) {
      installerComplete = error.installerExited;
      if (installerComplete) markNpmInstallerComplete(prepared.stage,root);
      throw error;
    }
    markNpmInstallerComplete(prepared.stage,root);
    validateNpmStage(root,prepared,{verify,stamp});
    if (sourceRuntimeLeasesActive(root) || serving(root)) return defer();
    if(isCore)verifyRestrictedRelease(input,{brainDir});
    if (!clean() || command('git',['rev-parse','HEAD'],root) !== initial) throw new Error('Source checkout changed during staging');
    const pending = path.resolve(root,command('git',['rev-parse','--git-path',pendingName],root));
    const pendingTmp = pending + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(pendingTmp,JSON.stringify({initial,target,at:new Date().toISOString()}),{mode:0o600,flag:'wx'});
      fs.renameSync(pendingTmp,pending);
    } finally { fs.rmSync(pendingTmp,{force:true}); }
    if (candidate) { command('git',['merge','--ff-only',target],root); merged = true; }
    publish(root,prepared,{verify,stamp});
    if (!verify(root) || command('git',['rev-parse','HEAD'],root) !== target) throw new Error('Source dependency readback failed');
    fs.unlinkSync(pending);
    return {ok:true,commit:target,atomic:true,...(recovery.removed.length || recovery.retained.length ? {stageRecovery:recovery} : {}),
      ...(worktreeRecovery.removed.length || worktreeRecovery.retained.length ? {worktreeRecovery} : {})};
  } catch(error) {
    return {ok:false,error:error.message,...(merged && {sourceAdvanced:true}),
      ...(prepared && !installerComplete ? {retainedStage:prepared.stage} : {}),
      ...(recovery && (recovery.removed.length || recovery.retained.length) ? {stageRecovery:recovery} : {}),
      ...(worktreeRecovery && (worktreeRecovery.removed.length || worktreeRecovery.retained.length) ? {worktreeRecovery} : {})};
  }
  finally {
    try { if (prepared && installerComplete) fs.rmSync(prepared.stage,{recursive:true,force:true}); } catch {}
    try {
      if (sourceStage) removeVerifiedSourceWorktree(root,sourceStage.container,{exec,ownedBySelf:true});
    } catch { /* preserve a registered worktree for explicit recovery */ }
    if (fd !== undefined) { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch {} }
  }
}
