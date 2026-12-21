import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hasAuthSecret, readAuthSecret } from '../auth-client.mjs';
import { decisionEndpoint, DEFAULT_ENDPOINT, FALLBACK_ENDPOINT, DEFAULT_TIMEOUT_MS, DECISION_PROVIDERS, OPENAI_DECISIONS_ENDPOINT, AGY_DECISIONS_ENDPOINT } from './client.mjs';
import { DecisionFailure } from './failures.mjs';

const CREDENTIAL = 'DECISION_MODEL_API_KEY';
const OPENROUTER_CREDENTIAL = 'OPENROUTER_API_KEY';
const OPENAI_CREDENTIAL = 'OPENAI_API_KEY';
const DEFAULT_PROFILE = 'decision/default';

function defaultTargets() {
  const binary = process.env.TOTAL_RECALL_BIN || 'total-recall';
  const command = ['ai-models', 'profile', 'get', '--app', 'decision', '--use', 'default', '--json'];
  const script = binary.endsWith('.mjs');
  const result = spawnSync(script ? process.execPath : binary, script ? [binary, ...command] : command, {
    encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024,
  });
  let body;
  try { body = JSON.parse(result.stdout); } catch { /* Use a fixed diagnostic below. */ }
  if (!result.error && result.status === 0 && body?.ok === true) {
    const { primary, fallbacks } = body.profile || {};
    const targets = [primary, ...(Array.isArray(fallbacks) ? fallbacks : [])].filter(target =>
      typeof target?.model === 'string' && target.model.trim() && DECISION_PROVIDERS.includes(target.provider));
    if (targets.length) return targets;
  }
  if (!result.error && body?.ok === false && body.error?.code === 'not_found') throw new DecisionFailure('profile_missing');
  if (body?.ok === true) throw new DecisionFailure('profile_invalid');
  throw new DecisionFailure('profile_unavailable');
}

function savedConfig() {
  // A plugin client can run inside another owner's CLI process.
  if (process.env.TR_PLUGIN_ID && process.env.TR_PLUGIN_ID !== 'decision') return {};
  let saved;
  try { saved = JSON.parse(process.env.TR_PLUGIN_CONFIG || '{}'); }
  catch { throw new DecisionFailure('config_invalid'); }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || ['model', 'provider', 'credential', 'credentialSource'].some(key => saved[key] != null && typeof saved[key] !== 'string')) {
    throw new DecisionFailure('config_invalid');
  }
  return saved;
}

function credentialName(name) {
  const credential = typeof name === 'string' ? name.trim() : '';
  if (!/^[A-Z][A-Z0-9_]*$/.test(credential)) throw new DecisionFailure('credential_invalid');
  return credential;
}

function configuredEndpoint(value) {
  try { return decisionEndpoint(value).href; }
  catch { throw new DecisionFailure('endpoint_invalid'); }
}

export function* resolveConfigs(options) {
  const saved = savedConfig();
  const explicitModel = (options.model || saved.model || process.env.DECISION_MODEL || '').trim();
  const targets = explicitModel ? [null] : defaultTargets();
  const explicitTarget = options.provider || options.credential || options.endpoint;
  for (const [index, target] of (explicitTarget ? targets.slice(0, 1) : targets).entries()) {
    const provider = target?.provider || (options.provider || saved.provider || process.env.DECISION_PROVIDER || 'openrouter').trim();
    const model = explicitModel || target.model;
    const identity = { provider, model, profile: target ? DEFAULT_PROFILE : null };
    const primary = index === 0;
    try {
      yield { ...identity, config: targetConfig(identity, options, {
        credential: (primary && (options.credential || saved.credential)) || target?.credential,
        credentialSource: saved.credentialSource,
      }) };
    } catch (error) {
      if (!(error instanceof DecisionFailure)) throw error;
      yield { ...identity, error };
    }
  }
}

