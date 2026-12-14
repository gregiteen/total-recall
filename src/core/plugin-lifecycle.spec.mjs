import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { withRepositoryPluginLifecycle } from './plugin-lifecycle.mjs';

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('withRepositoryPluginLifecycle', () => {
  it('resolves supported .agent/skills -> ../.agents/skills alias inside projectRoot', async () => {
    const projectRoot = makeTempDir('tr-lifecycle-alias-');
    fs.mkdirSync(path.join(projectRoot, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.agent'), { recursive: true });
    fs.symlinkSync(path.join('..', '.agents', 'skills'), path.join(projectRoot, '.agent', 'skills'));

    const realRoot = fs.realpathSync(projectRoot);
    const seenBrain = await withRepositoryPluginLifecycle(projectRoot, 'meta-harness', async (brain) => brain);
    expect(seenBrain).toBe(path.join(realRoot, '.agents', 'skills', 'total-recall'));
  });

  it('rejects external .agent/skills symlinks', async () => {
    const projectRoot = makeTempDir('tr-lifecycle-ext-');
    const outsideDir = makeTempDir('tr-lifecycle-outside-');
    fs.mkdirSync(path.join(projectRoot, '.agent'), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(projectRoot, '.agent', 'skills'));

    await expect(
      withRepositoryPluginLifecycle(projectRoot, 'meta-harness', async () => 'ok')
    ).rejects.toThrow(/Unsafe project skills link/);
  });

  it('rejects symlinked .agent directory', async () => {
    const projectRoot = makeTempDir('tr-lifecycle-agent-link-');
    const outsideDir = makeTempDir('tr-lifecycle-outside-agent-');
    fs.symlinkSync(outsideDir, path.join(projectRoot, '.agent'));

    await expect(
      withRepositoryPluginLifecycle(projectRoot, 'meta-harness', async () => 'ok')
    ).rejects.toThrow(/Plugin lifecycle paths must be real directories/);
  });
});
