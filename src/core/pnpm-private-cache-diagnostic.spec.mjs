// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {preparePnpmWorkspaceStage,validatePnpmWorkspaceStage,pnpmCandidateCopyBytes} from './staged-pnpm-dependencies.mjs';
import {pnpmProjectTreeMatchesLock} from './ensure-dependencies.mjs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from './brain-update-lock.mjs';
import {runPnpmDiagnostic} from './pnpm-diagnostic-progress.mjs';
import {privateCacheCeiling} from './pnpm-private-cache-budget.mjs';
import {dependencyStorageStatus} from './dependency-storage.mjs';

const GiB=1024**3,limit=12*GiB,reserve=11*GiB,ttl=24*60*60*1000;
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false});
const physicalDir=file=>stat(file)?.isDirectory()&&fs.realpathSync(file)===file;
const privateDir=file=>physicalDir(file)&&stat(file).uid===process.getuid()&&!(stat(file).mode&0o077);
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const command=(cmd,args)=>spawnSync(cmd,args,{encoding:'utf8',timeout:20000,maxBuffer:65536});
// A path substring is not proof that the exact image owns the exact mount.
const attachmentState=(inventory,target,probe)=>{
  if(!Array.isArray(inventory?.images))return 'unknown';
  if(inventory.images.some(item=>typeof item?.['image-path']!=='string'||!Array.isArray(item['system-entities'])))return 'unknown';
  const targetImages=inventory.images.filter(item=>item['image-path']===target);
  const mountedImages=inventory.images.filter(item=>item['system-entities'].some(entity=>entity?.['mount-point']===probe));
  if(!targetImages.length&&!mountedImages.length)return 'absent';
  if(targetImages.length===1&&mountedImages.length===1&&targetImages[0]===mountedImages[0])return 'owned';
  return 'unknown';
};
const restoreAttachmentState=(target,probe)=>{
  const info=command('hdiutil',['info','-plist']);
  if(info.status!==0||info.error)return 'unknown';
  const converted=spawnSync('plutil',['-convert','json','-o','-','--','-'],{input:info.stdout,encoding:'utf8',timeout:20000,maxBuffer:65536});
  if(converted.status!==0||converted.error)return 'unknown';
  try{return attachmentState(JSON.parse(converted.stdout),target,probe);}catch{return 'unknown';}
};
const restoreCleanupAction=(attachCompleted,state,localDirectory)=>{
  if(!attachCompleted)return 'retain';
  if(state==='owned')return 'detach';
  if(state==='absent'&&localDirectory)return 'remove-empty-directory';
  return 'retain';
};
it('requires verified ownership and detachment before restore cleanup',()=>{
  expect(restoreCleanupAction(true,'owned',false)).toBe('detach');
  expect(restoreCleanupAction(false,'owned',false)).toBe('retain');
  expect(restoreCleanupAction(true,'unknown',true)).toBe('retain');
  expect(restoreCleanupAction(true,'absent',false)).toBe('retain');
  expect(restoreCleanupAction(false,'absent',true)).toBe('retain');
  expect(restoreCleanupAction(true,'absent',true)).toBe('remove-empty-directory');
});
it('requires exact image and mount ownership before any restore detach',()=>{
  const target='/fixture/restore.sparseimage',probe='/fixture/probe';
  const image=(imagePath,mountPoint)=>({'image-path':imagePath,'system-entities':[{'mount-point':mountPoint}]});
  expect(attachmentState({images:[image(target,probe)]},target,probe)).toBe('owned');
  expect(attachmentState({images:[image(target,'/other'),image('/other/image',probe)]},target,probe)).toBe('unknown');
  expect(attachmentState({images:[image(target+'-other',probe+'-other')]},target,probe)).toBe('absent');
  expect(attachmentState({images:[image(target,probe),image('/other/image',probe)]},target,probe)).toBe('unknown');
  expect(attachmentState({images:[{'image-path':target}]},target,probe)).toBe('unknown');
  expect(attachmentState(null,target,probe)).toBe('unknown');
});
const available=dir=>{const s=fs.statfsSync(dir);return s.bavail*s.bsize;};
const identity=file=>{const s=stat(file);if(!s?.isFile()||s.uid!==process.getuid()||fs.realpathSync(file)!==file)throw new Error('Unsafe checkpoint image');return {dev:s.dev,ino:s.ino};};