function targetConfig(config, options, { credential, credentialSource }) {
  const { provider } = config;
  if (!DECISION_PROVIDERS.includes(provider)) throw new DecisionFailure('provider_invalid');
  const timeoutMs = Number(options.timeout ?? (process.env.DECISION_TIMEOUT || DEFAULT_TIMEOUT_MS));
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) throw new DecisionFailure('timeout_invalid');
  if (provider === 'agy') {
    if (options.endpoint) throw new DecisionFailure('endpoint_override');
    return { ...config, timeoutMs, endpoint: AGY_DECISIONS_ENDPOINT, credentials: [] };
  }
  if (provider === 'openai') {
    if (options.endpoint) throw new DecisionFailure('openai_endpoint_override');
    return { ...config, timeoutMs, endpoint: OPENAI_DECISIONS_ENDPOINT, credentials: [credentialName(credential || OPENAI_CREDENTIAL)] };
  }
  const approved = configuredEndpoint(process.env.DECISION_ENDPOINT || DEFAULT_ENDPOINT);
  const endpoint = configuredEndpoint(options.endpoint || approved);
  if (endpoint !== approved && !(approved === DEFAULT_ENDPOINT && endpoint === FALLBACK_ENDPOINT)) {
    throw new DecisionFailure('endpoint_override');
  }
  const official = endpoint === DEFAULT_ENDPOINT || endpoint === FALLBACK_ENDPOINT;
  const credentials = credential ? [credentialName(credential)]
    : credentialSource === 'openrouter' ? [OPENROUTER_CREDENTIAL]
      : credentialSource === 'dedicated' || !official ? [CREDENTIAL] : [CREDENTIAL, OPENROUTER_CREDENTIAL];
  if (!official && credentials.includes(OPENROUTER_CREDENTIAL)) throw new DecisionFailure('credential_endpoint');
  return { ...config, timeoutMs, endpoint, credentials };
}

async function authCredential(key, presenceOnly) {
  let stage = 'auth_runtime';
  try {
    if (!process.env.TR_PACKAGE_ROOT) {
      stage = 'credential_lookup';
      return presenceOnly ? hasAuthSecret(key) : readAuthSecret(key);
    }
    const { loadPluginModule } = await import(pathToFileURL(path.join(process.env.TR_PACKAGE_ROOT, 'src/core/plugin-runtime.mjs')).href);
    const { hostSecretsBrainDir } = await loadPluginModule('auth', 'host-secrets-store', { activeRequired: true });
    const { listSecretsMeta, getSecret } = await loadPluginModule('auth', 'secrets-store', { activeRequired: true });
    const brain = hostSecretsBrainDir();
    stage = 'credential_lookup';
    if (presenceOnly) return (await listSecretsMeta(brain, { requireReady: true })).some(row => row.key === key && row.set === true);
    const result = await getSecret(brain, key, { actor: 'decision', action: 'use', requireReady: true });
    return result.found ? result.value : '';
  } catch (error) {
    const code = error?.name === 'AuthStoreError' && Object.hasOwn(authStages, error.code) ? error.code : 'auth_unavailable';
    throw new DecisionFailure(code, undefined, { stage: authStages[code] || stage, providerAttempted: false });
  }
}

const authStages = {
  auth_store_uninitialized: 'store_read',
  auth_store_unreadable: 'store_read',
  auth_store_locked: 'store_unlock',
  auth_carrier_unavailable: 'store_unlock',
  auth_store_format_refused: 'store_read',
  auth_store_decrypt_failed: 'store_decrypt',
  auth_audit_busy: 'credential_audit',
  auth_audit_unavailable: 'credential_audit',
};

async function findCredential(config, presenceOnly) {
  for (const name of config.credentials) {
    const value = await authCredential(name, presenceOnly);
    if (value) return { credential: name, apiKey: value };
  }
  return null;
}

export async function configuredCredential(config, presenceOnly = false) {
  if (config?.provider === 'agy') return presenceOnly ? true : 'agy-signed-in';
  return (await findCredential(config, presenceOnly))?.apiKey ?? (presenceOnly ? false : '');
}

export async function requireCredentialBinding(config) {
  if (config?.provider === 'agy') return { credential: null, apiKey: 'agy-signed-in' };
  const resolved = await findCredential(config, false);
  if (!resolved) throw new DecisionFailure('credential_missing', undefined, { stage: 'credential_lookup', providerAttempted: false });
  return resolved;
}

export async function requireCredential(config) {
  return (await requireCredentialBinding(config)).apiKey;
}
