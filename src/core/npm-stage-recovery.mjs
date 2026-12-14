/** Local-only staging ownership. Never sweep a generic prefix or delete an
 * abandoned install whose subprocess completion was not recorded.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const markerName = '.tr-npm-stage-owner.json';
const keyFor = root => crypto.createHash('sha256').update(root).digest('hex');
export const npmStagePrefix = root => '.total-recall-npm-stage-' + keyFor(root).slice(0,24) + '-';
const ownerAlive = pid => { try { process.kill(pid,0); return true; } catch(error) { return error.code !== 'ESRCH'; } };
const owned = (stat, directory) => (directory ? stat.isDirectory() : stat.isFile()) && !stat.isSymbolicLink() &&
  (process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077)));

function readRecord(stage, root) {
  const dir = fs.lstatSync(stage), file = path.join(stage,markerName);
  if (!owned(dir,true) || !owned(fs.lstatSync(file),false)) throw new Error('Unsafe npm staging ownership');
  const record = JSON.parse(fs.readFileSync(file,'utf8'));
  if (record.version !== 1 || record.owner !== keyFor(root) ||
      record.dev !== String(dir.dev) || record.ino !== String(dir.ino) ||
      !Number.isSafeInteger(record.pid) || record.pid < 1 ||
      !['installing','installer-complete'].includes(record.phase)) throw new Error('Unverified npm staging ownership');
  return record;
}

function writeRecord(stage, record) {
  const file = path.join(stage,markerName), tmp = file + '.' + crypto.randomUUID();
  try {
    fs.writeFileSync(tmp,JSON.stringify(record),{mode:0o600,flag:'wx'});
    fs.renameSync(tmp,file);
  } finally { fs.rmSync(tmp,{force:true}); }
}

export function registerNpmStage(stage, root) {
  const stat = fs.lstatSync(stage);
  if (!owned(stat,true)) throw new Error('Unsafe npm staging directory');
  writeRecord(stage,{version:1,owner:keyFor(root),pid:process.pid,dev:String(stat.dev),ino:String(stat.ino),phase:'installing'});
}

export function markNpmInstallerComplete(stage, root) {
  const record = readRecord(stage,root);
  if (record.pid !== process.pid) throw new Error('Cannot complete another process’s npm stage');
  writeRecord(stage,{...record,phase:'installer-complete'});
}

/** Caller must hold the same canonical dependency owner lock. A live owner,
 * incomplete install, unknown record or changed directory is never deleted.
 */
export function recoverAbandonedNpmStages(root) {
  const parent = path.dirname(root), prefix = npmStagePrefix(root);
  const report = {removed:[],retained:[]};
  for (const entry of fs.readdirSync(parent,{withFileTypes:true})) {
    if (!entry.name.startsWith(prefix)) continue;
    const stage = path.join(parent,entry.name);
    try {
      const record = readRecord(stage,root);
      if (ownerAlive(record.pid)) continue;
      if (record.phase !== 'installer-complete') {
        report.retained.push({stage,reason:'installer-completion-unverified'});
        continue;
      }
      // Check identity once more immediately before removing our private stage.
      readRecord(stage,root);
      fs.rmSync(stage,{recursive:true,force:false});
      report.removed.push(stage);
    } catch { report.retained.push({stage,reason:'ownership-or-cleanup-unverified'}); }
  }
  return report;
}
