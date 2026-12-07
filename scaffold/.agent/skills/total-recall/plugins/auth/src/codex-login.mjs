/**
 * The Codex ChatGPT login (`CODEX_HOME/auth.json`) as a mesh credential.
 *
 * The leader's store holds one copy, `codex_auth_json`. Each node writes it into the Codex homes it
 * manages when the store's copy is newer for the same account, and sends a home's copy back when
 * Codex refreshed there. Codex's refresh tokens are single-use: a node that refreshes from a stale
 * copy is signed out ("refresh token was already used"), so the leader refreshes the stored copy
 * days before any node would (Codex refreshes 5 minutes before the access token expires, see
 * openai/codex codex-rs/login/src/auth/manager.rs `proactive_refresh_reason`).
 *
 * Every function here is free of the store and the mesh so it can be tested on its own. Nothing
 * here returns, prints or logs a token; results carry SHA-256 fingerprints only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const CODEX_AUTH_KEY = 'codex_auth_json';
/** Codex's own fallbacks (manager.rs 254, 1910). The file's `oauth_provenance` wins when present. */
export const CODEX_REFRESH_URL = 'https://auth.openai.com/oauth/token';
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
/** The leader refreshes when the access token has less than this left (tokens live 10 days). */
export const LEADER_REFRESH_BEFORE_EXPIRY_MS = 3 * 24 * 60 * 60 * 1000;
/** Without a readable `exp`, refresh well inside Codex's 8-day `last_refresh` rule. */
export const LEADER_REFRESH_AFTER_MS = 5 * 24 * 60 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 45_000;

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const short = (value) => (value ? sha256(value).slice(0, 12) : null);

export function codexHome(env = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function jwtExpiry(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
  } catch { return null; }
}

/**
 * What a login holds, without its secrets.
 * @returns {{ ok: true, mode: 'chatgpt'|'api-key'|'other', account: string|null, last_refresh: number|null,
 *   expires_at: number|null, fingerprint: string, account_fingerprint: string|null, data: object }
 *   | { ok: false, error: string }}
 */
export function parseCodexAuth(text) {
  let data;
  try { data = JSON.parse(String(text)); } catch { return { ok: false, error: 'not JSON' }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'not a JSON object' };
  const tokens = data.tokens && typeof data.tokens === 'object' ? data.tokens : null;
  const chatgpt = Boolean(tokens?.refresh_token && tokens?.access_token) && (!data.auth_mode || String(data.auth_mode).toLowerCase() === 'chatgpt');
  const mode = chatgpt ? 'chatgpt' : data.OPENAI_API_KEY ? 'api-key' : 'other';
  const lastRefresh = Date.parse(data.last_refresh);
  return {
    ok: true,
    mode,
    account: tokens?.account_id || null,
    last_refresh: Number.isFinite(lastRefresh) ? lastRefresh : null,
    expires_at: chatgpt ? jwtExpiry(tokens.access_token) : null,
    // The refresh token is the login's generation: it changes on every refresh and is single-use.
    fingerprint: sha256(chatgpt ? tokens.refresh_token : text).slice(0, 12),
    account_fingerprint: short(tokens?.account_id),
    data,
  };
}

/** Safe facts about a parsed login, for status output and audit records. */
export function describeCodexAuth(parsed) {
  if (!parsed) return null;
  if (!parsed.ok) return { state: 'unreadable', error: parsed.error };
  return {
    state: parsed.mode,
    fingerprint: parsed.fingerprint,
    account: parsed.account_fingerprint,
    last_refresh: parsed.last_refresh ? new Date(parsed.last_refresh).toISOString() : null,
    expires_at: parsed.expires_at ? new Date(parsed.expires_at).toISOString() : null,
  };
}

/**
 * Which copy is newer. Only two ChatGPT logins for the same account compare; `last_refresh` decides,
 * and equal times with different refresh tokens are a divergence nobody can resolve safely.
 * @returns {'same'|'a-newer'|'b-newer'|'different-account'|'not-chatgpt'|'unordered'}
 */
