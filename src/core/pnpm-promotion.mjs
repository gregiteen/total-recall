/** Recoverable multi-tree promotion. All callers must hold the native owner lock.
 * This journal handles process interruption; it is not a filesystem-wide atomic swap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { brainUpdateLockPath } from './brain-update-lock.mjs';
import { validatePnpmWorkspaceStage } from './staged-pnpm-dependencies.mjs';

const JOURNAL = '.total-recall-pnpm-promotion.json';
const BACKUP = '.tr-pnpm-backup';
const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});
const id = file => { const s=stat(file); return s ? [s.dev,s.ino] : null; };
const same = (a,b) => JSON.stringify(a)===JSON.stringify(b);
const validId = v => v===null || (Array.isArray(v)&&v.length===2&&v.every(Number.isSafeInteger));
const syncDir = dir => { const fd=fs.openSync(dir,'r'); try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);} };
const physicalDir = dir => stat(dir)?.isDirectory() && fs.realpathSync(dir)===dir;
const owned = s => s && (typeof process.getuid!=='function'||s.uid===process.getuid());
const privateFile = file => {const s=stat(file);return owned(s)&&s.isFile()&&!(s.mode&0o077)&&fs.realpathSync(file)===file;};
const safeRel = rel => typeof rel==='string' && /^(?:[A-Za-z0-9_-]+\/)*(?:node_modules|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/.test(rel) &&
  !rel.split('/').slice(0,-1).includes('node_modules');

function assertLock(root,fd){
  const lock=brainUpdateLockPath(root);
  if(!Number.isInteger(fd)||!same(id(lock),[fs.fstatSync(fd).dev,fs.fstatSync(fd).ino])||
    fs.readFileSync(lock,'utf8').trim()!==String(process.pid))throw new Error('Promotion requires the current workspace owner lock');
}
function checkParent(root,rel){
  if(!physicalDir(path.dirname(path.join(root,rel))))throw new Error('Nonphysical promotion parent: '+rel);
}
function paths(root,stage,rel){
  checkParent(root,rel);
  checkParent(stage,rel);
  return [path.join(root,rel),path.join(stage,rel),path.join(stage,BACKUP,rel)];
}
function checkEntry(file,rel,expected){
  const s=stat(file);
  if(!same(id(file),expected)|| (s && (!owned(s)||fs.realpathSync(file)!==file||
    !(rel.endsWith('node_modules')?s.isDirectory():s.isFile()))))throw new Error('Unexpected promotion entry: '+rel);
}
function move(from,to){
  fs.renameSync(from,to);
  syncDir(path.dirname(from));
  if(path.dirname(from)!==path.dirname(to))syncDir(path.dirname(to));
}
function readJournal(root){
  const file=path.join(root,JOURNAL);
  if(!stat(file))return null;
  if(!privateFile(file))throw new Error('Unsafe pnpm promotion journal');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  if(data.version!==1||data.root!==root||typeof data.stage!=='string'||
    path.dirname(data.stage)!==path.dirname(root)||!/^\.tr-pnpm-stage-(?:[a-f0-9]{24}-)?[A-Za-z0-9]+$/.test(path.basename(data.stage))||
    !physicalDir(data.stage)||!same(id(data.stage),data.stageId)||
    !owned(stat(data.stage))||(stat(data.stage).mode&0o077)||
    !physicalDir(path.join(data.stage,BACKUP))||!Array.isArray(data.entries)||!data.entries.length)throw new Error('Invalid pnpm promotion journal');
  const seen=new Set();
  for(const e of data.entries){
    if(!safeRel(e.rel)||seen.has(e.rel)||!validId(e.old)||!validId(e.next)||!e.next||same(e.old,e.next))throw new Error('Invalid promotion journal entry');
    seen.add(e.rel);
    const [live,next,backup]=paths(root,data.stage,e.rel);
    checkParent(path.join(data.stage,BACKUP),e.rel);
    // Three legal states: untouched, old moved aside, or candidate installed.
    const current=[id(live),id(next),id(backup)];
    const legal=[[e.old,e.next,null],[null,e.next,e.old],[e.next,null,e.old]];
    if(!legal.some(state=>same(current,state)))throw new Error('Ambiguous promotion state; preserve journal and trees: '+e.rel);
    for(let i=0;i<3;i++)checkEntry([live,next,backup][i],e.rel,current[i]);
  }
  return data;
}

export function hasPnpmPromotion(root){return Boolean(stat(path.join(root,JOURNAL)));}

/** Roll back a partially or fully applied uncommitted transaction. Repeated calls
 * after a second interruption are safe because recovery uses inode identities.
 */
