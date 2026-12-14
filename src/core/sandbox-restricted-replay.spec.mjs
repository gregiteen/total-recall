import {describe,it,expect,vi} from 'vitest';
vi.mock('./logger.mjs',()=>({logger:{info:vi.fn(),warn:vi.fn(),error:vi.fn(),debug:vi.fn()}}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {runRestrictedReplay} from './sandbox.mjs';
const H=b=>'sha256:'+createHash('sha256').update(b).digest('hex');
function run(source,input='',extra={}){
 const bytes=Buffer.from(source);
 return runRestrictedReplay({modules:[{name:'worker.mjs',bytes}],entry:'worker.mjs',sourcePins:{'worker.mjs':H(bytes)},input:Buffer.from(input),...extra});
}
describe('fail-closed restricted trusted replay',()=>{
 it('requires valid pins and never falls back on unsupported platforms',()=>{
  const r=run('console.log("must not execute")','',{sourcePins:{'worker.mjs':'invalid'}});
  expect(r.success).toBe(false);
  expect(r.reason).toBe(process.platform==='darwin'?'source_pin_mismatch':'isolation_unavailable');
 });
 it.skipIf(process.platform!=='darwin')('runs fixed source and consumes bounded stdin',()=>{
  const r=run('let s=""; for await(const c of process.stdin)s+=c;console.log(s)','proof bytes');
  expect(r.success).toBe(true);
  expect(r.output.trim()).toBe('proof bytes');
  expect(r.isolation).toBe('darwin-targeted-os-and-node-permissions');
 });
 it.skipIf(process.platform!=='darwin')('denies synthetic file, process, network and worker operations',()=>{
  const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'tr-denial-fixture-'));
  try{
   const sentinel=path.join(tmp,'sentinel');fs.writeFileSync(sentinel,'unchanged');
   const source=`import fs from 'node:fs';import net from 'node:net';import {spawnSync} from 'node:child_process';import {Worker} from 'node:worker_threads';import assert from 'node:assert/strict';
const p=${JSON.stringify(sentinel)};
for(const fn of [()=>fs.readFileSync(p),()=>fs.writeFileSync(p,'changed'),()=>spawnSync(process.execPath,['--version']),()=>new Worker('0',{eval:true})])assert.throws(fn,e=>e.code==='ERR_ACCESS_DENIED');
await new Promise((resolve,reject)=>{try{const s=net.connect({host:'127.0.0.1',port:1});s.on('connect',()=>{s.destroy();reject(Error('network allowed'))});s.on('error',e=>e.code==='ERR_ACCESS_DENIED'?resolve():reject(e));}catch(e){e.code==='ERR_ACCESS_DENIED'?resolve():reject(e);}});console.log('denied');`;
   const r=run(source);expect(r.success).toBe(true);expect(r.output.trim()).toBe('denied');expect(fs.readFileSync(sentinel,'utf8')).toBe('unchanged');
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
 });
 it.skipIf(process.platform!=='darwin')('kills timeout and caps output',()=>{
  expect(run('while(true){}','',{timeoutMs:200}).reason).toBe('timeout');
  expect(run('console.log("x".repeat(50000))').success).toBe(false);
 });
});
