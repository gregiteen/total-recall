/**
 * Stable Node command selection for macOS managed launch jobs.
 *
 * A Homebrew Cellar path (`/opt/homebrew/Cellar/node/<version>/bin/node`) is removed by the next
 * upgrade, so a LaunchAgent that names it stops spawning. The stable command is the PATH entry
 * (for example `/opt/homebrew/bin/node`), which Homebrew relinks to the installed version.
 */
import fs from 'node:fs';
import path from 'node:path';

/** True when the path runs through a Homebrew Cellar version directory. */
export function isVersionedCellarPath(value) {
  return typeof value === 'string' && value.split(path.sep).includes('Cellar');
}

/**
 * The first executable `node` on PATH that is not under a Cellar version directory.
 * Throws when none exists; callers must not fall back to a removable path.
 */
export function stableNodePath(env = process.env) {
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    if (isVersionedCellarPath(candidate)) continue;
    try { fs.accessSync(candidate, fs.constants.X_OK); if (fs.statSync(candidate).isFile()) return candidate; } catch {}
  }
  throw new Error('No stable node executable on PATH. Add the node symlink directory to PATH.');
}

export const MANAGED_NODE_ENV = 'TR_MANAGED_NODE_BIN';

function executableNode(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || isVersionedCellarPath(value)) return false;
  try { fs.accessSync(value, fs.constants.X_OK); return fs.statSync(value).isFile(); }
  catch { return false; }
}

/** Managed children inherit a stable launcher, never a removed Cellar executable.
 * A legacy Homebrew service without the environment setting can recover from
 * its own installation prefix rather than trusting an unrelated ambient PATH.
 */
export function resolveManagedNodePath({ env = process.env, argv0 = process.argv0,
  execPath = process.execPath, interactive = false } = {}) {
  const managed = env[MANAGED_NODE_ENV];
  if (managed !== undefined) {
    if (!executableNode(managed)) throw new Error(MANAGED_NODE_ENV + ' must name an absolute executable outside the versioned Cellar.');
    return managed;
  }
  for (const candidate of [argv0, execPath]) if (executableNode(candidate)) return candidate;
  for (const candidate of [argv0, execPath]) {
    if (!isVersionedCellarPath(candidate) || !path.isAbsolute(candidate)) continue;
    const prefix = candidate.slice(0, candidate.indexOf(path.sep + 'Cellar' + path.sep));
    const stable = path.join(prefix, 'bin', 'node');
    if (executableNode(stable)) return stable;
  }
  if (interactive) return stableNodePath(env);
  throw new Error('Managed Node launch path is unavailable. Set ' + MANAGED_NODE_ENV + ' to the stable executable.');
}
