/**
 * OpenWiki Configuration Management
 *
 * OpenWiki keeps no model, provider or credential: wiki jobs take their model
 * from the ai-models profile openwiki/wiki and run through Metaharness. This file
 * holds only the job timeout and the repositories never documented.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// timeout_ms is how long one wiki job may run. Metaharness accepts up to 90
// minutes for a local background job.
//
// exclude lists repository roots the refresh never touches: upstream clones,
// forks, backups and test probes. Registering a repository with Total Recall
// gives it a brain; it does not make its code something to document.
export const TIMEOUT_MIN_MS = 60000;
export const TIMEOUT_MAX_MS = 5400000;
export const DEFAULT_OPENWIKI_CONFIG = Object.freeze({
  timeout_ms: 1800000,
  exclude: Object.freeze([])
});

/** Absolute, de-duplicated, sorted repository roots. */
export function normalizeExclude(list) {
  if (!Array.isArray(list)) return [];
  const roots = list
    .filter((entry) => typeof entry === 'string' && entry.trim() && path.isAbsolute(entry.trim()))
    .map((entry) => path.resolve(entry.trim()));
  return [...new Set(roots)].sort();
}

export const ALLOWED_CONFIG_KEYS = Object.freeze(['timeout_ms']);

const validTimeout = (value) => Number.isInteger(value) && value >= TIMEOUT_MIN_MS && value <= TIMEOUT_MAX_MS;

/** Resolve the active configuration file path. */
export function resolveConfigPath(options = {}) {
  if (options.configPath) return options.configPath;
  if (process.env.OPENWIKI_CONFIG_PATH) return process.env.OPENWIKI_CONFIG_PATH;
  const home = options.home || os.homedir();
  return path.join(home, '.agent', 'skills', 'total-recall', 'config', 'openwiki.json');
}

/** Load current OpenWiki configuration merged with defaults. Keys this version no longer has are dropped. */
export function loadOpenWikiConfig(options = {}) {
  const filePath = resolveConfigPath(options);
  try {
    if (!fs.existsSync(filePath)) return { ...DEFAULT_OPENWIKI_CONFIG, exclude: [] };
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_OPENWIKI_CONFIG, exclude: [] };
    return {
      timeout_ms: validTimeout(parsed.timeout_ms) ? parsed.timeout_ms : DEFAULT_OPENWIKI_CONFIG.timeout_ms,
      exclude: normalizeExclude(parsed.exclude)
    };
  } catch {
    return { ...DEFAULT_OPENWIKI_CONFIG, exclude: [] };
  }
}

/** Save configuration atomically to disk. */
export function saveOpenWikiConfig(config, options = {}) {
  const filePath = resolveConfigPath(options);
  const timeout = Number(config.timeout_ms);
  const validated = {
    timeout_ms: Number.isInteger(timeout) ? Math.max(TIMEOUT_MIN_MS, Math.min(TIMEOUT_MAX_MS, timeout)) : DEFAULT_OPENWIKI_CONFIG.timeout_ms,
    exclude: normalizeExclude(config.exclude)
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return validated;
}

/** Update a single configuration key. */
export function setOpenWikiConfigValue(key, value, options = {}) {
  if (!ALLOWED_CONFIG_KEYS.includes(key)) {
    throw new Error(`Unknown configuration key: ${key}. Allowed: ${ALLOWED_CONFIG_KEYS.join(', ')}. The model is the ai-models profile openwiki/wiki.`);
  }
  const num = Number(value);
  if (!validTimeout(num)) throw new Error(`timeout_ms must be an integer from ${TIMEOUT_MIN_MS} to ${TIMEOUT_MAX_MS}`);
  return saveOpenWikiConfig({ ...loadOpenWikiConfig(options), timeout_ms: num }, options);
}

/** Reset to defaults. The exclude list is kept: a reset must not put clones and backups back into the refresh. */
export function resetOpenWikiConfig(options = {}) {
  const { exclude } = loadOpenWikiConfig(options);
  return saveOpenWikiConfig({ ...DEFAULT_OPENWIKI_CONFIG, exclude }, options);
}

/** Replace the list of repository roots the refresh never touches. */
export function setExcludedRoots(roots, options = {}) {
  const current = loadOpenWikiConfig(options);
  return saveOpenWikiConfig({ ...current, exclude: roots }, options);
}
