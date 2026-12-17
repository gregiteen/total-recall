/** Exact committed tree transport: no repository history, local Git config, or live brain. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const MAX = 200 * 1024 * 1024;
const oid = /^[a-f0-9]{40}$/;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const within = (rel, roots) => roots.some(p => rel === p || rel.startsWith(p + '/'));
const safePath = p => p && !p.startsWith('/') && !p.includes('\\') && !/[\x00-\x1f\x7f]/.test(p) &&
  !p.split('/').some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git');
const envFile = p => /(^|\/)\.env(?:\.[^/]+)?$|(^|\/)tr\.env$/.test(p);

function git(root, args, { run=spawnSync, input, maxBuffer=MAX }={}) {
  const r=run('git',['-C',root,...args],{input,encoding:'buffer',maxBuffer,timeout:120000,
    env:{...process.env,GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'}});
  if(r.error || r.status!==0)throw new Error('Committed source Git operation failed: '+args[0]+' '+String(r.stderr||r.error?.message||'').slice(-800));
  return Buffer.from(r.stdout||'');
}

export function currentCommit(root, options={}) {
  const revision=git(root,['rev-parse','--verify','HEAD'],options).toString().trim();
  if(!oid.test(revision)||git(root,['status','--porcelain=v1','--untracked-files=all'],options).length)
    throw new Error('Committed Cloudroom qualification requires a clean SHA-1 Git checkout');
  return revision;
}

export function inspectCommit(root, includePaths, configRel, { isDenied, isLiveBrainState, run=spawnSync }={}) {
  if(!includePaths.length || typeof isDenied!=='function' || typeof isLiveBrainState!=='function')
    throw new Error('Committed source requires an explicit reviewed full scope');
  const revision=currentCommit(root,{run});
  const tree=git(root,['rev-parse',revision+'^{tree}'],{run}).toString().trim();
  if(!oid.test(tree))throw new Error('Invalid committed tree');
  const objects=new Set([revision,tree]);
  const files=[];
  let bytes=0, configBytes=null;
  const entries=git(root,['ls-tree','-r','-t','-l','-z','--full-tree',revision],{run}).toString('utf8').split('\0').filter(Boolean);
  for(const entry of entries){
    const m=/^(\d{6}) (tree|blob|commit) ([a-f0-9]{40}) +(-|\d+)\t(.+)$/.exec(entry);
    if(!m||!safePath(m[5]))throw new Error('Unsafe or unsupported committed path');
    const [,mode,type,id,size,rel]=m;
    if(type==='tree'&&mode==='040000'){objects.add(id);continue;}
    if(type!=='blob'||!['100644','100755','120000'].includes(mode))throw new Error('Unsupported Git entry: '+rel);
    if(!within(rel,includePaths))throw new Error('Committed source scope excludes tracked file: '+rel);
    if(isDenied(rel)||isLiveBrainState(rel)||envFile(rel)||rel==='.gitmodules')throw new Error('Committed source contains private or unsupported path: '+rel);
    if(mode==='120000'){
      const target=git(root,['cat-file','blob',id],{run}).toString('utf8');
      const resolved=path.posix.normalize(path.posix.join(path.posix.dirname(rel),target));
      if(target.startsWith('/')||!safePath(resolved)||isDenied(resolved)||isLiveBrainState(resolved)||envFile(resolved))
        throw new Error('Committed symlink escapes reviewed source: '+rel);
    }
    if(rel===configRel){
      if(mode!=='100644'&&mode!=='100755')throw new Error('Committed gate config must be a file');
      configBytes=git(root,['cat-file','blob',id],{run});
    }
    objects.add(id);files.push(rel);bytes+=Number(size);
    if(bytes>MAX)throw new Error('Committed source exceeds isolated worker limit');
  }
  if(!configBytes||!fs.readFileSync(path.join(root,configRel)).equals(configBytes))throw new Error('Gate config must match its committed blob');
  for(const scope of includePaths)if(!files.some(p=>within(p,[scope])))throw new Error('Empty committed source scope: '+scope);
  if(currentCommit(root,{run})!==revision)throw new Error('Commit changed during inspection');
  return {revision,tree,files,bytes,objects:[...objects],configBytes,configDigest:sha(configBytes)};
}

export function packCommit(root, inspected, {run=spawnSync}={}) {
  const pack=git(root,['pack-objects','--stdout','--no-reuse-delta','--no-reuse-object'],
    {run,input:Buffer.from(inspected.objects.join('\n')+'\n')});
  if(pack.length<12||pack.subarray(0,4).toString()!=='PACK'||pack.readUInt32BE(8)!==inspected.objects.length)
    throw new Error('Committed pack does not contain exactly the reviewed objects');
  if(currentCommit(root,{run})!==inspected.revision)throw new Error('Commit changed during pack capture');
  return pack;
}
