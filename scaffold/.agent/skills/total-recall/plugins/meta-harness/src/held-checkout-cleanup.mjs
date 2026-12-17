/** Maintenance-only removal of a cancelled, independently preserved mesh checkout. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openLegacyHeldQueue } from './held-queue-inspect.mjs';

const sha = /^[a-f0-9]{40}$/;
const sorted = values => [...new Set(values)].sort();
const same = (a,b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
function nativeGit(cwd,args) {
  const result=spawnSync(process.env.TOTAL_RECALL_BIN || 'total-recall',['git','-C',cwd,...args],{encoding:'utf8',timeout:20000,maxBuffer:8*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
  if (result.error || result.status !== 0) throw new Error('Git verification failed: '+args[0]);
  return result.stdout.trim();
}
export async function removePreservedCheckout(id, head, origin, preservedTips, {git=nativeGit}={}) {
  if (!/^request-[a-f0-9]{32}$/.test(id) || !sha.test(head) || typeof origin !== 'string' || !Array.isArray(preservedTips) || !preservedTips.length || preservedTips.some(tip=>!sha.test(tip))) throw new Error('Exact managed request, origin, head and independently preserved ref tips required.');
  const {store,rows,assertHeld}=await openLegacyHeldQueue([id]);
  const matches=rows.filter(row=>row.id===id);
  const row=matches[0];
  if (matches.length!==1 || row.status!=='cancelled' || row.ownerPid!=null || !row.manualCompletion?.evidence || rows.some(item=>['running','waiting'].includes(item.status))) throw new Error('Reconciled cancelled queue and no active rows required.');
  const root=path.join(path.dirname(store.file),'mesh-checkouts');
  const checkout=path.join(root,id);
  if (row.workspace!==checkout || fs.lstatSync(root).isSymbolicLink() || fs.realpathSync(checkout)!==path.join(fs.realpathSync(root),id) || !fs.lstatSync(checkout).isDirectory() || !fs.lstatSync(path.join(checkout,'.git')).isDirectory() || fs.lstatSync(path.join(checkout,'.git')).isSymbolicLink()) throw new Error('Unexpected managed checkout path.');
  if (git(checkout,['rev-parse','HEAD'])!==head || git(checkout,['config','--local','--get','remote.origin.url'])!==origin) throw new Error('Checkout identity changed.');
  if (git(checkout,['status','--porcelain','--untracked-files=all','--ignored=matching']) || git(checkout,['stash','list']) || git(checkout,['for-each-ref','--format=%(refname)','refs/heads'])) throw new Error('Checkout has local work or protected ignored files.');
  const worktrees=git(checkout,['worktree','list','--porcelain']);
  if (worktrees.split('\n\n').length!==1 || !worktrees.includes('\ndetached')) throw new Error('Expected one detached checkout.');
  const tips=git(checkout,['for-each-ref','--format=%(objectname)']).split(/\s+/).filter(Boolean);
  if (!same(tips,preservedTips) || !preservedTips.includes(head)) throw new Error('Preserved ref inventory does not match current checkout.');
  if (git(checkout,['fsck','--no-reflogs','--unreachable','--no-progress'])) throw new Error('Unreachable Git objects require preservation.');
  assertHeld();
  const current=store.read(null);
  if (JSON.stringify(current)!==JSON.stringify(rows)) throw new Error('Queue changed during checkout verification.');
  // Recheck identity and dirtiness immediately before the exact path removal.
  if (git(checkout,['rev-parse','HEAD'])!==head || git(checkout,['status','--porcelain','--untracked-files=all','--ignored=matching'])) throw new Error('Checkout changed during verification.');
  fs.rmSync(checkout,{recursive:true,force:false});
  if (fs.existsSync(checkout)) throw new Error('Checkout removal did not complete.');
  return {ok:true,id,checkout,head,preservedRefTips:sorted(tips).length,removed:true,queueRetained:true};
}
if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [id,head,origin,...tips]=process.argv.slice(2);
    if (id==='--help') console.log('Usage: node held-checkout-cleanup.mjs <cancelled-request-id> <head> <origin> <independently-preserved-tip> ...');
    else console.log(JSON.stringify(await removePreservedCheckout(id,head,origin,tips),null,2));
  } catch (error) {console.error(JSON.stringify({ok:false,error:error.message}));process.exitCode=1;}
}
