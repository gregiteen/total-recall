// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

vi.mock('../core/daemon-control.mjs', () => ({ startDaemon: vi.fn(), stopDaemon: vi.fn(), readPid: vi.fn(), getDaemonObservation: vi.fn() }));
vi.mock('./agent-dir.mjs', () => ({ resolveBrainDir: () => '/fixture/brain' }));

import { repairLaunchdExecutable } from './daemon.mjs';
import { stableNodePath, isVersionedCellarPath } from '../core/stable-node.mjs';
import { renderLaunchPlist } from './deploy.mjs';

const roots = [];
function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-launchd-'));
  roots.push(root);
  return root;
}
// Real macOS plutil: the same converter the launchd code path uses.
function writePlist(file, programArguments) {
  const json = JSON.stringify({ Label: 'com.totalrecall.daemon', ProgramArguments: programArguments, KeepAlive: true });
  const xml = spawnSync('plutil', ['-convert', 'xml1', '-o', file, '-'], { input: json, encoding: 'utf8' });
  if (xml.status !== 0) throw new Error(`fixture plist failed: ${xml.stderr}`);
}
function readArgs(file) {
  const out = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  return JSON.parse(out.stdout).ProgramArguments;
}
// Build a Homebrew-shaped layout: Cellar version dir plus a stable PATH symlink into it.
function homebrew(root, version) {
  const cellarBin = path.join(root, 'Cellar', 'node', version, 'bin');
  fs.mkdirSync(cellarBin, { recursive: true });
  fs.writeFileSync(path.join(cellarBin, 'node'), '#!/bin/sh\n', { mode: 0o755 });
  return path.join(cellarBin, 'node');
}
function link(root, target) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stable = path.join(bin, 'node');
  fs.rmSync(stable, { force: true });
  fs.symlinkSync(target, stable);
  return stable;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('stable Node selection', () => {
  it('skips a Cellar version directory that comes first on PATH', () => {
    const root = tempRoot();
    homebrew(root, '25.9.0_1');
    const stable = link(root, path.join(root, 'Cellar', 'node', '25.9.0_1', 'bin', 'node'));
    const cellarBin = path.join(root, 'Cellar', 'node', '25.9.0_1', 'bin');
    expect(stableNodePath({ PATH: [cellarBin, path.join(root, 'bin')].join(path.delimiter) })).toBe(stable);
  });

  it('fails loudly when only a Cellar path exists', () => {
    const root = tempRoot();
    homebrew(root, '25.9.0_1');
    const cellarBin = path.join(root, 'Cellar', 'node', '25.9.0_1', 'bin');
    expect(() => stableNodePath({ PATH: cellarBin })).toThrow('No stable node executable');
    expect(isVersionedCellarPath(path.join(cellarBin, 'node'))).toBe(true);
  });
});

describe('launch plist rendering', () => {
  it('writes the stable node path and refuses a Cellar path', () => {
    const root = tempRoot();
    const templates = path.join(root, 'templates');
    fs.mkdirSync(templates);
    fs.writeFileSync(path.join(templates, 'com.totalrecall.daemon.plist'), '<string>__NODE__</string><string>__ROOT__</string><string>__HOME__</string>');
    const stable = path.join(root, 'bin', 'node');
    const rendered = renderLaunchPlist('com.totalrecall.daemon.plist', { root: '/pkg', home: '/h', node: stable, templatesDir: templates });
    expect(rendered).toContain(`<string>${stable}</string>`);
    expect(rendered).not.toContain('/Cellar/');
    expect(() => renderLaunchPlist('com.totalrecall.daemon.plist', {
      root: '/pkg', home: '/h', node: '/opt/homebrew/Cellar/node/25.9.0_1/bin/node', templatesDir: templates,
    })).toThrow('not stable');
  });
});

describe('launchd executable repair after a Node upgrade', () => {
  it('replaces a removed versioned executable with the stable command and leaves a valid job alone', () => {
    const root = tempRoot();
    const oldNode = homebrew(root, '25.9.0_1');
    const stable = link(root, oldNode);
    const plistPath = path.join(root, 'com.totalrecall.daemon.plist');
    writePlist(plistPath, [oldNode, 'src/core/daemon-loop.mjs']);

    // Upgrade: the old Cellar version is removed and the stable link moves to the new version.
    fs.rmSync(path.join(root, 'Cellar', 'node', '25.9.0_1'), { recursive: true, force: true });
    homebrew(root, '26.1.0');
    fs.rmSync(stable, { force: true });
    fs.symlinkSync(path.join(root, 'Cellar', 'node', '26.1.0', 'bin', 'node'), stable);

    const result = repairLaunchdExecutable({ plistPath, stableNode: () => stable });
    expect(result).toEqual({ repaired: true, from: oldNode, to: stable });
    expect(readArgs(plistPath)).toEqual([stable, 'src/core/daemon-loop.mjs']);

    // A second pass over a valid stable definition changes nothing.
    expect(repairLaunchdExecutable({ plistPath, stableNode: () => stable })).toMatchObject({ repaired: false });
  });

  it('keeps the existing plist and throws when no stable executable can be selected', () => {
    const root = tempRoot();
    const oldNode = homebrew(root, '25.9.0_1');
    fs.rmSync(path.join(root, 'Cellar', 'node', '25.9.0_1'), { recursive: true, force: true });
    const plistPath = path.join(root, 'com.totalrecall.daemon.plist');
    writePlist(plistPath, [oldNode, 'daemon-loop.mjs']);
    expect(() => repairLaunchdExecutable({ plistPath, stableNode: () => { throw new Error('No stable node executable on PATH.'); } }))
      .toThrow('No stable node executable');
    expect(readArgs(plistPath)).toEqual([oldNode, 'daemon-loop.mjs']);
  });
});
