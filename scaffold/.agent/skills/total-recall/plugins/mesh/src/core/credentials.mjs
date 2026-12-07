import { importHostModule } from '../host-runtime.mjs';
const hostRuntime = await importHostModule('src/core/plugin-runtime.mjs');
import { assertSecureControlUrl, normalizeControlUrl, headscaleUrlFromEnv, findHeadscaleKeyMeta } from './headscale-client.mjs';

async function authModule(name) {
  return hostRuntime.loadPluginModule('auth', name);
}

async function setSecret(...args) {
  return (await authModule('secrets-store')).setSecret(...args);
}

async function hostSecretsBrainDir(...args) {
  return (await authModule('host-secrets-store')).hostSecretsBrainDir(...args);
}

export async function verifyCredential(value, url, fetchImpl = fetch) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('A credential is required');
  const parsed = assertSecureControlUrl(url);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Control URL must not contain credentials, query or fragment');
  const response = await fetchImpl(`${normalizeControlUrl(url)}/api/v1/user`, {
    headers: { Authorization: `Bearer ${value.trim()}`, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Credential verification failed (HTTP ${response.status})`);
  if (!(response.headers.get('content-type') || '').includes('json')) throw new Error('Control server returned a non-JSON response');
  const body = await response.json();
  if (!body || !Array.isArray(body.users)) throw new Error('Control server returned an unexpected user response');
  return { verified: true, url: normalizeControlUrl(url) };
}

export async function saveCredential({ key, value, configuration = {} }, dependencies = {}) {
  if (key !== 'HEADSCALE_API_KEY') throw new Error('Unsupported mesh credential');
  const brainDir = await hostSecretsBrainDir();
  const meta = await findHeadscaleKeyMeta(brainDir);
  const url = configuration.controlUrl || headscaleUrlFromEnv() || meta?.headscale_url;
  if (!url) throw new Error('Set the control server URL before saving the credential');
  await verifyCredential(value, url, dependencies.fetchImpl);
  await (dependencies.setSecret || setSecret)(brainDir, key, value.trim(), { provider: 'headscale', headscale_url: normalizeControlUrl(url), key_valid: true });
  return { saved: true, verified: true };
}
