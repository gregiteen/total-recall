// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MANAGED_NODE_ENV, resolveManagedNodePath } from './stable-node.mjs';

describe('stable Node launcher', () => {
  let root, oldNode, stable;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-stable-node-'));
    oldNode = path.join(root, 'Cellar', 'node', 'old', 'bin', 'node');
    stable = path.join(root, 'bin', 'node');
    for (const file of [oldNode, stable]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.symlinkSync(process.execPath, file);
    }
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  it('recovers a legacy Homebrew launcher after a removed executable', () => {
    fs.unlinkSync(oldNode);
    expect(resolveManagedNodePath({ env: {}, argv0: 'node', execPath: oldNode })).toBe(stable);
  });
  it('prefers the explicitly pinned stable launcher', () => {
    expect(resolveManagedNodePath({ env: { [MANAGED_NODE_ENV]: stable }, argv0: oldNode, execPath: oldNode })).toBe(stable);
  });
  it('rejects an explicit invalid launcher instead of silently changing installations', () => {
    expect(() => resolveManagedNodePath({ env: { [MANAGED_NODE_ENV]: oldNode }, argv0: stable, execPath: stable })).toThrow(MANAGED_NODE_ENV);
  });
  it('does not search unrelated PATH for managed work', () => {
    const other = path.join(root, 'other', 'bin');
    fs.mkdirSync(other, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(other, 'node'));
    fs.unlinkSync(stable);
    const options = { env: { PATH: other }, argv0: 'node', execPath: oldNode };
    expect(() => resolveManagedNodePath(options)).toThrow('launch path is unavailable');
    expect(resolveManagedNodePath({ ...options, interactive: true })).toBe(path.join(other, 'node'));
  });
});
