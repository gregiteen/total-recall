import {readFileSync, mkdirSync, writeFileSync, renameSync} from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * Storage settings are operator configuration, never code literals:
 *   - volumeProtection: { '/Volumes/<name>': 'music-only' | 'backup-protected' | ... }
 *   - pressureTargetVolume: '/Volumes/<name>'  (external candidate volume for capacity placement)
 *
 * The settings file is machine-wide operator configuration. A plugin command run
 * by the Core runner inherits TR_PLUGIN_STATE_DIR pointing at the repository-local
 * plugin-state directory, which holds no operator settings; the shared global
 * brain (where the plugin is installed) holds them. Resolution order: explicit
 * TR_STORAGE_SETTINGS override, the home agent state file, the shared global
 * brain state file, then TR_PLUGIN_STATE_DIR.
 */
export function candidateSettingsPaths(env = process.env) {
  const home = env.HOME || os.homedir();
  const paths = [];
  if (env.TR_STORAGE_SETTINGS) paths.push(env.TR_STORAGE_SETTINGS);
  paths.push(path.join(home, '.agent', 'skills', 'total-recall', 'plugin-state', 'storage', 'settings.json'));
  paths.push(path.join(home, 'github', '.total-recall-global', 'skills', 'total-recall', 'plugin-state', 'storage', 'settings.json'));
  if (env.TR_PLUGIN_STATE_DIR) paths.push(path.join(env.TR_PLUGIN_STATE_DIR, 'settings.json'));
  return [...new Set(paths)];
}

export function settingsPath(env = process.env) {
  if (env.TR_STORAGE_SETTINGS) return env.TR_STORAGE_SETTINGS;
  for (const file of candidateSettingsPaths(env)) {
    try { if (readFileSync(file, 'utf8')) return file; } catch { /* keep looking */ }
  }
  return candidateSettingsPaths(env)[0];
}

export function readSettings(env = process.env) {
  try {
    const data = JSON.parse(readFileSync(settingsPath(env), 'utf8'));
    const volumeProtection = data && typeof data.volumeProtection === 'object' && !Array.isArray(data.volumeProtection) ? data.volumeProtection : {};
    const pressureTargetVolume = typeof data?.pressureTargetVolume === 'string' && data.pressureTargetVolume.trim() ? data.pressureTargetVolume.trim() : null;
    return {volumeProtection, pressureTargetVolume};
  } catch {
    return {volumeProtection: {}, pressureTargetVolume: null};
  }
}

export function writeSettings(patch = {}, env = process.env) {
  const file = settingsPath(env);
  const current = readSettings(env);
  const next = {...current, ...patch};
  if (patch.volumeProtection && typeof patch.volumeProtection === 'object') {
    next.volumeProtection = {...current.volumeProtection, ...patch.volumeProtection};
  }
  mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
  const tmp = `${file}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', {mode: 0o600});
  renameSync(tmp, file);
  return next;
}
