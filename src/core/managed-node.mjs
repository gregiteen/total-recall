import fs from 'node:fs';
import path from 'node:path';

export const MANAGED_NODE_ENV = 'TR_MANAGED_NODE_BIN';

export function isVersionedCellarNode(value) {
  return typeof value === 'string' && path.isAbsolute(value) && value.split(path.sep).includes('Cellar');
}

function executableNode(value, access = fs.accessSync, stat = fs.statSync) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || isVersionedCellarNode(value)) return false;
  try {
    access(value, fs.constants.X_OK);
    return stat(value).isFile();
  } catch {
    return false;
  }
}

/** Resolve a stable node command without consulting ambient PATH for managed work. */
export function stableNodePath(env = process.env, { access = fs.accessSync, stat = fs.statSync } = {}) {
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, 'node');
    if (executableNode(candidate, access, stat)) return candidate;
  }
  throw new Error('No stable node executable on PATH. Add the node symlink directory to PATH.');
}

/**
 * Resolve the Node executable for a child process. Managed callers must carry an
 * explicit stable path. Only a terminal-attached invocation may consult PATH.
 */
export function resolveManagedNodePath({ env = process.env, argv0 = process.argv0, execPath = process.execPath,
  interactive = false, access = fs.accessSync, stat = fs.statSync } = {}) {
  const managed = env[MANAGED_NODE_ENV];
  if (managed !== undefined) {
    if (!executableNode(managed, access, stat)) {
      throw new Error(`${MANAGED_NODE_ENV} must name an absolute, executable Node path outside a versioned Homebrew Cellar.`);
    }
    return managed;
  }

  for (const candidate of [argv0, execPath]) {
    if (executableNode(candidate, access, stat)) return candidate;
  }
  if (interactive) return stableNodePath(env, { access, stat });
  throw new Error(`Managed Node launch path is unavailable. Set ${MANAGED_NODE_ENV} in the service definition.`);
}
