// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { callerStorePath, withCallerStore, readCaller, writeCaller } from './preflight-caller-store.mjs';
import { noteCaller, takeCaller } from './preflight-receipt.mjs';

const storeModule = new URL('./preflight-caller-store.mjs', import.meta.url).href;
const receiptModule = new URL('./preflight-receipt.mjs', import.meta.url).href;
const readLine = child => new Promise((resolve, reject) => {
  let output = '';
  child.stdout.on('data', chunk => {
    output += chunk.toString();
    if (output.includes('\n')) resolve(output.split('\n')[0]);
  });
  child.once('error', reject);
  child.once('exit', code => reject(new Error('Process exited before ready: ' + code)));
});

describe('crash-safe caller store', () => {
  let home, root, args;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-caller-home-'));
    root = path.join(home, 'repo');
    fs.mkdirSync(root);
    args = ['--task', 'private fixture query', '--action', 'read'];
  });
  afterEach(() => {
    fs.rmSync(path.dirname(callerStorePath(home)), { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });
  it('recovers an interrupted writer and never grants its uncommitted claim', async () => {
    expect(withCallerStore(home, db => { writeCaller(db, 'fixture', { at: 1, value: 'committed' }); return true; })).toBe(true);
    const script = `import { withCallerStore, writeCaller } from ${JSON.stringify(storeModule)};
      withCallerStore(process.argv[1], db => {
        writeCaller(db, 'fixture', {at: 2, value: 'uncommitted'});
        console.log('locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
      });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, home], { stdio: ['ignore','pipe','pipe'] });
    const exited = once(child, 'exit');
    try {
      expect(await readLine(child)).toBe('locked');
      expect(withCallerStore(home, () => 'should not enter')).toBeNull();
      child.kill('SIGKILL');
      await exited;
      expect(withCallerStore(home, db => readCaller(db, 'fixture'))).toEqual({ at: 1, value: 'committed' });
      expect(withCallerStore(home, db => { writeCaller(db, 'fixture', { at: 3, value: 'recovered' }); return true; })).toBe(true);
      expect(withCallerStore(home, db => readCaller(db, 'fixture')).value).toBe('recovered');
    } finally { if (child.exitCode === null && !child.signalCode) { child.kill('SIGKILL'); await exited; } }
  });
  it.skipIf(process.platform === 'win32')('binds one admission across two different TMPDIRs and keeps the store private', () => {
    const tmpA = path.join(home, 'scratch-a'), tmpB = path.join(home, 'scratch-b');
    fs.mkdirSync(tmpA); fs.mkdirSync(tmpB);
    const script = `import {noteCaller,takeCaller} from ${JSON.stringify(receiptModule)};
      const [home,root,encoded,verb] = process.argv.slice(1);
      const args = JSON.parse(encoded);
      console.log(JSON.stringify(verb === 'note'
        ? noteCaller(root, 'fixture-session', 'ack', args, {home})
        : takeCaller(root, 'ack', {home,args}))); `;
    const run = (dir, verb) => {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, home, root, JSON.stringify(args), verb], { env: {...process.env,TMPDIR:dir}, encoding:'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return JSON.parse(r.stdout.trim());
    };
    expect(run(tmpA, 'note')).toBe(true);
    expect(run(tmpB, 'take')).toBe('fixture-session');
    expect(run(tmpA, 'take')).toBeNull();
    const file = callerStorePath(home);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(file).includes(Buffer.from(args[1]))).toBe(false);
  });
  it('serializes real independent process claims so only one can receive the caller', async () => {
    expect(noteCaller(root, 'single-owner', 'ack', args, {home})).toBe(true);
    const script = `import {takeCaller} from ${JSON.stringify(receiptModule)};
      const [home, root, args] = process.argv.slice(1);
      console.log(JSON.stringify(takeCaller(root, 'ack', {home, args:JSON.parse(args)}))); `;
    const claim = () => new Promise((resolve,reject) => {
      const child = spawn(process.execPath, ['--input-type=module','-e',script,home,root,JSON.stringify(args)], {stdio:['ignore','pipe','pipe']});
      let out='', err='';
      child.stdout.on('data', chunk => out+=chunk);
      child.stderr.on('data', chunk => err+=chunk);
      child.once('error', reject);
      child.once('close', status => { if(status !== 0) return reject(new Error(err)); try { resolve(JSON.parse(out)); } catch(error){ reject(error); } });
    });
    const claims = await Promise.all([claim(),claim(),claim(),claim()]);
    expect(claims.filter(Boolean)).toEqual(['single-owner']);
    expect(takeCaller(root,'ack',{home,args})).toBeNull();
  });
});
