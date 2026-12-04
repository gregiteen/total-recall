// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

vi.mock('../core/daemon-control.mjs', () => ({ startDaemon: vi.fn(), stopDaemon: vi.fn(), readPid: vi.fn(), getDaemonObservation: vi.fn() }));
vi.mock('./agent-dir.mjs', () => ({ resolveBrainDir: () => '/fixture/brain' }));

import { ensureLaunchdDaemon } from './daemon.mjs';

const UID = 501; // fixture uid: the fake never sends a command to a real GUI domain
const LABEL = 'com.totalrecall.daemon';
const TARGET = `gui/${UID}/${LABEL}`;
const roots = [];
const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ensure-'));
  roots.push(root);
  return root;
}

function homebrewNode(root, version) {
  const dir = path.join(root, 'Cellar', 'node', version, 'bin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\n', { mode: 0o755 });
  return path.join(dir, 'node');
}

// A stable PATH link (bin/node) into a Cellar version, with PATH pinned to that fixture bin directory.
function stableLink(root) {
  const cellarNode = homebrewNode(root, '26.1.0');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const stable = path.join(bin, 'node');
  fs.symlinkSync(cellarNode, stable);
  process.env.PATH = fixturePath(bin);
  return stable;
}

// The fixture bin directory leads PATH; system directories stay after it so plutil still resolves.
function fixturePath(bin) {
  return [bin, '/usr/bin', '/bin'].join(path.delimiter);
}

function writePlist(file, programArguments) {
  const json = JSON.stringify({ Label: LABEL, ProgramArguments: programArguments, KeepAlive: true });
  const xml = spawnSync('plutil', ['-convert', 'xml1', '-o', file, '-'], { input: json, encoding: 'utf8' });
  if (xml.status !== 0) throw new Error(`fixture plist failed: ${xml.stderr}`);
}

function readArgs(file) {
  return JSON.parse(spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }).stdout).ProgramArguments;
}

/**
 * A launchd and brain-lock model. Every launchctl call must name the fixture GUI daemon target.
 * plutil runs for real so the plist repair is proven against the actual converter.
 */
function fakeLaunchd({ loaded, launchdPid, lock, program, plistPath, failBootout = 0, onBootstrap, onKickstart, stopClearsLock = true }) {
  const state = { loaded, launchdPid, lock, program, failBootout, calls: [] };
  const run = (cmd, args = [], opts = {}) => {
    if (cmd === 'plutil') return spawnSync(cmd, args, opts);
    if (cmd !== 'launchctl') throw new Error(`unexpected command ${cmd}`);
    const verb = args[0];
    // kickstart takes its service target after the -k flag; every other verb takes it second.
    const target = verb === 'kickstart' ? args[2] : args[1];
    const scoped = verb === 'bootstrap' ? target === `gui/${UID}` : target === TARGET || (verb === 'list' && target === LABEL);
    if (!scoped) throw new Error(`launchctl ${verb} ${target} is outside the fixture GUI daemon scope`);
    state.calls.push(verb);
    const ok = { status: 0, stdout: '', stderr: '' };
    switch (verb) {
      case 'print': return state.loaded ? { ...ok, stdout: `\tprogram = ${state.program}\n` } : { ...ok, status: 113 };
      case 'enable': return ok;
      case 'bootout':
        if (state.failBootout > 0) { state.failBootout--; return { ...ok, status: 5, stderr: 'Boot-out failed: 5' }; }
        if (state.launchdPid && state.lock === state.launchdPid && stopClearsLock) state.lock = null;
        state.loaded = false; state.launchdPid = 0;
        return ok;
      case 'list':
        if (!state.loaded) return { ...ok, status: 113, stderr: 'Could not find service' };
        return { ...ok, stdout: `{\n\t"PID" = ${state.launchdPid};\n\t"Label" = "${LABEL}";\n}` };
      case 'bootstrap':
        // launchd runs the executable the plist names at load time.
        state.loaded = true; state.program = readArgs(plistPath)[0]; state.launchdPid = onBootstrap(state);
        return ok;
      case 'kickstart':
        state.launchdPid = onKickstart(state);
        return ok;
      default: throw new Error(`unmodelled launchctl verb ${verb}`);
    }
  };
  return { state, run };
}

function fixtureDeps({ run, lock, stopOwner = async () => true }) {
  return {
    uid: UID,
    run,
    readOwner: async () => lock.current,
    stopOwner,
    sleep: async () => {},
    settleMs: 0,
  };
}

