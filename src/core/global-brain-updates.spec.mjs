import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { updateGlobalBrainPackages, findLinkedSourceCheckout } from './global-brain-updates.mjs';

const brainPackage = 'total-recall-brain';
const releaseVersion = '3.41.2';

function writePackage(root, name, version, { complete = true } = {}) {
  const directory = path.join(root, name);
  const command = name === brainPackage ? 'total-recall' : 'ssss';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
    name, version, main: 'src/version.mjs', bin: { [command]: 'bin/cli.mjs' },
  }));
  if (!complete) return;
  fs.mkdirSync(path.join(directory, 'src'));
  fs.mkdirSync(path.join(directory, 'bin'));
  fs.writeFileSync(path.join(directory, 'src', 'version.mjs'), `export default ${JSON.stringify(version)};\n`);
  fs.writeFileSync(path.join(directory, 'bin', 'cli.mjs'), "#!/usr/bin/env node\nimport version from '../src/version.mjs';\nconsole.log(version);\n", { mode: 0o755 });
}

function liveCommand(base, root) {
  writePackage(root, brainPackage, '3.41.1');
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  const command = path.join(bin, 'total-recall');
  fs.symlinkSync('../lib/node_modules/total-recall-brain/bin/cli.mjs', command);
  return { command, version: () => execFileSync(process.execPath, [command, '--version'], { encoding: 'utf8' }).trim() };
}

function fakeGlobalRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-global-'));
  const root = path.join(base, 'lib', 'node_modules');
  const checkout = path.join(base, 'src', 'total-recall');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ name: 'total-recall-brain', version: '3.41.1' }));
  return { base, root, checkout };
}

function execFor(root, calls, complete = true) {
  return (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'npm' && args[0] === 'root') return { status: 0, stdout: `${root}\n` };
    if (cmd === 'npm' && args[0] === 'install') {
      const prefix = args[args.indexOf('--prefix') + 1];
      expect(prefix).toBeTruthy();
      expect(path.isAbsolute(prefix)).toBe(true);
      for (const spec of args.filter(value => /@\d+\.\d+\.\d+$/.test(value))) {
        const at = spec.lastIndexOf('@');
        writePackage(path.join(prefix, 'lib', 'node_modules'), spec.slice(0, at), spec.slice(at + 1), { complete });
      }
      return { status: 0 };
    }
    if (cmd === process.execPath) return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf8' }) };
    throw new Error(`Unexpected command: ${cmd}`);
  };
}

describe('updateGlobalBrainPackages', () => {
  it('updates a source checkout linked under a legacy name instead of installing over it', () => {
    const { base, root, checkout } = fakeGlobalRoot();
    try {
      fs.symlinkSync(checkout, path.join(root, 'total-recall'));
      expect(findLinkedSourceCheckout(root, 'total-recall-brain')).toBe(fs.realpathSync(checkout));
      const calls = [], sourced = [];
      const result = updateGlobalBrainPackages({
        versions: { 'total-recall-brain': '3.41.2', '@gregiteen/ssss-cli': '0.11.2' },
        exec: execFor(root, calls),
        sourceUpdate: ({ directory }) => { sourced.push(directory); return { ok: true, installed: '3.41.2', commit: 'abc' }; },
      });
      expect(sourced).toEqual([fs.realpathSync(checkout)]);
      const brain = result.results.find((row) => row.package === 'total-recall-brain');
      expect(brain).toMatchObject({ status: 'updated', source: true });
      expect(calls.some((c) => c.includes('install') && c.includes('total-recall-brain@'))).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('reports a linked checkout a live server runs from as serving, not failed', () => {
    const { base, root, checkout } = fakeGlobalRoot();
    try {
      fs.symlinkSync(checkout, path.join(root, 'total-recall'));
      const result = updateGlobalBrainPackages({
        versions: { 'total-recall-brain': '3.41.2', '@gregiteen/ssss-cli': '0.11.2' },
        exec: execFor(root, []),
        sourceUpdate: () => ({ ok: false, serving: true, error: 'A live server runs from this checkout.' }),
      });
      expect(result.results.find((row) => row.package === 'total-recall-brain')).toMatchObject({ status: 'serving', source: true });
      expect(result.results.find((row) => row.package === 'total-recall-brain').error).toBeUndefined();
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('reports the global root, so a later step can tell what a restart would start', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const report = updateGlobalBrainPackages({ versions: { 'total-recall-brain': '3.41.2' }, exec: execFor(root, []), sourceUpdate: () => { throw new Error('unexpected'); } });
      expect(report.root).toBe(root);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('still installs from the registry when no install or source link exists', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const calls = [];
      const report = updateGlobalBrainPackages({ versions: { [brainPackage]: releaseVersion }, exec: execFor(root, calls), sourceUpdate: () => { throw new Error('unexpected'); } });
      expect(report.results[0].status).toBe('updated');
      expect(calls.some((c) => c.startsWith('npm install --global') && c.includes('total-recall-brain@3.41.2'))).toBe(true);
      expect(execFileSync(process.execPath, [path.join(base, 'bin', 'total-recall')], { encoding: 'utf8' }).trim()).toBe(releaseVersion);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('keeps the old CLI callable during staging and atomically updates its existing bin link', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const { command, version } = liveCommand(base, root);
      const originalLink = fs.readlinkSync(command);
      const calls = [];
      const run = execFor(root, calls);
      const exec = (binary, args) => {
        if (args[0] === 'install') expect(version()).toBe('3.41.1');
        const result = run(binary, args);
        if (args[0] === 'install') expect(version()).toBe('3.41.1');
        return result;
      };
      const report = updateGlobalBrainPackages({ versions: { [brainPackage]: releaseVersion }, exec });
      expect(report.results[0]).toMatchObject({ status: 'updated', installed: releaseVersion });
      expect(fs.readlinkSync(command)).toBe(originalLink);
      expect(version()).toBe(releaseVersion);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('keeps the existing version and its executable when staging omits source files', () => {
    const { base, root } = fakeGlobalRoot();
    try {
      const { version } = liveCommand(base, root);
      const report = updateGlobalBrainPackages({ versions: { [brainPackage]: releaseVersion }, exec: execFor(root, [], false) });
      expect(report.results[0]).toMatchObject({ status: 'failed', installed: '3.41.1' });
      expect(version()).toBe('3.41.1');
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});
