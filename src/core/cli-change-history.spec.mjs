import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatUnifiedDiff,
  recordCliChange,
  readCliChangeHistory,
  snapshotCommandFiles,
  diffCommandSnapshots,
} from './cli-change-history.mjs';

describe('cli-change-history', () => {
  let root;
  let historyDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-cli-history-'));
    historyDir = path.join(root, 'cli-history');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('produces git-like unified diffs for create, update, remove, and identical content', () => {
    const created = formatUnifiedDiff(null, 'line1\nline2\n', { fromLabel: 'demo.mjs', toLabel: 'demo.mjs' });
    expect(created).toContain('--- /dev/null');
    expect(created).toContain('+++ b/demo.mjs');
    expect(created).toContain('+line1');
    expect(created).toContain('+line2');

    const updated = formatUnifiedDiff('line1\nline2\nline3\n', 'line1\nline2-edited\nline3\n', {
      fromLabel: 'demo.mjs',
      toLabel: 'demo.mjs',
    });
    expect(updated).toContain('--- a/demo.mjs');
    expect(updated).toContain('+++ b/demo.mjs');
    expect(updated).toContain('@@ ');
    expect(updated).toContain('-line2');
    expect(updated).toContain('+line2-edited');

    const removed = formatUnifiedDiff('line1\n', null, { fromLabel: 'demo.mjs', toLabel: 'demo.mjs' });
    expect(removed).toContain('--- a/demo.mjs');
    expect(removed).toContain('+++ /dev/null');
    expect(removed).toContain('-line1');

    expect(formatUnifiedDiff('same\n', 'same\n')).toBe('');
  });

  it('records monotonic versions and diffs across create, update, promote, and remove', () => {
    const v1 = recordCliChange({
      historyDir,
      name: 'deploy-check',
      action: 'create',
      scope: 'project',
      before: null,
      after: 'console.log("v1");\n',
      actor: 'tester',
    });
    const v2 = recordCliChange({
      historyDir,
      name: 'deploy-check',
      action: 'update',
      scope: 'project',
      before: 'console.log("v1");\n',
      after: 'console.log("v2");\n',
      actor: 'tester',
    });
    const v3 = recordCliChange({
      historyDir,
      name: 'deploy-check',
      action: 'promote',
      scope: 'project',
      before: null,
      after: 'console.log("v2");\n',
      targetPlugin: 'ops-tools',
      actor: 'tester',
    });
    const v4 = recordCliChange({
      historyDir,
      name: 'deploy-check',
      action: 'remove',
      scope: 'project',
      before: 'console.log("v2");\n',
      after: null,
      actor: 'tester',
    });

    expect([v1.version, v2.version, v3.version, v4.version]).toEqual([1, 2, 3, 4]);
    expect(v1.beforeSha256).toBeNull();
    expect(v1.afterSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(v2.diff).toContain('-console.log("v1");');
    expect(v2.diff).toContain('+console.log("v2");');
    expect(v3.diff).toContain('+++ b/plugins/ops-tools/commands/deploy-check.mjs');
    expect(v4.afterSha256).toBeNull();

    const perCommand = readCliChangeHistory({ historyDir, name: 'deploy-check' });
    const changelog = readCliChangeHistory({ historyDir });
    expect(perCommand).toHaveLength(4);
    expect(changelog).toHaveLength(4);
    expect(perCommand.map((e) => e.action)).toEqual(['create', 'update', 'promote', 'remove']);
  });

  it('snapshots command directories and detects create, update, remove, and promote changes', () => {
    const dir = path.join(root, 'commands');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'alpha.mjs'), 'export default () => 1;\n');

    const snap1 = snapshotCommandFiles([{ scope: 'project', dir }]);
    fs.writeFileSync(path.join(dir, 'alpha.mjs'), 'export default () => 2;\n');
    fs.writeFileSync(path.join(dir, 'beta.mjs'), 'export default () => 3;\n');
    const snap2 = snapshotCommandFiles([{ scope: 'project', dir }]);

    const changes = diffCommandSnapshots(snap1, snap2, { action: 'update' });
    expect(changes.map((c) => `${c.action}:${c.name}`)).toEqual(['update:alpha', 'create:beta']);

    const promoted = diffCommandSnapshots(snap2, snap2, {
      action: 'promote',
      commandName: 'alpha',
      targetPlugin: 'my-plugin',
    });
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({ name: 'alpha', action: 'promote', targetPlugin: 'my-plugin' });
  });
});
