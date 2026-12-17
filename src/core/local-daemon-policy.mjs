// Host-local operator preference, independent of project roots and mesh availability.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function localDaemonDisabled({ home = os.homedir() } = {}) {
  try {
    fs.statSync(path.join(home, '.agent', 'config', 'local-daemon-disabled'));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}
export function assertLocalDaemonAllowed(options) {
  if (localDaemonDisabled(options)) throw new Error('Local daemon disabled by host policy; use the configured cloud daemon.');
}
