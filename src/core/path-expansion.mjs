import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Directories every process has on PATH, including one started by launchd. */
export const SYSTEM_PATH_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/**
 * Order an expanded PATH. The caller's order is kept. A common directory that is
 * missing from the active PATH goes before the first system default already on
 * it (or at the end when there is none), so a user-installed tool is found
 * before the system one under launchd's bare PATH. Missing system defaults go
 * last. Duplicates and directories that do not exist are dropped.
 *
 * @param {string[]} activePaths directories already on PATH, in order
 * @param {string[]} commonPaths directories to make available, in preference order
 * @param {(dir: string) => boolean} [exists] existence check
 * @returns {string[]}
 */
export function orderExpandedPath(activePaths, commonPaths, exists = fs.existsSync) {
  const system = new Set(SYSTEM_PATH_DIRS);
  const active = [...new Set((activePaths || []).filter(Boolean))];
  const onPath = new Set(active);
  const missing = [...new Set((commonPaths || []).filter(Boolean))].filter(dir => !onPath.has(dir));
  const preferred = missing.filter(dir => !system.has(dir));
  const systemMissing = missing.filter(dir => system.has(dir));
  const firstSystem = active.findIndex(dir => system.has(dir));
  const ordered = firstSystem === -1
    ? [...active, ...preferred]
    : [...active.slice(0, firstSystem), ...preferred, ...active.slice(firstSystem)];
  return [...ordered, ...systemMissing].filter(dir => exists(dir));
}

/** The directories a background process should be able to find tools in. */
export function commonPathDirs(home = os.homedir()) {
  const common = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local/bin'),
    path.join(home, '.nvm/versions/node/v24.12.0/bin'),
    path.join(home, '.npm-global/bin'),
    path.join(home, 'bin'),
    ...SYSTEM_PATH_DIRS,
  ];
  const nvmVersionsDir = path.join(home, '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmVersionsDir)) {
    for (const version of fs.readdirSync(nvmVersionsDir)) {
      common.unshift(path.join(nvmVersionsDir, version, 'bin'));
    }
  }
  return common;
}

/** Expand process.env.PATH for LaunchAgents and other background processes. */
export function expandProcessPath(env = process.env) {
  try {
    const active = env.PATH ? env.PATH.split(path.delimiter) : [];
    env.PATH = orderExpandedPath(active, commonPathDirs()).join(path.delimiter);
  } catch {
    // Keep the PATH the process started with.
  }
  return env.PATH;
}
