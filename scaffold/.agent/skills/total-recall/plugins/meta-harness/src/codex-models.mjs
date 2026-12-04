/** The models the signed-in Codex account can run, as the installed Codex CLI last listed them. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_AGE_MS = 7 * 86400_000;
const codexHome = env => env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');

let installed;
/** The installed Codex CLI's version, read once per process; null when it does not answer. */
function installedCliVersion() {
  if (installed === undefined) {
    try { installed = execFileSync('codex', ['--version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).match(/\d+\.\d+\.\d+/)?.[0] ?? null; }
    catch { installed = null; }
  }
  return installed;
}

/**
 * Model ids, or null when there is no verdict. Every Codex client (desktop app, IDE, CLI) overwrites
 * this list with the models its own version can run, so only the CLI's own list counts.
 */
export function codexAccountInventory({ env = process.env, now = Date.now(), cliVersion = installedCliVersion } = {}) {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(codexHome(env), 'models_cache.json'), 'utf8'));
    const at = Date.parse(cache.fetched_at);
    if (!Number.isFinite(at) || at > now || now - at > MAX_AGE_MS) return null;
    if (!cache.client_version || cache.client_version !== cliVersion()) return null;
    const ids = (cache.models || []).map(model => model?.slug).filter(slug => typeof slug === 'string');
    return ids.length ? { ids, source: 'Codex account model list', fetchedAt: cache.fetched_at, clientVersion: cache.client_version,
      url: 'https://learn.chatgpt.com/docs/app-server#list-models-modellist' } : null;
  } catch { return null; }
}

export function codexAccountModels(options) {
  return codexAccountInventory(options)?.ids ?? null;
}

/** The model Codex runs when a request names none. Profiles and other tables are not read. */
export function codexDefaultModel({ env = process.env } = {}) {
  try {
    for (const line of fs.readFileSync(path.join(codexHome(env), 'config.toml'), 'utf8').split('\n')) {
      if (/^\s*\[/.test(line)) return null;
      const found = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
      if (found) return found[1];
    }
  } catch { /* no configuration */ }
  return null;
}

/** Why Codex cannot run this model, or null when it can or nothing is known. */
export function codexModelRefusal(model, options = {}) {
  const listed = codexAccountModels(options);
  const wanted = model ?? codexDefaultModel(options);
  if (!listed || !wanted || listed.includes(wanted)) return null;
  const version = (options.cliVersion || installedCliVersion)();
  return `Codex's ${model ? 'requested' : 'default'} model ${wanted} is not available to the signed-in account in Codex CLI ${version}. Available: ${listed.join(', ')}. A newer CLI may list more.`;
}