it.skipIf(process.platform!=='darwin'||!process.env.TR_PNPM_PRIVATE_CACHE_ROOT)('runs frozen graph with explicit quota-capped cache checkpoint',async()=>{
  const root=fs.realpathSync(process.env.TR_PNPM_PRIVATE_CACHE_ROOT),parent=fs.realpathSync(os.tmpdir());
  const resume=process.env.TR_PNPM_PRIVATE_CACHE_RESUME;
  expect(fs.statSync(root).dev).toBe(fs.statSync(parent).dev);
  const lock=brainUpdateLockPath(root),fd=acquireBrainUpdateLock(lock,{waitMs:0});
  let scratch,mount,image,marker,prepared,attached=false,owned=false,ready=false,attemptedAttach=false,record,result,ceiling=limit;
  const writeRecord=next=>{
    const temp=marker+'.new';
    fs.writeFileSync(temp,JSON.stringify(next)+'\n',{flag:'wx',mode:0o600});
    fs.renameSync(temp,marker);
    record=next;
  };
  try{
    const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
    expect(manifest.packageManager).toMatch(/^pnpm@12\.\d+\.\d+$/);
    const lockHash=hash(path.join(root,'pnpm-lock.yaml'));
    if(resume){
      scratch=resume;
      if(path.dirname(scratch)!==parent||!path.basename(scratch).startsWith('tr-pnpm-private-')||!privateDir(scratch))throw new Error('Unsafe checkpoint directory');
      marker=path.join(scratch,'checkpoint.json');image=path.join(scratch,'bounded.sparseimage');mount=path.join(scratch,'mount');
      if(!stat(marker)?.isFile()||fs.realpathSync(marker)!==marker||!physicalDir(mount)||fs.statSync(mount).dev!==fs.statSync(scratch).dev)throw new Error('Unsafe detached checkpoint');
      record=JSON.parse(fs.readFileSync(marker,'utf8'));
      if(record.version!==1||record.phase!=='detached'||record.root!==root||record.lockHash!==lockHash||record.packageManager!==manifest.packageManager||record.expiresAt<=Date.now()||
         JSON.stringify(record.imageIdentity)!==JSON.stringify(identity(image)))throw new Error('Checkpoint identity, lock or lifetime mismatch');
      const imageSize=()=>{
        const info=command('hdiutil',['imageinfo',image]);
        if(info.status!==0||!/^Class Name: CSparseDiskImage$/m.test(info.stdout))throw new Error('Unverified sparse image');
        const value=Number(info.stdout.match(/^\s*Total Bytes:\s*(\d+)\s*$/m)?.[1]);
        if(!Number.isSafeInteger(value)||value<=0||value>limit)throw new Error('Unverified image capacity');
        return value;
      };
      const currentBytes=imageSize();
      if(process.env.TR_PNPM_PRIVATE_CACHE_RESTORE_PROBE){
        const storage=dependencyStorageStatus();
        expect(storage.configured).toBe(true);
        const copyRoot=fs.realpathSync(process.env.TR_PNPM_PRIVATE_CACHE_RESTORE_PROBE);
        expect(path.dirname(copyRoot)).toBe(storage.root);
        expect(path.basename(copyRoot)).toMatch(/^tr-pnpm-offload-[a-zA-Z0-9]+$/);
        expect(privateDir(copyRoot)).toBe(true);
        const receiptFile=path.join(copyRoot,'copy-receipt.json');
        expect(stat(receiptFile)?.isFile()).toBe(true);
        const receipt=JSON.parse(fs.readFileSync(receiptFile,'utf8'));
        const target=path.join(copyRoot,'bounded.sparseimage');
        expect(receipt).toMatchObject({kind:'copy-only',source:image,destination:target,sourceIdentity:record.imageIdentity,sourceMarkerSha256:hash(marker),lockHash,inputHash:record.inputHash,packageManager:record.packageManager,copyVerified:true,sourcePreserved:true,sourceRemovalAuthorized:false,virtualBytes:currentBytes});
        expect(identity(target)).toEqual(receipt.destinationIdentity);
        expect(stat(target).size).toBe(receipt.bytes);
        expect(receipt.sha256).toMatch(/^[a-f0-9]{64}$/);
        const opened=command('lsof',['-nP','-Fpn',target]);
        if(opened.error||opened.status!==1||opened.stdout?.trim()||opened.stderr?.trim())throw new Error('Offloaded image open-file ownership unverified');
        const probe=fs.mkdtempSync(path.join(parent,'tr-pnpm-restore-probe-'));
        let mounted=false,verified=false,attachCompleted=false;
        try{
          // A timed-out hdiutil client can leave the image helper attaching
          // asynchronously. Never remove a mountpoint after uncertain attach.
          const attach=spawnSync('hdiutil',['attach',target,'-readonly','-nobrowse','-noautoopen','-mountpoint',probe],{encoding:'utf8',timeout:120000,maxBuffer:65536});
          mounted=fs.statSync(probe).dev!==fs.statSync(parent).dev;
          attachCompleted=attach.status===0&&!attach.error;
          console.log('PNPM_PRIVATE_RESTORE_ATTACH '+JSON.stringify({status:attach.status,error:attach.error?.code??null,signal:attach.signal,mounted,probe}));
          expect(attachCompleted,attach.stderr).toBe(true);
          expect(mounted).toBe(true);
          const index=path.join(probe,'store','v11','index.db');
          expect(stat(index)?.isFile()).toBe(true);
          const check=spawnSync('sqlite3',['-readonly','-batch','-bail',index,'PRAGMA query_only=ON; PRAGMA quick_check(1); SELECT count(*) FROM package_index;'],{encoding:'utf8',timeout:60000,maxBuffer:65536});
          expect(check.status,check.stderr).toBe(0);
          const [integrity,count]=check.stdout.trim().split('\n');
          expect(integrity).toBe('ok');
          expect(Number(count)).toBeGreaterThan(0);
          console.log('PNPM_PRIVATE_RESTORE_READ '+JSON.stringify({indexIntegrity:integrity,indexRows:Number(count),mountedReadOnly:true}));
          verified=true;
        }finally{
          // A mount observed after an ambiguous attach is not an ownership receipt.
          // Leave the attachment and its mountpoint for explicit operator review.
          const beforeCleanup=restoreAttachmentState(target,probe);
          if(restoreCleanupAction(attachCompleted,beforeCleanup,false)==='detach'){
            const detach=spawnSync('hdiutil',['detach',probe],{encoding:'utf8',timeout:120000,maxBuffer:65536});
            if(detach.status!==0||detach.error)throw new Error('Restore probe detach unverified: '+probe);
          }
          const remaining=restoreAttachmentState(target,probe);
          const localDirectory=remaining==='absent'&&physicalDir(probe)&&fs.statSync(probe).dev===fs.statSync(parent).dev;
          if(restoreCleanupAction(attachCompleted,remaining,localDirectory)==='remove-empty-directory'){
            fs.rmdirSync(probe);
          }else{
            console.log('PNPM_PRIVATE_RESTORE_RETAINED '+JSON.stringify({probe,target,attachCompleted,attachmentState:remaining}));
            throw new Error('Restore probe cleanup unverified: '+probe);
          }
        }
        expect(verified).toBe(true);
        expect(identity(target)).toEqual(receipt.destinationIdentity);
        expect(hash(marker)).toBe(receipt.sourceMarkerSha256);
        expect(hash(path.join(root,'pnpm-lock.yaml'))).toBe(lockHash);
        const restoreReceipt={version:1,copyReceiptSha256:hash(receiptFile),destination:target,destinationIdentity:receipt.destinationIdentity,restoreVerified:true,scope:'read-only image attachment and SQLite quick_check; full package content not revalidated',sourcePreserved:true,sourceRemovalAuthorized:false};
        fs.writeFileSync(path.join(copyRoot,'restore-receipt.json'),JSON.stringify(restoreReceipt,null,2)+'\n',{mode:0o600,flag:'wx'});
        console.log('PNPM_PRIVATE_RESTORE '+JSON.stringify(restoreReceipt));
        return;
      }
      if(process.env.TR_PNPM_PRIVATE_CACHE_COPY_ONLY==='1'){
        // Copy only this identity-bound, detached, generated diagnostic image.
        // Never infer permission to remove the source from a copy receipt.
        const assertDetached=()=>{
          const mounts=command('hdiutil',['info','-plist']);
          if(mounts.status!==0||mounts.stdout.includes(image)||fs.statSync(mount).dev!==fs.statSync(scratch).dev)throw new Error('Image attachment not verified idle');
          const opened=command('lsof',['-nP','-Fpn',image]);
          if(opened.error||opened.status!==1||opened.stdout?.trim()||opened.stderr?.trim())throw new Error('Image open-file ownership unverified');
        };
        assertDetached();
        const storage=dependencyStorageStatus();
        expect(storage.configured).toBe(true);
        const destination=fs.realpathSync(process.env.TR_PNPM_PRIVATE_CACHE_COPY_DESTINATION??'');
        expect(destination).toBe(storage.root);
        expect(fs.statSync(destination).dev).not.toBe(stat(image).dev);
        expect(available(destination)).toBeGreaterThan(currentBytes+10*GiB);
        const sourceStat=stat(image),markerHash=hash(marker);
        const sourceIdentity=()=>{const s=stat(image);return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.nlink];};
        const original=sourceIdentity();
        expect(sourceStat.nlink).toBe(1);
        const copyRoot=fs.mkdtempSync(path.join(destination,'tr-pnpm-offload-'));
        const target=path.join(copyRoot,'bounded.sparseimage');
        const sha256=file=>{
          const r=spawnSync('shasum',['-a','256',file],{encoding:'utf8',timeout:180000,killSignal:'SIGKILL',maxBuffer:65536});
          const value=r.stdout?.match(/^([0-9a-f]{64})\s/)?.[1];
          if(r.status!==0||!value)throw new Error('Unable to verify image SHA-256');
          return value;
        };
        try{
          const started=Date.now();
          const sourceHash=sha256(image);
          expect(sourceIdentity()).toEqual(original);
          const copied=spawnSync('cp',['-p','-n',image,target],{encoding:'utf8',timeout:180000,killSignal:'SIGKILL',maxBuffer:65536});
          expect(copied.status,copied.stderr).toBe(0);
          expect(stat(target)?.isFile()).toBe(true);
          expect(fs.realpathSync(target)).toBe(target);
          expect(stat(target).dev).toBe(fs.statSync(destination).dev);
          expect(stat(target).size).toBe(sourceStat.size);
          const destinationHash=sha256(target);
          expect(destinationHash).toBe(sourceHash);
          expect(sourceIdentity()).toEqual(original);
          assertDetached();
          expect(hash(marker)).toBe(markerHash);
          expect(hash(path.join(root,'pnpm-lock.yaml'))).toBe(lockHash);
          const info=command('hdiutil',['imageinfo',target]);
          expect(info.status).toBe(0);
          expect(info.stdout).toMatch(/^Class Name: CSparseDiskImage$/m);
          expect(Number(info.stdout.match(/^\s*Total Bytes:\s*(\d+)\s*$/m)?.[1])).toBe(currentBytes);
          const receipt={version:1,kind:'copy-only',source:image,destination:target,sourceIdentity:record.imageIdentity,destinationIdentity:identity(target),sourceMarkerSha256:markerHash,lockHash,packageManager:record.packageManager,inputHash:record.inputHash,expiresAt:record.expiresAt,bytes:sourceStat.size,virtualBytes:currentBytes,sha256:sourceHash,copyVerified:true,sourcePreserved:true,restoreVerified:false,sourceRemovalAuthorized:false,elapsedMs:Date.now()-started};
          fs.writeFileSync(path.join(copyRoot,'copy-receipt.json'),JSON.stringify(receipt,null,2)+'\n',{mode:0o600,flag:'wx'});
          console.log('PNPM_PRIVATE_OFFLOAD '+JSON.stringify(receipt));
        }catch(error){
          console.log('PNPM_PRIVATE_OFFLOAD_UNVERIFIED '+JSON.stringify({path:copyRoot,sourcePreserved:true}));
          throw error;
        }
        return;
      }
      if(process.env.TR_PNPM_PRIVATE_CACHE_COMPACT_ONLY==='1'){
        // Native compaction of our own detached diagnostic cache only.
        // It is not evidence of dependency readiness or a growth credit.
        const before={freeBytes:available(parent),allocatedBytes:stat(image).blocks*512};
        expect(before.freeBytes).toBeGreaterThan(reserve+GiB);
        owned=true;
        writeRecord({...record,phase:'claimed'});
        const compact=spawnSync('hdiutil',['compact',image],{encoding:'utf8',timeout:90000,killSignal:'SIGTERM',maxBuffer:65536});
        const after={freeBytes:available(parent),allocatedBytes:stat(image).blocks*512};
        console.log('PNPM_PRIVATE_COMPACT '+JSON.stringify({status:compact.status,error:compact.error?.code??null,signal:compact.signal,before,after,reclaimedHostBytes:after.freeBytes-before.freeBytes,allocatedReduction:before.allocatedBytes-after.allocatedBytes}));
        expect(compact.status,compact.stderr).toBe(0);
        expect(JSON.stringify(identity(image))).toBe(JSON.stringify(record.imageIdentity));
        expect(imageSize()).toBe(currentBytes);
        expect(fs.statSync(mount).dev).toBe(fs.statSync(scratch).dev);
        expect(hash(path.join(root,'pnpm-lock.yaml'))).toBe(lockHash);
        ready=true;
        return;
      }
      const limits=command('hdiutil',['resize','-limits','-plist',image]);
      const minimumSectors=Number(limits.stdout.match(/<key>content-min-length<\/key>\s*<integer>(\d+)<\/integer>/)?.[1]);
      if(limits.status!==0||!Number.isSafeInteger(minimumSectors)||minimumSectors<=0)throw new Error('Unverified native minimum size');
      ceiling=privateCacheCeiling({freeBytes:available(parent),currentBytes,minimumBytes:minimumSectors*512});
      owned=true;
      writeRecord({...record,phase:'claimed'});
      if(ceiling<currentBytes){
        // hdiutil's default resize targets the APFS partition, not the whole
        // image. Account for GPT/EFI overhead from native resize limits.
        const sub=limits.stdout.split('<key>subcontent-list</key>')[1]??'';
        const partitionSectors=Number(sub.match(/<key>content-length<\/key>\s*<integer>(\d+)<\/integer>/)?.[1]);
        const partitionId=Number(sub.match(/<key>partition-ID<\/key>\s*<integer>(\d+)<\/integer>/)?.[1]);
        const overheadSectors=currentBytes/512-partitionSectors;
        const targetSectors=Math.floor(ceiling/512)-overheadSectors;
        if(!Number.isSafeInteger(partitionSectors)||!Number.isSafeInteger(partitionId)||!Number.isSafeInteger(overheadSectors)||overheadSectors<0||!Number.isSafeInteger(targetSectors)||targetSectors<=0||!/<string>Apple_APFS<\/string>/.test(sub))throw new Error('Unverified native partition overhead');
        const resized=spawnSync('hdiutil',['resize','-partitionID',String(partitionId),'-sectors',String(targetSectors),image],{encoding:'utf8',timeout:90000,maxBuffer:65536});
        if(resized.status!==0)throw new Error('Owned cache resize failed: '+(resized.stderr||resized.error?.code||'unknown'));
        if(JSON.stringify(record.imageIdentity)!==JSON.stringify(identity(image))||imageSize()>ceiling)throw new Error('Resized image identity or capacity unverified');
      }
      if(available(parent)<reserve+ceiling+GiB)throw new Error('Host reserve changed after resize');
      writeRecord({...record,ceilingBytes:ceiling});
      console.log('PNPM_PRIVATE_ADMISSION '+JSON.stringify({currentBytes,ceilingBytes:ceiling,minimumBytes:minimumSectors*512,freeBytes:available(parent),reserveBytes:reserve,overheadBytes:GiB}));
    }else{
      expect(available(parent)).toBeGreaterThan(reserve+limit);
      scratch=fs.mkdtempSync(path.join(parent,'tr-pnpm-private-'));owned=true;
      mount=path.join(scratch,'mount');fs.mkdirSync(mount,{mode:0o700});
      image=path.join(scratch,'bounded.sparseimage');marker=path.join(scratch,'checkpoint.json');
      const created=command('hdiutil',['create','-size','12g','-fs','APFS','-volname','TR-Pnpm-Private','-type','SPARSE','-nospotlight',image]);
      expect(created.status,created.stderr).toBe(0);
      writeRecord({version:1,phase:'claimed',root,lockHash,packageManager:manifest.packageManager,imageIdentity:identity(image),expiresAt:Date.now()+ttl});
    }
    attemptedAttach=true;
    const mounted=command('hdiutil',['attach',image,'-mountpoint',mount,'-noautoopen']);
    attached=fs.statSync(mount).dev!==fs.statSync(scratch).dev;
    expect(mounted.status,mounted.stderr).toBe(0);expect(attached).toBe(true);
    const capacity=fs.statfsSync(mount);
    expect(capacity.blocks*capacity.bsize).toBeLessThanOrEqual(ceiling);
    const imageDevice=fs.statSync(mount).dev;
    const paths={store:path.join(mount,'store'),cache:path.join(mount,'cache'),state:path.join(mount,'state'),tmp:path.join(mount,'tmp'),npm:path.join(mount,'npm-cache')};
    for(const p of Object.values(paths)){if(!stat(p))fs.mkdirSync(p,{mode:0o700});if(!physicalDir(p)||fs.statSync(p).dev!==imageDevice)throw new Error('Unsafe private cache path');}
    prepared=preparePnpmWorkspaceStage(root,{stageParent:mount});
    const fingerprint=createHash('sha256');
    for(const rel of [...prepared.workspaces,'@workspace-policy']){
      const files=rel==='@workspace-policy'?['pnpm-workspace.yaml','pnpm-lock.yaml']:[path.join(rel,'package.json'),path.join(rel,'.npmrc')];
      for(const file of files){fingerprint.update(file+'\0'+(stat(path.join(prepared.stage,file))?hash(path.join(prepared.stage,file)):'absent')+'\0');}
    }
    const inputHash=fingerprint.digest('hex');
    if(record.inputHash&&record.inputHash!==inputHash)throw new Error('Checkpoint project inputs changed');
    writeRecord({...record,inputHash});
    const env={...process.env,CI:'true',TMPDIR:paths.tmp,PNPM_CONFIG_CACHE_DIR:paths.cache,PNPM_CONFIG_STATE_DIR:paths.state,npm_config_cache:paths.npm};
    const sample=()=>{
      const s=fs.statfsSync(mount);
      return {safe:fs.statSync(mount).dev===imageDevice&&s.blocks*s.bsize<=ceiling&&available(parent)>reserve+GiB,usedBytes:(s.blocks-s.bfree)*s.bsize};
    };
    prepared.checkInputs();
    const before=sample();
    result=await runPnpmDiagnostic(['--store-dir',paths.store,'--state-dir',paths.state,'install','--frozen-lockfile','--ignore-scripts','--reporter','ndjson'],{cwd:prepared.stage,env,sample,hardMs:240000,idleMs:90000});
    prepared.markInstallerComplete();
    const after=sample();
    prepared.checkInputs();prepared.checkCandidateInputs();
    expect(hash(path.join(prepared.stage,'pnpm-lock.yaml'))).toBe(lockHash);
    const materialized=prepared.workspaces.filter(rel=>stat(path.join(prepared.stage,rel,'node_modules'))).length;
    let graphFailure=null;
    const graphOK=result.code===0&&await pnpmProjectTreeMatchesLock(prepared.stage,JSON.parse(fs.readFileSync(path.join(prepared.stage,'package.json'),'utf8')),undefined,failure=>{graphFailure=failure;});
    let candidateBytes=null,relocatable=false,validationError=null;
    if(graphOK){try{await validatePnpmWorkspaceStage(prepared);relocatable=true;candidateBytes=pnpmCandidateCopyBytes(prepared,root);}catch(e){validationError=e.message;}}
    ready=true;
    console.log('PNPM_PRIVATE_GRAPH '+JSON.stringify({...result,resumed:Boolean(resume),beforeBytes:before.usedBytes,afterBytes:after.usedBytes,materialized,totalImporters:prepared.workspaces.length,graphOK,graphFailure,relocatable,candidateBytes,validationError,checkpoint:scratch}));
    // A diagnostic can retain cached content, never claim a failed graph passed.
    expect(result.code).toBe(0);expect(graphOK).toBe(true);expect(relocatable).toBe(true);
  }finally{
    try{
      if(owned&&prepared)prepared.dispose();
      if(owned&&attached){
        const detached=command('hdiutil',['detach',mount]);
        if(detached.status!==0||fs.statSync(mount).dev!==fs.statSync(scratch).dev)throw new Error('Unable to detach owned checkpoint: '+scratch);
        attached=false;
      }
      if(owned&&ready){
        writeRecord({...record,phase:'detached'});
        console.log('PNPM_PRIVATE_CHECKPOINT '+JSON.stringify({path:scratch,expiresAt:record.expiresAt,allocatedBytes:stat(image).blocks*512,phase:record.phase}));
      }else if(owned&&!resume&&!attemptedAttach&&scratch){
        fs.rmSync(scratch,{recursive:true,force:true});
      }else if(owned&&scratch){
        console.log('PNPM_PRIVATE_QUARANTINE '+JSON.stringify({path:scratch,phase:'unverified',attached}));
      }
    }finally{fs.closeSync(fd);fs.unlinkSync(lock);}
  }
},660000);
