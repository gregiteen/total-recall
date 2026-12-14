// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { brainUpdateLockPath, acquireBrainUpdateLock } from './brain-update-lock.mjs';

const mod = new URL('./brain-update-lock.mjs', import.meta.url).href;
const worker = `
import fs from 'node:fs';
import {brainUpdateLockPath,acquireBrainUpdateLock} from ${JSON.stringify(mod)};
const [owner, mode, readyFile, releaseFile] = process.argv.slice(1);
const lock = brainUpdateLockPath(owner);
let fd;
try {
  fd=acquireBrainUpdateLock(lock,{waitMs:0});
  console.log('acquired:'+process.pid);
  if (mode === 'hold') {
    fs.writeFileSync(readyFile+'.'+process.pid,String(process.pid));
    fs.renameSync(readyFile+'.'+process.pid,readyFile);
    const deadline=Date.now()+10000;
    while (!fs.existsSync(releaseFile) && Date.now()<deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,25);
  }
} catch(error) { console.log('blocked:'+error.message); }
finally { if(fd!==undefined){fs.closeSync(fd);fs.unlinkSync(lock);} }
`;

describe('cross-process owner-lock admission',()=>{
  let temp, owner, lock, a, b;
  beforeEach(()=>{
    temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-lock-admission-')));
    owner=path.join(temp,'repo');fs.mkdirSync(owner);
    lock=brainUpdateLockPath(owner);
    a=path.join(temp,'tmp-a');b=path.join(temp,'tmp-b');fs.mkdirSync(a);fs.mkdirSync(b);
  });
  afterEach(()=>{fs.rmSync(lock,{force:true});fs.rmSync(temp,{recursive:true,force:true});});
  const child=(dir, mode='try',ready='',release='')=>{
    const p=spawn(process.execPath,['--input-type=module','-e',worker,owner,mode,ready,release],{env:{...process.env,TMPDIR:dir},stdio:['ignore','pipe','pipe']});
    let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);
    const done=new Promise((resolve,reject)=>{
      p.once('error',reject);
      p.once('close',(code,signal)=>resolve({code,signal,out:out.trim(),err}));
    });
    return {p,done};
  };
  const waitFile=async file=>{
    const start=Date.now();
    while(!fs.existsSync(file)){if(Date.now()-start>5000)throw new Error('fixture did not acquire lock');await new Promise(r=>setTimeout(r,15));}
  };
  it.skipIf(process.platform==='win32')('blocks a second process with a different TMPDIR, then reclaims a killed owner',async()=>{
    const ready=path.join(temp,'ready'), release=path.join(temp,'release');
    const first=child(a,'hold',ready,release);
    try{
      await waitFile(ready);
      const second=await child(b).done;
      expect(second.code,second.err).toBe(0);
      expect(second.out).toMatch(/^blocked:.*still holds/);
      first.p.kill('SIGKILL');await first.done;
      const recovered=await child(b).done;
      expect(recovered.out).toMatch(/^acquired:/);
      expect(fs.existsSync(lock)).toBe(false);
    }finally{if(first.p.exitCode===null&&!first.p.signalCode){first.p.kill('SIGKILL');await first.done;}}
  },15000);
  it.skipIf(process.platform==='win32')('lets only one of concurrent stale-lock contenders enter the critical section',async()=>{
    const ready=path.join(temp,'ready'), release=path.join(temp,'release');
    const dead=child(a,'hold',path.join(temp,'dead-ready'),path.join(temp,'dead-release'));
    await waitFile(path.join(temp,'dead-ready'));dead.p.kill('SIGKILL');await dead.done;
    const contenders=Array.from({length:5},(_,i)=>child(i%2?a:b,'hold',ready,release));
    try{
      await waitFile(ready);
      const holder=Number(fs.readFileSync(ready,'utf8'));
      const others=contenders.filter(item=>item.p.pid!==holder);
      const outcomes=await Promise.all(others.map(item=>item.done));
      expect(others.length).toBe(4);
      expect(outcomes.map(result=>result.out)).toEqual(Array(4).fill(expect.stringMatching(/^blocked:/)));
      expect(Number(fs.readFileSync(lock,'utf8'))).toBe(holder);
      fs.writeFileSync(release,'');
      expect((await contenders.find(item=>item.p.pid===holder).done).out).toMatch(/^acquired:/);
      expect(fs.existsSync(lock)).toBe(false);
    }finally{for(const item of contenders){if(item.p.exitCode===null&&!item.p.signalCode){item.p.kill('SIGKILL');await item.done;}}}
  },15000);
  it.skipIf(process.platform==='win32')('honors an old-version owner file in the current TMPDIR',()=>{
    const script=`
      import fs from 'node:fs';import path from 'node:path';import os from 'node:os';
      import {brainUpdateLockPath,acquireBrainUpdateLock} from ${JSON.stringify(mod)};
      const lock=brainUpdateLockPath(process.argv[1]);
      const old=path.join(os.tmpdir(),path.basename(lock));
      fs.writeFileSync(old,String(process.pid));
      try { const fd=acquireBrainUpdateLock(lock,{waitMs:0}); fs.closeSync(fd);fs.unlinkSync(lock); console.log('incorrectly acquired'); }
      catch(error){console.log(error.message);}
      finally{fs.unlinkSync(old);}
    `;
    const result=spawnSync(process.execPath,['--input-type=module','-e',script,owner],{env:{...process.env,TMPDIR:a},encoding:'utf8'});
    expect(result.status,result.stderr).toBe(0);
    expect(result.stdout).toContain('still holds');
    expect(fs.existsSync(lock)).toBe(false);
  });
});