export function recoverPnpmPromotion(root,{lockFd}={}){
  root=fs.realpathSync(root);
  assertLock(root,lockFd);
  const journal=readJournal(root);
  if(!journal)return {recovered:false};
  for(const e of [...journal.entries].reverse()){
    const [live,next,backup]=paths(root,journal.stage,e.rel);
    if(same(id(live),e.next))move(live,next);
    if(e.old&&same(id(backup),e.old))move(backup,live);
    checkEntry(live,e.rel,e.old);
    checkEntry(next,e.rel,e.next);
    checkEntry(backup,e.rel,null);
  }
  fs.unlinkSync(path.join(root,JOURNAL));
  syncDir(root);
  return {recovered:true,stage:journal.stage};
}

export async function promotePnpmWorkspaceStage(prepared,{lockFd,verify,verifyPublished,afterMove=()=>{}}={}){
  const {root,stage,workspaces,trees}=prepared;
  assertLock(root,lockFd);
  if(typeof verifyPublished!=='function')throw new Error('Published graph verification is required');
  if(hasPnpmPromotion(root))throw new Error('Recover existing pnpm promotion before starting another');
  await validatePnpmWorkspaceStage(prepared,{verify});
  assertLock(root,lockFd);
  prepared.checkInputs();
  const entries=[];
  const rels=[...trees.keys(),...workspaces.map(rel=>path.join(rel,'package.json')),'pnpm-workspace.yaml','pnpm-lock.yaml'];
  for(const rel of rels){
    if(!safeRel(rel))throw new Error('Invalid promotion path: '+rel);
    const [live,next]=paths(root,stage,rel);
    const old=id(live),candidate=id(next);
    if(!candidate){
      if(old)throw new Error('Candidate omitted existing dependency tree: '+rel);
      continue;
    }
    checkEntry(live,rel,old);checkEntry(next,rel,candidate);
    if(!rel.endsWith('node_modules')&&old){
      if(fs.readFileSync(live).equals(fs.readFileSync(next)))continue;
      fs.chmodSync(next,stat(live).mode&0o777);
      const fd=fs.openSync(next,'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    }
    if(same(old,candidate))throw new Error('Candidate aliases live entry: '+rel);
    entries.push({rel,old,next:candidate});
  }
  if(!entries.length)throw new Error('Empty pnpm promotion');
  const backupRoot=path.join(stage,BACKUP);
  fs.mkdirSync(backupRoot,{mode:0o700});
  for(const e of entries)fs.mkdirSync(path.dirname(path.join(backupRoot,e.rel)),{recursive:true,mode:0o700});
  const data={version:1,root,stage,stageId:id(stage),entries};
  const draft=path.join(stage,'promotion-intent.json');
  const fd=fs.openSync(draft,'wx',0o600);
  try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  // Link a complete durable record into place without overwriting another intent.
  fs.linkSync(draft,path.join(root,JOURNAL));
  syncDir(root);
  try{
    readJournal(root);
    for(const e of entries){
      const [live,next,backup]=paths(root,stage,e.rel);
      if(e.old){move(live,backup);afterMove(e.rel,'backup');}
      move(next,live);afterMove(e.rel,'publish');
    }
    if(!await verifyPublished(root))throw new Error('Published pnpm graph verification failed');
    assertLock(root,lockFd);
    for(const e of entries){
      const [live,next,backup]=paths(root,stage,e.rel);
      checkEntry(live,e.rel,e.next);checkEntry(next,e.rel,null);checkEntry(backup,e.rel,e.old);
    }
  }catch(error){
    try{recoverPnpmPromotion(root,{lockFd});}
    catch(recovery){throw new AggregateError([error,recovery],'Promotion failed; journal and backups retained for recovery');}
    throw error;
  }
  fs.unlinkSync(path.join(root,JOURNAL));
  syncDir(root);
  return {promoted:true,entries:entries.length};
}
