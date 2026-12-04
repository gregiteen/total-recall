import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MANAGED_NODE_ENV, resolveManagedNodePath, stableNodePath } from './managed-node.mjs';

describe('managed Node path', () => {
  let root;
  let stableNode;
  let oldNode;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-managed-node-'));
    const stableBin = path.join(root, 'stable-bin');
    const oldBin = path.join(root, 'Cellar', 'node', 'old', 'bin');
    fs.mkdirSync(stableBin, { recursive: true });
    fs.mkdirSync(oldBin, { recursive: true });
    stableNode = path.join(stableBin, 'node');
    oldNode = path.join(oldBin, 'node');
    fs.symlinkSync(process.execPath, stableNode);
    fs.symlinkSync(process.execPath, oldNode);
  });

  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('selects an executable stable PATH entry and skips Cellar entries', () => {
    expect(stableNodePath({ PATH: [path.dirname(oldNode), path.dirname(stableNode)].join(path.delimiter) })).toBe(stableNode);
  });

  it('keeps managed execution off PATH and recovers through the stable path after the old executable is removed', () => {
    fs.rmSync(oldNode);
    expect(resolveManagedNodePath({
      env: { [MANAGED_NODE_ENV]: stableNode, PATH: path.dirname(stableNode) },
      argv0: oldNode,
      execPath: oldNode,
    })).toBe(stableNode);
    expect(() => resolveManagedNodePath({
      env: { PATH: path.dirname(stableNode) }, argv0: oldNode, execPath: oldNode,
    })).toThrow(/launch path is unavailable/);
  });

  it('allows PATH selection only for a terminal-attached interactive invocation', () => {
    expect(resolveManagedNodePath({
      env: { PATH: path.dirname(stableNode) }, argv0: oldNode, execPath: oldNode, interactive: true,
    })).toBe(stableNode);
  });

  it('rejects an invalid explicit managed path instead of falling back', () => {
    expect(() => resolveManagedNodePath({
      env: { [MANAGED_NODE_ENV]: oldNode, PATH: path.dirname(stableNode) },
      argv0: stableNode, execPath: stableNode, interactive: true,
    })).toThrow(new RegExp(MANAGED_NODE_ENV));
  });
});
