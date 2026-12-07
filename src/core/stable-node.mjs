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
