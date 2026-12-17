import {mkdtemp,writeFile,copyFile,open,unlink,rmdir,lstat,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,isAbsolute,resolve,parse} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {native,localMounts,parseMounts,temporaryMount} from './mounts.mjs';
const BYTES=65536, MIN_FREE=16*1024*1024;
const digest=b=>createHash('sha256').update(b).digest('hex');
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const stable=(a,b)=>same(a,b)&&a.size===b.size&&a.ctimeNs===b.ctimeNs&&a.mtimeNs===b.mtimeNs;
const validPath=p=>typeof p==='string'&&isAbsolute(p)&&resolve(p)===p&&p!==parse(p).root;
const capacity=n=>Number.isSafeInteger(n)&&n>=MIN_FREE;
// No external source data, destination filenames, recursive deletion or overwrite.
export function verifyDrillPools(all,source,destination,now=Date.now()){
 const age=now-Date.parse(all?.observedAt);
 if(!Number.isFinite(age)||age< -10000||age>120000||all.skipped!==0||!Array.isArray(all.mounts)||!Array.isArray(all.pools))throw Error('Mount inventory incomplete or stale');
 const match=row=>{
  const m=all.mounts.filter(x=>x.path===row.path);
  if(m.length!==1||m[0].source!==row.source||m[0].kind!=='filesystem')throw Error('Mount identity unavailable');
  const mount=m[0],pools=all.pools.filter(x=>x.id===mount.capacityPoolId);
  if(pools.length!==1||!mount.capacityPoolId||!capacity(mount.availableBytes)||!capacity(pools[0].availableBytes)||!Number.isSafeInteger(pools[0].totalBytes)||pools[0].availableBytes>pools[0].totalBytes)throw Error('Pool capacity unavailable');
  return mount;
 };
 const a=match(source),b=match(destination);
 if(b.protection!=='unclassified'||temporaryMount(b.path))throw Error('Destination mount protected');
 if(a.capacityPoolId===b.capacityPoolId)throw Error('Destination shares source capacity pool');
 return {sourcePoolId:a.capacityPoolId,destinationPoolId:b.capacityPoolId};
}
export async function crossPoolDrill(destination,{sourceParent=tmpdir(),inventory=localMounts,run=native}={}){
 if(!validPath(destination)||temporaryMount(destination))throw Error('Explicit canonical non-temporary destination directory required');
 const source=await realpath(sourceParent);
 const inspect=async p=>{
  const s=await lstat(p,{bigint:true});
  if(!s.isDirectory()||s.isSymbolicLink()||await realpath(p)!==p)throw Error('Directory identity unavailable');
  return s;
 };
 const [a,b]=await Promise.all([inspect(source),inspect(destination)]);
 if(a.dev===b.dev)throw Error('Destination shares source device');
 const observe=async()=>{
  const [all,left,right]=await Promise.all([inventory(),run(['df','-kP',source]),run(['df','-kP',destination])]);
  const row=text=>{const r=parseMounts(text);if(r.skipped||r.mounts.length!==1)throw Error('Mount observation unavailable');return r.mounts[0];};
  const src=row(left),dst=row(right);
  if(destination===dst.path)throw Error('Select a designated subdirectory, not a mount root');
  const pools=verifyDrillPools(all,src,dst);
  return {...pools,sourceMount:src.path,destinationMount:dst.path};
 };
 const initial=await observe();
 const checkParents=async()=>{
  if(!same(a,await inspect(source))||!same(b,await inspect(destination)))throw Error('Parent identity changed');
 };
 const checkPools=async()=>{
  await checkParents();
  const latest=await observe();
  if(Object.keys(initial).some(k=>initial[k]!==latest[k]))throw Error('Pool identity changed');
 };
 const owned=[];
 const make=async(parent,identity)=>{
  await checkParents();
  const root=await mkdtemp(join(parent,'storage-cross-pool-'));
  const s=await inspect(root);
  if(s.dev!==identity.dev)throw Error('Fixture device changed');
  const item={root,identity:s,names:new Map()};owned.push(item);return item;
 };
 const file=(item,name)=>join(item.root,name);
 const check=async item=>{
  await checkParents();
  if(!same(item.identity,await inspect(item.root)))throw Error('Fixture identity changed');
 };
 const record=async(item,name,expected)=>{
  await check(item);
  const p=file(item,name),s=await lstat(p,{bigint:true});
  if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1n||s.size!==BigInt(BYTES))throw Error('Fixture file identity unavailable');
  item.names.set(name,{identity:s,expected});
 };
 const verify=async(item,name)=>{
  await check(item);
  const p=file(item,name),entry=item.names.get(name);
  if(!entry)throw Error('Unrecorded fixture');
  return verifyOwnedFixture(p,entry.identity,entry.expected);
 };
 let result;
 try{
  const left=await make(source,a),right=await make(destination,b);
  const content=randomBytes(BYTES),expected=digest(content);
  const src=file(left,'source.bin'),dst=file(right,'copy.bin'),restore=file(left,'restore.bin');
  await check(left);await writeFile(src,content,{flag:'wx',mode:0o600});await record(left,'source.bin',expected);
  await checkPools();await check(left);await check(right);
  const started=performance.now();
  await copyFile(src,dst,constants.COPYFILE_EXCL);await record(right,'copy.bin',expected);
  const copyElapsedMs=performance.now()-started;
  await verify(right,'copy.bin');
  await checkPools();await check(left);await check(right);
  const recovering=performance.now();
  await copyFile(dst,restore,constants.COPYFILE_EXCL);await record(left,'restore.bin',expected);
  const recoveryElapsedMs=performance.now()-recovering;
  let overwriteRejected=false;
  try{await copyFile(src,dst,constants.COPYFILE_EXCL);}catch(e){if(e.code!=='EEXIST')throw e;overwriteRejected=true;}
  await checkPools();await check(left);await check(right);
  if(!overwriteRejected)throw Error('Overwrite rejection failed');
  await verify(left,'source.bin');await verify(right,'copy.bin');await verify(left,'restore.bin');
  result={ok:true,scope:'generated-cross-pool-fixture',...initial,bytes:BYTES,sha256:expected,copyVerified:true,restoreVerified:true,sourcePreserved:true,overwriteRejected,copyElapsedMs,recoveryElapsedMs,productionTransferVerified:false,transferAuthorized:false,actualReclaimedBytes:0};
 }finally{
  // Remove only files created successfully by this invocation. A failed identity
  // check or unexpected entry leaves the fixture intact and the operation fails.
  for(const item of owned.reverse()){
   await check(item);
   for(const [name] of item.names)await verify(item,name);
   for(const [name,entry] of item.names){
    await check(item);
    const p=file(item,name),s=await lstat(p,{bigint:true});
    if(!stable(entry.identity,s)||s.nlink!==1n||!s.isFile())throw Error('Fixture cleanup refused');
    await unlink(p);
   }
   await rmdir(item.root);
  }
 }
 return {...result,fixtureCleanupVerified:true};
}

// Bound the read to the generated fixture's recorded identity. Never follow links.
export async function verifyOwnedFixture(p,identity,expected){
 const f=await open(p,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const before=await f.stat({bigint:true});
  if(!before.isFile()||before.nlink!==1n||before.size!==BigInt(BYTES)||!stable(identity,before))throw Error('Fixture file changed');
  const bytes=Buffer.alloc(BYTES);let offset=0;
  while(offset<BYTES){const r=await f.read(bytes,offset,BYTES-offset,offset);if(r.bytesRead===0)throw Error('Fixture truncated');offset+=r.bytesRead;}
  if(digest(bytes)!==expected||!stable(before,await f.stat({bigint:true}))||!stable(before,await lstat(p,{bigint:true})))throw Error('Fixture content or identity changed');
 }finally{await f.close();}
}