describe('launchd ensure with a stale executable', () => {
  it('repairs the Cellar path, boots out, waits, bootstraps, restarts, and succeeds when the launched PID owns the lock', async () => {
    const root = fixtureRoot();
    const oldNode = homebrewNode(root, '25.9.0_1');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const stable = path.join(bin, 'node');
    fs.symlinkSync(oldNode, stable);
    process.env.PATH = fixturePath(bin); // node-local PATH is the stable machine configuration

    const plistPath = path.join(root, `${LABEL}.plist`);
    writePlist(plistPath, [oldNode, 'src/core/daemon-loop.mjs']);

    // Upgrade simulation: the Cellar version is removed, the stable link moves to the new version.
    fs.rmSync(path.join(root, 'Cellar', 'node', '25.9.0_1'), { recursive: true, force: true });
    homebrewNode(root, '26.1.0');
    fs.rmSync(stable, { force: true });
    fs.symlinkSync(path.join(root, 'Cellar', 'node', '26.1.0', 'bin', 'node'), stable);

    const lock = { current: 111 };
    const { state, run } = fakeLaunchd({
      loaded: true, launchdPid: 111, lock: 111, program: oldNode, plistPath,
      onBootstrap: () => { lock.current = 222; return 222; },
      onKickstart: () => { lock.current = 333; return 333; },
    });
    const result = await ensureLaunchdDaemon(['--restart'], { ...fixtureDeps({ run, lock }), plistPath, label: LABEL });

    expect(readArgs(plistPath)).toEqual([stable, 'src/core/daemon-loop.mjs']);
    // print: loaded before; bootout; print: wait loop sees it unloaded; print: post-wait confirmation;
    // enable; list: absent, so bootstrap; list: PID read for ownership; kickstart -k; list: final PID read.
    expect(state.calls).toEqual(['print', 'bootout', 'print', 'print', 'enable', 'list', 'bootstrap', 'list', 'kickstart', 'list']);
    expect(result).toEqual({ ok: true, manager: 'launchd', pid: 333, enabled: true });
  });

  it('fails when the launched PID does not own the brain lock', async () => {
    const root = fixtureRoot();
    const plistPath = path.join(root, `${LABEL}.plist`);
    const stable = stableLink(root); // valid stable path, so no repair runs
    writePlist(plistPath, [stable, 'src/core/daemon-loop.mjs']);

    // launchd starts PID 333, but a foreign detached daemon (999) keeps the brain lock.
    const lock = { current: 999 };
    const { run } = fakeLaunchd({
      loaded: true, launchdPid: 111, lock: 999, program: stable, plistPath,
      onBootstrap: () => 222,
      onKickstart: () => 333,
    });
    await expect(ensureLaunchdDaemon(['--restart'], {
      ...fixtureDeps({ run, lock, stopOwner: async () => true }), plistPath, label: LABEL,
    })).rejects.toThrow('Managed daemon did not retain ownership of the brain lock');
  });

  it('succeeds without a repair when the executable is valid, and never boots out a healthy job', async () => {
    const root = fixtureRoot();
    const plistPath = path.join(root, `${LABEL}.plist`);
    const stable = stableLink(root);
    writePlist(plistPath, [stable, 'src/core/daemon-loop.mjs']);
    const lock = { current: 222 };
    const { state, run } = fakeLaunchd({
      loaded: true, launchdPid: 222, lock: 222, program: stable, plistPath,
      onBootstrap: () => 222, onKickstart: () => 333,
    });
    const result = await ensureLaunchdDaemon([], { ...fixtureDeps({ run, lock }), plistPath, label: LABEL });
    expect(state.calls).not.toContain('bootout');
    expect(result.pid).toBe(222);
  });

  it('retries the reload after a failed bootout instead of skipping it on the corrected plist', async () => {
    const root = fixtureRoot();
    const oldNode = homebrewNode(root, '25.9.0_1');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const stable = path.join(bin, 'node');
    fs.symlinkSync(oldNode, stable);
    process.env.PATH = fixturePath(bin);
    const plistPath = path.join(root, `${LABEL}.plist`);
    writePlist(plistPath, [oldNode, 'src/core/daemon-loop.mjs']);
    fs.rmSync(path.join(root, 'Cellar', 'node', '25.9.0_1'), { recursive: true, force: true });
    homebrewNode(root, '26.1.0');
    fs.rmSync(stable, { force: true });
    fs.symlinkSync(path.join(root, 'Cellar', 'node', '26.1.0', 'bin', 'node'), stable);

    const lock = { current: 111 };
    const { state, run } = fakeLaunchd({
      loaded: true, launchdPid: 111, lock: 111, program: oldNode, plistPath, failBootout: 1,
      onBootstrap: () => { lock.current = 222; return 222; },
      onKickstart: () => { lock.current = 333; return 333; },
    });
    const deps = { ...fixtureDeps({ run, lock }), plistPath, label: LABEL };

    // First attempt: the plist is corrected, but bootout fails and the old job stays loaded.
    await expect(ensureLaunchdDaemon(['--restart'], deps)).rejects.toThrow('launchctl bootout failed');
    expect(readArgs(plistPath)).toEqual([stable, 'src/core/daemon-loop.mjs']);
    expect(state.loaded).toBe(true);
    expect(state.program).toBe(oldNode);

    // Retry: the loaded program still differs from the corrected plist, so the job is reloaded.
    state.calls.length = 0;
    const result = await ensureLaunchdDaemon(['--restart'], deps);
    expect(state.calls).toContain('bootout');
    expect(state.program).toBe(stable);
    expect(result).toEqual({ ok: true, manager: 'launchd', pid: 333, enabled: true });
  });
});
