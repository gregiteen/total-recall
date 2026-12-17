/** Cloudroom deterministic transport acceptance; not a repository gate receipt. */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { hostRoot } from '../core/host.mjs';

export async function remoteFixture(id, expectedExit) {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-cloudroom-'));
  const startedAt = Date.now();
  let result;
  try {
    fs.writeFileSync(path.join(dir, 'fixture.test.cjs'), [
      "const test = require('node:test');",
      "const assert = require('node:assert/strict');",
      "test('deterministic control', async () => {",
      "  await new Promise(resolve => setTimeout(resolve, 3000));",
      "  assert.equal(" + expectedExit + ", 0);",
      "});"
    ].join('\n'));
    const child = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'fixture.test.cjs'], {
      cwd: dir, env: { PATH: process.env.PATH || '', HOME: dir, TMPDIR: dir },
      timeout: 10000, encoding: 'utf8', maxBuffer: 32768
    });
    const finishedAt = Date.now();
    const output = String(child.stdout || '') + String(child.stderr || '');
    result = { id, workspace: path.basename(dir), startedAt, finishedAt,
      exitCode: child.status, signal: child.signal, error: child.error?.code || null,
      outputSha256: createHash('sha256').update(output).digest('hex'),
      testObserved: /# tests 1\b/.test(output) && output.includes('deterministic control'),
      freeMemoryBytes: os.freemem(), node: process.versions.node };
    if (expectedExit === 0) {
      // Availability is not isolation proof. No images pulled or privileges changed.
      const engines = [
        ['docker', ['version', '--format', '{{.Server.Version}}']],
        ['podman', ['info', '--format', '{{.Host.Security.Rootless}}']],
        ['bwrap', ['--version']],
        ['unshare', ['--user', '--map-root-user', '--mount', '--net', '--pid', '--fork', 'true']]
      ];
      result.isolationProbes = Object.fromEntries(engines.map(([tool, args]) => {
        const probe = spawnSync(tool, args, {
          timeout: 2000, encoding: 'utf8', maxBuffer: 4096,
          env: { PATH: process.env.PATH || '', HOME: process.env.HOME || '' }
        });
        const state = probe.error?.code === 'ENOENT' ? 'missing'
          : probe.status === 0 && !probe.error ? 'responsive' : 'unavailable';
        return [tool, { state, exitCode: probe.status, error: probe.error?.code || null }];
      }));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { ...result, cleaned: !fs.existsSync(dir) };
}

export function fixtureCommand(id, expectedExit) {
  if (!/^[a-f0-9-]{36}$/.test(id) || ![0, 1].includes(expectedExit)) throw new Error('Invalid fixture control');
  const source = '(' + remoteFixture.toString() + ')(' + JSON.stringify(id) + ',' + expectedExit +
    ').then(x=>console.log(JSON.stringify(x))).catch(()=>{process.exitCode=1})';
  return "node -e '" + source.replaceAll("'", "'\\''") + "'";
}

async function ownerClient() {
  const { loadPluginModule } = await import(pathToFileURL(path.join(hostRoot(), 'src/core/plugin-runtime.mjs')).href);
  const { createHostClient } = await loadPluginModule('cloudroom', 'host-client', { activeRequired: true });
  return createHostClient();
}

function valid(receipt, id, expectedExit) {
  return receipt?.id === id && /^cq-cloudroom-[\w-]+$/.test(receipt.workspace || '') &&
    receipt.exitCode === expectedExit && receipt.signal === null && receipt.error === null &&
    receipt.testObserved === true && receipt.cleaned === true &&
    /^[a-f0-9]{64}$/.test(receipt.outputSha256 || '') &&
    Number.isFinite(receipt.startedAt) && Number.isFinite(receipt.finishedAt) &&
    receipt.finishedAt > receipt.startedAt;
}

export async function checkCloudroom({ client, makeId = randomUUID } = {}) {
  const owner = client || await ownerClient();
  const ids = [makeId(), makeId()];
  if (ids[0] === ids[1]) throw new Error('Duplicate fixture IDs');
  // All terminal operations settle before aggregation, including owner-confirmed closure.
  const settled = await Promise.allSettled(ids.map((id, expectedExit) =>
    owner.runEnvironmentTerminal('cqcheck', { command: fixtureCommand(id, expectedExit), timeoutMs: 25000 })));
  const results = settled.map((entry, index) => entry.status === 'fulfilled'
    ? { expectedExit: index, terminalClosed: true, ...entry.value }
    : { expectedExit: index, terminalClosed: false, infrastructureFailure: true });
  const validReceipts = settled.every((entry, index) => entry.status === 'fulfilled' && valid(entry.value, ids[index], index));
  const overlapMs = validReceipts ? Math.max(0,
    Math.min(...results.map(r => r.finishedAt)) - Math.max(...results.map(r => r.startedAt))) : 0;
  const independent = validReceipts && results[0].workspace !== results[1].workspace;
  return { schema: 1, backend: 'cloudroom', kind: 'transport-fixture', ok: independent && overlapMs > 0,
    independent, overlapMs, results, repositoryGatesReady: false,
    reason: 'Repository gate execution still requires verified source and isolated runtime admission.' };
}