export function compareCodexLogins(a, b) {
  if (!a?.ok || !b?.ok || a.mode !== 'chatgpt' || b.mode !== 'chatgpt') return 'not-chatgpt';
  if (!a.account || a.account !== b.account) return 'different-account';
  if (a.fingerprint === b.fingerprint && a.last_refresh === b.last_refresh) return 'same';
  if (a.last_refresh && b.last_refresh && a.last_refresh !== b.last_refresh) return a.last_refresh > b.last_refresh ? 'a-newer' : 'b-newer';
  return 'unordered';
}

/** `cli_auth_credentials_store` from `<home>/config.toml`; Codex's default is `file`. */
export function codexStorageMode(home, { fsImpl = fs } = {}) {
  let text = '';
  try { text = fsImpl.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch { return 'file'; }
  // Top-level keys only: a table header ends them.
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) break;
    const match = trimmed.match(/^cli_auth_credentials_store\s*=\s*["']?([A-Za-z]+)["']?/);
    if (match) return match[1].toLowerCase();
  }
  return 'file';
}

/** The text of `<home>/auth.json`, or null when there is none. Other read errors propagate. */
export function readCodexAuthFile(home, { fsImpl = fs } = {}) {
  try { return fsImpl.readFileSync(path.join(home, 'auth.json'), 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

/**
 * Replace `<home>/auth.json` the way Codex writes it: a 0600 temp file in the same directory,
 * flushed, then renamed. When Auth runs as root for another account's home, the file and a new
 * home directory take the owner of the directory above them.
 */
export function writeCodexAuthFile(home, text, { fsImpl = fs } = {}) {
  const parent = path.dirname(home);
  const owner = fsImpl.statSync(parent);
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (!fsImpl.existsSync(home)) {
    fsImpl.mkdirSync(home, { mode: 0o700 });
    if (asRoot) fsImpl.chownSync(home, owner.uid, owner.gid);
  }
  const target = path.join(home, 'auth.json');
  const temp = path.join(home, `.auth-tr-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const fd = fsImpl.openSync(temp, 'wx', 0o600);
  try {
    fsImpl.writeFileSync(fd, text);
    fsImpl.fsyncSync(fd);
  } finally { fsImpl.closeSync(fd); }
  try {
    fsImpl.chmodSync(temp, 0o600);
    if (asRoot) {
      const homeOwner = fsImpl.statSync(home);
      fsImpl.chownSync(temp, homeOwner.uid, homeOwner.gid);
    }
    fsImpl.renameSync(temp, target);
  } catch (err) {
    try { fsImpl.unlinkSync(temp); } catch { /* already gone */ }
    throw err;
  }
}

/**
 * Bring one Codex home in step with the store's copy, unless that would lose a login.
 * @param {{ home: string, value?: string, fsImpl?: object }} options
 * @returns {{ status: 'no-login-stored'|'store-unusable'|'keyring'|'written'|'current'|'node-newer'|'diverged'|'failed',
 *   reason?: string, home: string, store?: object, local?: object, text?: string, error?: string }}
 *   `text` is set only for `node-newer`, for the caller to send to the leader; never print it.
 */
export function projectCodexHome({ home, value, fsImpl = fs } = {}) {
  if (!value) return { status: 'no-login-stored', home };
  const store = parseCodexAuth(value);
  if (!store.ok || store.mode !== 'chatgpt' || !store.account) return { status: 'store-unusable', home, store: describeCodexAuth(store) };
  const storage = codexStorageMode(home, { fsImpl });
  if (storage !== 'file') return { status: 'keyring', reason: storage, home, store: describeCodexAuth(store) };

  let text;
  try { text = readCodexAuthFile(home, { fsImpl }); }
  catch (err) { return { status: 'failed', home, error: `could not read auth.json: ${err.code || err.message}` }; }

  const write = (reason) => {
    try { writeCodexAuthFile(home, value, { fsImpl }); }
    catch (err) { return { status: 'failed', home, error: `could not write auth.json: ${err.code || err.message}` }; }
    return { status: 'written', reason, home, store: describeCodexAuth(store) };
  };
  if (text === null) return write('no-login');

  const local = parseCodexAuth(text);
  const facts = { home, store: describeCodexAuth(store), local: describeCodexAuth(local) };
  if (text === value) return { status: 'current', ...facts };
  const order = compareCodexLogins(store, local);
  if (order === 'same') return { status: 'current', ...facts };
  if (order === 'a-newer') return { ...write('store-newer'), local: facts.local };
  if (order === 'b-newer') return { status: 'node-newer', ...facts, text };
  if (order === 'different-account') return { status: 'diverged', reason: 'different-account', ...facts };
  if (order === 'not-chatgpt') return { status: 'diverged', reason: local.ok ? `local-${local.mode}` : 'local-unreadable', ...facts };
  return { status: 'diverged', reason: 'unordered', ...facts };
}

/** Whether the leader should refresh the stored login now. */
export function leaderRefreshDue(parsed, now = Date.now()) {
  if (!parsed?.ok || parsed.mode !== 'chatgpt') return false;
  if (parsed.expires_at) return parsed.expires_at - now <= LEADER_REFRESH_BEFORE_EXPIRY_MS;
  return !parsed.last_refresh || now - parsed.last_refresh >= LEADER_REFRESH_AFTER_MS;
}

/** Codex's endpoint choice (manager.rs `refresh_token_endpoint`). */
function refreshEndpoint(tokens, env) {
  if (env.CODEX_REFRESH_TOKEN_URL_OVERRIDE) return env.CODEX_REFRESH_TOKEN_URL_OVERRIDE;
  const issuer = tokens.oauth_provenance?.issuer;
  return issuer ? `${String(issuer).replace(/\/+$/, '')}/oauth/token` : CODEX_REFRESH_URL;
}

const PERMANENT_REFRESH_CODES = new Set(['refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated']);

/**
 * Run Codex's refresh grant for a stored login and return the new auth.json text, keeping every
 * field Codex keeps (manager.rs `persist_tokens`): a missing token keeps its old value, and
 * `last_refresh` becomes now.
 * @returns {Promise<{ ok: true, text: string, before: object, after: object } | { ok: false, permanent: boolean, status?: number, code?: string, error: string }>}
 */
export async function refreshCodexAuth(text, { fetchImpl = fetch, now = () => new Date(), env = process.env } = {}) {
  const parsed = parseCodexAuth(text);
  if (!parsed.ok || parsed.mode !== 'chatgpt') return { ok: false, permanent: true, error: 'the stored copy is not a ChatGPT login' };
  const { data } = parsed;
  const tokens = data.tokens;
  let response;
  try {
    response = await fetchImpl(refreshEndpoint(tokens, env), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: tokens.oauth_provenance?.client_id || CODEX_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_reason: 'scheduled',
        refresh_token: tokens.refresh_token,
      }),
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, permanent: false, error: 'no answer from the token endpoint' };
  }
  let body = null;
  try { body = await response.json(); } catch { /* reported below */ }
  if (!response.ok) {
    const providerCode = typeof body?.error === 'string' ? body.error : body?.error?.code;
    const knownPermanentCode = PERMANENT_REFRESH_CODES.has(providerCode);
    const code = knownPermanentCode || providerCode === 'invalid_grant' ? providerCode : null;
    // Codex treats these as permanent (manager.rs 1855–1862): retrying with this token cannot work.
    const permanent = response.status === 401 || knownPermanentCode || (response.status === 400 && code === 'invalid_grant');
    return { ok: false, permanent, status: response.status, code, error: `token endpoint returned ${response.status}${code ? ` (${code})` : ''}` };
  }
  if (!body || typeof body !== 'object' || (!body.access_token && !body.refresh_token && !body.id_token)) {
    return { ok: false, permanent: false, status: response.status, error: 'token endpoint returned no tokens' };
  }
  const next = {
    ...data,
    tokens: {
      ...tokens,
      ...(body.id_token ? { id_token: body.id_token } : {}),
      ...(body.access_token ? { access_token: body.access_token } : {}),
      ...(body.refresh_token ? { refresh_token: body.refresh_token } : {}),
    },
    last_refresh: now().toISOString(),
  };
  const nextText = JSON.stringify(next, null, 2);
  return { ok: true, text: nextText, before: describeCodexAuth(parsed), after: describeCodexAuth(parseCodexAuth(nextText)) };
}
