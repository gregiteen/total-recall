import {mkdtemp,writeFile,copyFile,readFile,rm,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
const digest=b=>createHash('sha256').update(b).digest('hex');
// Deliberately no external paths or production data. All mutations are inside a newly created fixture.
export async function copyDrill(){
 const root=await realpath(await mkdtemp(join(tmpdir(),'storage-copy-drill-')));
 try{
   const source=join(root,'source.bin'),destination=join(root,'copy.bin'),restored=join(root,'restore.bin');
   const content=randomBytes(64*1024),expected=digest(content);
   await writeFile(source,content,{flag:'wx',mode:0o600});
   const start=performance.now();
   await copyFile(source,destination,constants.COPYFILE_EXCL);
   if(digest(await readFile(destination))!==expected)throw Error('Copy hash mismatch');
   const copyElapsedMs=performance.now()-start;
   const recoveryStart=performance.now();
   await copyFile(destination,restored,constants.COPYFILE_EXCL);
   const recoveryElapsedMs=performance.now()-recoveryStart;
   const sourcePreserved=digest(await readFile(source))===expected;
   const restoreVerified=digest(await readFile(restored))===expected;
   let overwriteRejected=false;
   try{await copyFile(source,destination,constants.COPYFILE_EXCL);}catch(e){if(e.code!=='EEXIST')throw e;overwriteRejected=true;}
   if(!sourcePreserved||!restoreVerified||!overwriteRejected||digest(await readFile(destination))!==expected)throw Error('Copy drill failed');
   return {ok:true,scope:'isolated-local-fixture',bytes:content.length,sha256:expected,copyVerified:true,restoreVerified,sourcePreserved,overwriteRejected,copyElapsedMs,recoveryElapsedMs,productionTransferVerified:false,actualReclaimedBytes:0};
 }finally{await rm(root,{recursive:true,force:true});}
}
