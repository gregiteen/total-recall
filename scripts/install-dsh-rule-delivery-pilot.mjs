import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function run(operation, scope, ownerRoot) {
  const { installNativeDshGate } = await import(pathToFileURL(path.join(ownerRoot, 'src/gate-adapters/dsh.mjs')).href);
  const options = { dshHome: path.join(os.homedir(), '.dsh'), scope, cli: fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url)) };
  const previous = installNativeDshGate(options);
  const result = installNativeDshGate({ ...options, operation });
  const profiles = ['sdk', 'acp', 'headless'];
  try {
    for (const profile of profiles) {
      const dump = spawnSync('dsh', ['--profile', profile, '--dump-config'], {
        cwd: scope, env: { ...process.env, DSH_HOME: options.dshHome, DSH_PRIMARY_RUNTIME: '' },
        encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 20_000,
      });
      assert.equal(dump.status, 0, 'DSH could not compose its ' + profile + ' profile.');
      assert.equal(dump.stdout.includes('id: total-recall-native-gate'), result.installed, 'Incorrect native gate mount in ' + profile);
      if (result.installed) assert(dump.stdout.includes(options.cli) && dump.stdout.includes(options.scope),
        'Incorrect native gate scope or CLI in ' + profile);
    }
  } catch (error) {
    if (operation === 'apply' && !previous.installed) installNativeDshGate({ ...options, operation: 'rollback' });
    throw error;
  }
  console.log(JSON.stringify({ ...result, profiles }));
}

