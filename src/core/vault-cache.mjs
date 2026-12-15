import fs from 'fs';
import path from 'path';
import { loadNodes } from './vault.mjs';
import { logger } from './logger.mjs';
import { brainDir } from './local-config.mjs';

/**
 * Per-directory vault cache with fs.watch auto-invalidation.
 * Supports multiple vault directories (global + project brains)
 * without cross-contamination.
 */
const cacheMap = new Map();   // vaultDir → { nodes, watcher, retryWatcherAt }
const WATCH_RETRY_MS = 30_000;

/**
 * Files the runtime regenerates itself (OKF bundle manifest and changelog, the
 * canvas, the event journal). They are not memory nodes, so a change to one
 * must never invalidate the node cache: doing so made every recompile trigger
 * a full reload, which rewrote the files again.
 */
const GENERATED_VAULT_FILES = new Set(['index.md', 'log.md']);

export function isGeneratedVaultPath(relPath) {
  const normalized = String(relPath).split(path.sep).join('/');
  if (GENERATED_VAULT_FILES.has(normalized)) return true;
  return normalized.split('/').some((part) => part.startsWith('.'));
}

/**
 * Retrieves memory nodes from the in-memory cache if fresh, otherwise loads them from disk.
 * Automatically wires a file watcher on first load to track external changes.
 * Supports multiple vault directories simultaneously (global + project).
 *
 * @param {string} [vaultDir] - Path to the memory vault directory
 * @returns {Array} List of memory node objects
 */
export function getNodes(vaultDir) {
  const resolvedDir = vaultDir || path.join(brainDir, 'memory-vault');
  if (!cacheMap.has(resolvedDir)) {
    cacheMap.set(resolvedDir, { nodes: null, watcher: null, retryWatcherAt: 0 });
  }
  if (process.env.TR_LONG_LIVED === '1') startWatcher(resolvedDir);
  const entry = cacheMap.get(resolvedDir);
  if (entry.nodes !== null) {
    logger.debug('Vault cache hit', { vaultDir: resolvedDir });
    return entry.nodes;
  }
  logger.debug('Vault cache miss, loading nodes from disk', { vaultDir: resolvedDir });
  const nodes = loadNodes(resolvedDir);
  if (entry.watcher || process.env.TR_LONG_LIVED !== '1') {
    entry.nodes = nodes;
  }
  return nodes;
}

/**
 * Invalidates the in-memory vault cache for a specific directory,
 * or all directories if none specified.
 * Forces the next read to reload from disk.
 *
 * @param {string} [vaultDir] - Optional specific vault dir to invalidate. If omitted, invalidates all.
 */
export function invalidate(vaultDir) {
  if (vaultDir) {
    const resolvedDir = vaultDir || path.join(brainDir, 'memory-vault');
    const entry = cacheMap.get(resolvedDir);
    if (entry) {
      logger.debug('Vault cache invalidated', { vaultDir: resolvedDir });
      entry.nodes = null;
    }
  } else {
    logger.debug('Vault cache invalidated (all)');
    for (const entry of cacheMap.values()) {
      entry.nodes = null;
    }
  }
}

/**
 * Watches a directory tree without keeping the process alive.
 *
 * macOS and Windows implement `fs.watch({ recursive: true })` natively as one
 * handle, so `unref()` works. On Linux, Node emulates it with one inotify
 * watcher per subdirectory and `unref()` on the returned object does not reach
 * them, so every CLI command that touched the vault cache hung after printing
 * its result. There, each directory gets its own non-recursive, unref'd
 * watcher instead; directories created later are picked up as they appear.
 *
 * @param {string} root - Directory to watch
 * @param {(eventType: string, filename: string) => void} onChange - Receives paths relative to root
 * @param {(error: Error) => void} onError - Stops the whole watch if coverage is lost
 * @returns {{ close: () => void }}
 */
function watchTree(root, onChange, onError) {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const watcher = fs.watch(root, { recursive: true }, onChange);
    watcher.on('error', onError);
    watcher.unref();
    return watcher;
  }

  const watchers = new Map();
  const close = () => {
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
  };
  const watchDir = (dir) => {
    if (watchers.has(dir)) return;
    const watcher = fs.watch(dir, (eventType, filename) => {
      if (!filename) return;
      const full = path.join(dir, String(filename));
      if (eventType === 'rename') {
        try {
          if (fs.lstatSync(full).isDirectory()) walk(full);
        } catch (error) {
          if (error.code !== 'ENOENT') {
            onError(error);
            return;
          }
        }
      }
      onChange(eventType, path.relative(root, full));
    });
    watcher.on('error', onError);
    watcher.unref();
    watchers.set(dir, watcher);
  };
  const walk = (dir) => {
    watchDir(dir);
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) walk(path.join(dir, item.name));
    }
  };
  try {
    walk(root);
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}

/**
 * Starts a filesystem watcher on the vault directory to automatically invalidate the cache
 * when external edits occur.
 *
 * @param {string} [vaultDir] - Path to the vault directory to watch
 */
function startWatcher(vaultDir) {
  const entry = cacheMap.get(vaultDir);
  if (entry.watcher || entry.retryWatcherAt > Date.now()) return;

  const onError = (error) => {
    const watcher = entry.watcher;
    entry.watcher = null;
    entry.nodes = null;
    entry.retryWatcherAt = Date.now() + WATCH_RETRY_MS;
    watcher?.close();
    logger.warn('Vault cache watcher unavailable. Reading from disk until the watcher recovers.', {
      vaultDir,
      code: error.code,
      error: error.message,
    });
  };
  try {
    if (!fs.existsSync(vaultDir)) fs.mkdirSync(vaultDir, { recursive: true });
    logger.info('Starting filesystem watcher for vault cache', { vaultDir });
    const watcher = watchTree(vaultDir, (eventType, filename) => {
      if (filename && filename.endsWith('.md') && !isGeneratedVaultPath(filename)) {
        logger.debug(`Vault filesystem change detected (${eventType}: ${filename}), invalidating cache`);
        invalidate(vaultDir);
      }
    }, (error) => {
      if (entry.watcher === watcher) onError(error);
    });
    entry.watcher = watcher;
    entry.retryWatcherAt = 0;
  } catch (error) {
    onError(error);
  }
}

/**
 * Explicitly boots the filesystem watcher for the vault directory.
 *
 * @param {string} [vaultDir] - Path to the vault directory to watch
 */
export function start(vaultDir) {
  const resolvedDir = vaultDir || path.join(brainDir, 'memory-vault');
  if (!cacheMap.has(resolvedDir)) {
    cacheMap.set(resolvedDir, { nodes: null, watcher: null, retryWatcherAt: 0 });
  }
  startWatcher(resolvedDir);
}
