import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { getLeaderInfo, isLeader } from './leader-election.mjs';
import { logger } from './logger.mjs';
import { brainDir } from './config.mjs';
import { resolveSecretsPath, loadSecrets, saveSecrets, ensureMeta, appendAuditAsync, rotateSecret, setSecret, META_KEY } from './secrets-store.mjs';
import {
  CODEX_AUTH_KEY,
  codexHome,
  compareCodexLogins,
  describeCodexAuth,
  leaderRefreshDue,
  parseCodexAuth,
  projectCodexHome,
  readCodexAuthFile,
  refreshCodexAuth,
} from './codex-login.mjs';
import {
  compareScopes,
  defaultRun,
  inspectGithubLogin,
  probeGithubToken,
  projectGithubLogin,
  readGhToken,
  revokeGithubToken,
  signInGh,
  tokenFingerprint,
} from './login-projections.mjs';

const REQUEST_TIMEOUT_MS = 10_000;
const FETCH_CONCURRENCY = 8;

function serverPort() {
  const value = Number(process.env.TR_SERVER_PORT || process.env.PORT || 3000);
  return Number.isInteger(value) && value > 0 && value <= 65535 ? value : 3000;
}

function meshUrl(ip, route, port = serverPort()) {
  const octets = String(ip || '').split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255) || octets[0] !== 100 || octets[1] < 64 || octets[1] > 127) {
    throw new Error('Leader IP is outside the Tailscale CGNAT range');
  }
  return `http://${ip}:${port}${route}`;
}

export function getSecretsChecksum() {
  const filePath = resolveSecretsPath(brainDir);
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function secretsSyncMode(env = process.env) {
  if (env.TR_SECRETS_SYNC_MODE && env.TR_SECRETS_SYNC_MODE !== 'mesh-identity') throw new Error('Only explicit mesh identity grants are supported');
  return 'mesh-identity';
}

/** The keys the leader says this machine may read. */
async function listGrantedKeys(base, fetchImpl) {
  let listResponse;
  try {
    listResponse = await fetchImpl(base, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    // "fetch failed" alone named neither the address nor the reason.
    throw new Error(`No Total Recall server answered at ${base}: ${err.cause?.code || err.message}`);
  }
  if (!listResponse.ok) throw new Error(`Leader returned ${listResponse.status}`);
  const { keys } = await listResponse.json();
  if (!Array.isArray(keys)) throw new Error('Invalid grant list');
  return keys;
}

/**
 * Grant-based sync: ask the leader which keys this machine may read, fetch
 * only those, and merge them into this node's own encrypted store. Keys that
 * were granted before and are no longer listed are removed (revocation); that
 * only happens after a successful list, so an unreachable leader never wipes
 * anything. The node's store is never replaced wholesale and the node keeps
 * its own master password.
 */
export async function syncGrantedSecrets(leaderIp, { dir = brainDir, fetchImpl = fetch, port } = {}) {
  // The leader's port, never this node's: the droplet serves on 3900 while devices
  // default to 3000, and assuming our own port made every sync fail.
  const base = meshUrl(leaderIp, '/api/secrets/mesh', port || serverPort());
  const keys = await listGrantedKeys(base, fetchImpl);

  // Each key costs the leader a store decryption plus a mesh round trip (2-3 s from a laptop),
  // so a few at a time keeps a full sync under a minute instead of several.
  const fetched = {};
  let next = 0;
  const worker = async () => {
    while (next < keys.length) {
      const key = keys[next++];
      const response = await fetchImpl(`${base}/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`Leader returned ${response.status} for ${key}`);
      fetched[key] = (await response.json()).value;
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, keys.length) }, worker));

  const secrets = ensureMeta(await loadSecrets(dir));
  // Only keys this sync created may be removed when their grant is revoked. A key the node
  // already held before it was ever granted is the node's own: revoking the grant must not
  // delete it (on the node that owns the full store, that would wipe its secrets).
  const previouslySynced = Array.isArray(secrets[META_KEY].mesh_synced) ? secrets[META_KEY].mesh_synced : [];
  const created = Object.keys(fetched).filter((key) => !(key in secrets));
  const removed = previouslySynced.filter((key) => !(key in fetched) && key in secrets);
  for (const key of removed) {
    delete secrets[key];
    delete secrets[META_KEY].keys?.[key];
  }
  let updated = 0;
  for (const [key, value] of Object.entries(fetched)) {
    if (secrets[key] !== value) updated += 1;
    secrets[key] = value;
  }
  secrets[META_KEY].mesh_granted = Object.keys(fetched);
  secrets[META_KEY].mesh_synced = [...new Set([...previouslySynced.filter((key) => key in fetched), ...created])];
  await saveSecrets(dir, secrets);
  await appendAuditAsync(dir, { action: 'mesh_grant_sync', key: `(${keys.length} granted, ${removed.length} revoked)`, actor: 'mesh-sync' });
  return { granted: keys.length, updated, removed: removed.length };
}

/** Explicit one-shot follower sync; does not start a daemon or project logins. */
export async function syncFromLeader({ dir = brainDir, leaderCheck = isLeader, resolveLeader = getLeaderInfo, sync = syncGrantedSecrets } = {}) {
  secretsSyncMode();
  if (await leaderCheck()) return { ok: true, skipped: 'leader' };
  const leader = await resolveLeader();
  if (!leader?.ip || !Number.isInteger(leader.port) || leader.port < 1 || leader.port > 65535) {
    return { ok: false, error: 'Pinned Mesh leader address or port unavailable' };
  }
  const result = await sync(leader.ip, { dir, port: leader.port });
  return { ok: true, ...result };
}

const githubKeyName = (secrets) => (secrets.GITHUB_TOKEN && !secrets.github_token ? 'GITHUB_TOKEN' : 'github_token');

/** Reloads first: the checks take seconds, and a key saved meanwhile must survive. */
async function saveGithubRecord(dir, record) {
  const secrets = ensureMeta(await loadSecrets(dir));
  secrets[META_KEY].login_projections = { ...secrets[META_KEY].login_projections, gh: { ...record, at: new Date().toISOString() } };
  await saveSecrets(dir, secrets);
}

/** One line on what a kept `gh` login holds that the store does not. */
function describeDifference({ reason, login, store_login: storeLogin, added = [], removed = [] }) {
  if (reason === 'store-token-rejected') return 'GitHub rejects the stored token';
  if (reason === 'different-account') return `gh is signed in as ${login}, the stored token belongs to ${storeLogin}`;
  if (reason === 'new-token') return 'a new token with the same scopes';
  return [added.length ? `adds ${added.join(', ')}` : '', removed.length ? `drops ${removed.join(', ')}` : ''].filter(Boolean).join('; ');
}

/** A desktop notice, once per token. Best effort: the audit log is the record. */
async function alertOperator(run, eventId, title, message) {
  await run('total-recall', ['alerts', 'send', '--title', title, '--message', message, '--channels', 'os', '--severity', 'info', '--source', 'auth', '--event-id', eventId]);
}

async function reportGithubLogin(dir, github, run) {
  if (github.status === 'failed') logger.error('secrets-sync', 'gh login from github_token failed', { error: github.error });
  if (github.status === 'logged-in') {
    await appendAuditAsync(dir, { action: 'login_projection', key: `github_token -> gh (${github.reason})`, actor: 'mesh-sync' });
    if (github.replaced) {
      const message = `A rotated github_token replaced this machine's own gh login (${describeDifference(github.replaced)}).`;
      logger.warn('secrets-sync', message);
      await alertOperator(run, `gh-login-replaced-${github.record.store.slice(0, 12)}`, 'gh login replaced by rotation', message);
    }
  }
  if (github.status === 'diverged' && github.first) {
    const difference = describeDifference(github);
    await appendAuditAsync(dir, { action: 'login_projection_kept', key: `gh differs from github_token (${difference})`, actor: 'mesh-sync' });
    const message = `gh on this machine differs from github_token (${difference}), so the sync left it alone. See: total-recall auth secret gh-login status`;
    logger.warn('secrets-sync', message);
    await alertOperator(run, `gh-login-kept-${github.record.gh.slice(0, 12)}`, 'gh login kept', message);
  }
}

/** Sign in the tools that use synced secrets: gh from github_token, Codex from codex_auth_json. */
export async function projectLogins({ dir = brainDir, run = defaultRun, exec, env = process.env } = {}) {
  const secrets = ensureMeta(await loadSecrets(dir));
  const record = secrets[META_KEY].login_projections?.gh;
  const github = await projectGithubLogin({ token: secrets.github_token || secrets.GITHUB_TOKEN, record, run });
  if (github.record && (github.record.store !== record?.store || github.record.gh !== record?.gh)) await saveGithubRecord(dir, github.record);
  await reportGithubLogin(dir, github, run);
  let codex;
  try { codex = await projectCodexLogins({ dir, run, exec, env }); }
  catch (err) {
    logger.error('secrets-sync', 'Codex login projection failed', { error: err.message });
    codex = { error: err.message };
  }
  return { github, codex };
}

/* ---------- Codex ChatGPT login (codex_auth_json) ---------- */

// The pinned SSSS file adapters share this implementation without a package export.
const ssssRoot = path.dirname(createRequire(import.meta.url).resolve('@gregiteen/ssss-cli/package.json'));
const { withFileLock } = await import(pathToFileURL(path.join(ssssRoot, 'src/file-lock.mjs')).href);

function withCodexStoreLock(dir, callback) {
  return withFileLock(`${resolveSecretsPath(dir)}.codex.lock`, callback, { createDir: true, timeoutMs: 55_000 });
}

/** Every Codex home this node keeps signed in: CODEX_HOME, then the registered extra homes. */
export function codexHomes(secrets, env = process.env) {
  const extra = Array.isArray(secrets?.[META_KEY]?.codex_homes) ? secrets[META_KEY].codex_homes : [];
  return [...new Set([codexHome(env), ...extra])];
}

/** Register or forget an extra Codex home (for example another account's on this machine). */
export async function setCodexHome({ dir = brainDir, home, remove = false } = {}) {
  const raw = String(home || '').trim();
  if (!raw || !path.isAbsolute(raw)) throw new Error('Give the Codex home as an absolute path, for example /home/cloudroom-agent/.codex');
  const resolved = path.resolve(raw);
  if (!remove && !fs.existsSync(path.dirname(resolved))) throw new Error(`The directory above ${resolved} does not exist; nothing changed.`);
  return withCodexStoreLock(dir, async () => {
    const secrets = ensureMeta(await loadSecrets(dir));
    const current = Array.isArray(secrets[META_KEY].codex_homes) ? secrets[META_KEY].codex_homes : [];
    const next = remove ? current.filter((h) => h !== resolved) : [...new Set([...current, resolved])];
    secrets[META_KEY].codex_homes = next;
    await saveSecrets(dir, secrets);
    await appendAuditAsync(dir, { action: remove ? 'codex_home_removed' : 'codex_home_added', key: resolved, actor: 'cli' });
    return { ok: true, homes: codexHomes(secrets) };
  });
}

/**
 * Leader side: take a Codex login into the store only when it is strictly newer for the same
 * account (or the store holds none, or `force`). Compare and update under the same lock as refresh.
 */
export async function acceptCodexLogin({ dir = brainDir, text, force = false, actor = 'codex-login-accept' } = {}) {
  return withCodexStoreLock(dir, () => acceptCodexLoginLocked({ dir, text, force, actor }));
}

async function acceptCodexLoginLocked({ dir, text, force = false, actor }) {
  const incoming = parseCodexAuth(text);
  if (!incoming.ok || incoming.mode !== 'chatgpt' || !incoming.account) {
    return { ok: false, accepted: false, state: 'not-chatgpt', error: 'This is not a ChatGPT Codex login; nothing changed.' };
  }
  const secrets = await loadSecrets(dir);
  const current = secrets[CODEX_AUTH_KEY];
  const stored = current ? parseCodexAuth(current) : null;
  const facts = { key: CODEX_AUTH_KEY, incoming: describeCodexAuth(incoming), store: describeCodexAuth(stored) };
  if (current) {
    const order = compareCodexLogins(incoming, stored);
    if (order === 'same') return { ok: true, accepted: false, state: 'same', ...facts };
    if (order !== 'a-newer' && !force) {
      const state = order === 'b-newer' ? 'store-newer' : order;
      return { ok: false, accepted: false, state, ...facts, error: state === 'store-newer' ? 'The store already holds a newer refresh of this login; nothing changed.' : `The store holds a login this one cannot replace (${state}); nothing changed.` };
    }
    await rotateSecret(dir, CODEX_AUTH_KEY, text, { actor, provider: 'openai' });
  } else {
    await setSecret(dir, CODEX_AUTH_KEY, text, { actor, provider: 'openai' });
  }
  await appendAuditAsync(dir, { action: 'login_accepted', key: `codex -> ${CODEX_AUTH_KEY} (${incoming.fingerprint}, last_refresh ${facts.incoming.last_refresh})`, actor });
  return { ok: true, accepted: true, state: current ? 'newer' : 'first', ...facts };
}

/** First JSON object in a command's output (the leader prints one with --json). */
function parseJsonOutput(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(text.slice(start)); } catch { return null; }
}

/**
 * Send a Codex login to the leader's store. A follower cannot keep its own copy (the next grant
 * sync would overwrite it), so it writes on the leader over the mesh, then syncs it back.
 */
export async function sendCodexLoginToLeader({ dir = brainDir, text, force = false, exec, leader } = {}) {
  const amLeader = leader ?? (await isLeader());
  if (amLeader) return { target: 'this machine', ...(await acceptCodexLogin({ dir, text, force })) };
  const leaderInfo = await getLeaderInfo();
  if (!leaderInfo?.ip) return { ok: false, accepted: false, state: 'no-leader', error: 'No leader found to write to; nothing changed.' };
  const runOnLeader = exec || (await import('./mesh.mjs')).execMeshCommand;
  const command = `total-recall auth secret codex-login accept --json${force ? ' --force' : ''}`;
  const sent = await runOnLeader(leaderInfo.ip, command, { input: text, timeoutMs: 60_000 });
  const answer = parseJsonOutput(sent.stdout);
  if (!answer) return { ok: false, accepted: false, target: leaderInfo.ip, state: 'leader-failed', error: 'The leader did not return a Codex login result.' };
  if (answer.accepted) {
    try { await syncGrantedSecrets(leaderInfo.ip, { dir, port: leaderInfo.port }); }
    catch (err) { return { ...answer, ok: false, target: leaderInfo.ip, synced: false, error: `The leader took the login, but this machine did not sync it back: ${err.message}` }; }
    const back = (await loadSecrets(dir))[CODEX_AUTH_KEY];
    // The transport may add or drop a trailing newline, so compare the login, not the bytes.
    if (!back || compareCodexLogins(parseCodexAuth(back), parseCodexAuth(text)) !== 'same') return { ...answer, ok: false, target: leaderInfo.ip, synced: false, error: `The leader took the login, but this machine did not get it back. Check that its grant includes ${CODEX_AUTH_KEY}.` };
    return { ...answer, target: leaderInfo.ip, synced: true };
  }
  return { ...answer, target: leaderInfo.ip };
}

async function saveCodexRecords(dir, records) {
  return withCodexStoreLock(dir, async () => {
    const secrets = ensureMeta(await loadSecrets(dir));
    secrets[META_KEY].login_projections = { ...secrets[META_KEY].login_projections, codex: records };
    await saveSecrets(dir, secrets);
  });
}

/**
 * Keep every Codex home on this node in step with codex_auth_json. A home Codex refreshed itself
 * goes back to the leader first, then every home takes the store's copy.
 */
export async function projectCodexLogins({ dir = brainDir, run = defaultRun, exec, env = process.env, leader } = {}) {
  let secrets = ensureMeta(await loadSecrets(dir));
  const homes = codexHomes(secrets, env);
  const previous = secrets[META_KEY].login_projections?.codex || {};
  const results = homes.map((home) => projectCodexHome({ home, value: secrets[CODEX_AUTH_KEY] }));

  const newer = results.filter((r) => r.status === 'node-newer').sort((a, b) => Date.parse(b.local.last_refresh) - Date.parse(a.local.last_refresh))[0];
  let sent = null;
  if (newer) {
    sent = await sendCodexLoginToLeader({ dir, text: newer.text, exec, leader });
    await appendAuditAsync(dir, { action: sent.accepted ? 'login_written_back' : 'login_write_back_refused', key: `${newer.home}/auth.json -> ${CODEX_AUTH_KEY} (${newer.local.fingerprint}: ${sent.state})`, actor: 'mesh-sync' });
    if (sent.accepted) {
      secrets = ensureMeta(await loadSecrets(dir));
      results.splice(0, results.length, ...homes.map((home) => projectCodexHome({ home, value: secrets[CODEX_AUTH_KEY] })));
    } else {
      logger.warn('secrets-sync', `A newer Codex login in ${newer.home} did not reach the leader: ${sent.error || sent.state}`);
    }
  }

  const records = {};
  for (const result of results) {
    delete result.text;
    const local = result.status === 'written' ? result.store : result.local;
    records[result.home] = { status: result.status, reason: result.reason || null, fingerprint: local?.fingerprint || null, at: previous[result.home]?.status === result.status && previous[result.home]?.fingerprint === (local?.fingerprint || null) ? previous[result.home].at : new Date().toISOString() };
    const changed = previous[result.home]?.status !== result.status || previous[result.home]?.fingerprint !== records[result.home].fingerprint;
    if (result.status === 'written') await appendAuditAsync(dir, { action: 'login_projection', key: `${CODEX_AUTH_KEY} -> ${result.home}/auth.json (${result.reason}, ${result.store.fingerprint})`, actor: 'mesh-sync' });
    if (result.status === 'failed') logger.error('secrets-sync', `Codex login for ${result.home} failed`, { error: result.error });
    if (changed && (result.status === 'diverged' || result.status === 'keyring')) {
      const message = `Codex in ${result.home} was left alone (${result.status}: ${result.reason}). See: total-recall auth secret codex-login status`;
      logger.warn('secrets-sync', message);
      await appendAuditAsync(dir, { action: 'login_projection_kept', key: `${result.home}/auth.json (${result.reason})`, actor: 'mesh-sync' });
      await alertOperator(run, `codex-login-kept-${crypto.createHash('sha256').update(`${result.home}:${result.reason}`).digest('hex').slice(0, 12)}`, 'Codex login kept', message);
    }
  }
  if (JSON.stringify(records) !== JSON.stringify(previous)) await saveCodexRecords(dir, records);
  return { homes: results, ...(sent ? { written_back: sent } : {}) };
}

/**
 * Leader only: refresh the stored login days before Codex on any node would, then sign in this
 * machine's homes. Without `force` this does nothing until the refresh is due.
 */
export async function refreshStoredCodexLogin({ dir = brainDir, force = false, fetchImpl = fetch, run = defaultRun, now = () => new Date(), leader } = {}) {
  if (!(leader ?? (await isLeader()))) return { ok: true, refreshed: false, state: 'not-leader' };
  const expected = force ? (await loadSecrets(dir))[CODEX_AUTH_KEY] : undefined;
  return withCodexStoreLock(dir, () => refreshCodexLoginLocked({ dir, force, expected, fetchImpl, run, now }));
}

async function refreshCodexLoginLocked({ dir, force, expected, fetchImpl, run, now }) {
  const value = (await loadSecrets(dir))[CODEX_AUTH_KEY];
  if (!value) return { ok: true, refreshed: false, state: 'no-login-stored' };
  const parsed = parseCodexAuth(value);
  const before = describeCodexAuth(parsed);
  if (force && value !== expected) return { ok: true, refreshed: false, state: 'store-changed', store: before };
  if (!force && !leaderRefreshDue(parsed, now().getTime())) return { ok: true, refreshed: false, state: 'not-due', store: before };
  const result = await refreshCodexAuth(value, { fetchImpl, now });
  if (!result.ok) {
    await appendAuditAsync(dir, { action: 'login_refresh_failed', key: `${CODEX_AUTH_KEY} (${parsed.fingerprint}: ${result.status ?? 'network'}${result.code ? ` ${result.code}` : ''})`, actor: 'codex-refresh' });
    if (result.permanent) {
      const message = `The mesh Codex login can no longer be refreshed (${result.error}). Sign in to Codex on one machine, then run: total-recall auth secret codex-login adopt --yes`;
      logger.error('secrets-sync', message);
      await alertOperator(run, `codex-login-refresh-failed-${parsed.fingerprint}`, 'Codex login needs a new sign-in', message);
    }
    return { ok: false, refreshed: false, state: result.permanent ? 'rejected' : 'unreachable', store: before, error: result.error };
  }
  const accepted = await acceptCodexLoginLocked({ dir, text: result.text, actor: 'codex-refresh' });
  return { ok: accepted.accepted, refreshed: accepted.accepted, state: accepted.accepted ? 'refreshed' : accepted.state, before: result.before, after: result.after, ...(accepted.error ? { error: accepted.error } : {}) };
}

/** One pass for a scheduled task: the leader refreshes when due, then every node projects. */
export async function syncCodexLogin({ dir = brainDir, run = defaultRun, exec, fetchImpl = fetch, env = process.env } = {}) {
  const leader = await isLeader();
  const refresh = await refreshStoredCodexLogin({ dir, run, fetchImpl, leader });
  const projection = await projectCodexLogins({ dir, run, exec, env, leader });
  const homesOk = projection.homes.every((h) => ['current', 'written', 'no-login-stored'].includes(h.status));
  return { ok: refresh.ok !== false && homesOk && projection.written_back?.ok !== false, leader, refresh, ...projection };
}

/** How each Codex home on this machine compares with the store. Changes nothing. */
export async function codexLoginStatus({ dir = brainDir, env = process.env } = {}) {
  const secrets = ensureMeta(await loadSecrets(dir));
  const stored = secrets[CODEX_AUTH_KEY] ? parseCodexAuth(secrets[CODEX_AUTH_KEY]) : null;
  const homes = codexHomes(secrets, env).map((home) => {
    let local;
    try { const text = readCodexAuthFile(home); local = text === null ? null : parseCodexAuth(text); }
    catch (err) { return { home, state: 'unreadable', error: err.code || err.message }; }
    if (!local) return { home, state: 'no-login' };
    const order = stored ? compareCodexLogins(stored, local) : 'no-store';
    const state = { same: 'same', 'a-newer': 'store-newer', 'b-newer': 'node-newer' }[order] || order;
    return { home, state, local: describeCodexAuth(local) };
  });
  return {
    ok: true,
    key: CODEX_AUTH_KEY,
    leader: await isLeader(),
    store: stored ? describeCodexAuth(stored) : null,
    refresh_due: stored ? leaderRefreshDue(stored) : false,
    homes,
    record: secrets[META_KEY].login_projections?.codex || {},
  };
}

/** Status of every reachable mesh node, through each node's own Auth. */
export async function codexLoginStatusAllNodes({ exec, listNodes } = {}) {
  const mesh = (exec && listNodes) ? null : await import('./mesh.mjs');
  const nodes = await (listNodes || mesh.listEnrichedMeshNodes)();
  const runOn = exec || mesh.execMeshCommand;
  return Promise.all((nodes || []).filter((n) => n.ip).map(async (node) => {
    const name = node.name || node.hostname || node.ip;
    try {
      const res = await runOn(node.ip, 'total-recall auth secret codex-login status --json', { timeoutMs: 60_000 });
      const status = parseJsonOutput(res.stdout);
      return status ? { node: name, ip: node.ip, ...status } : { node: name, ip: node.ip, ok: false, error: String(res.stderr || 'no answer').split('\n')[0].slice(0, 200) };
    } catch (err) {
      return { node: name, ip: node.ip, ok: false, error: err.message };
    }
  }));
}

/**
 * Save this machine's Codex login as the mesh's codex_auth_json. It widens a credential across the
 * mesh, so it plans unless `yes`.
 */
export async function adoptCodexLogin({ dir = brainDir, yes = false, force = false, exec, env = process.env, leader } = {}) {
  const home = codexHome(env);
  const text = readCodexAuthFile(home);
  if (!text) throw new Error(`Codex holds no login in ${home}. Run codex login first; nothing changed.`);
  const local = parseCodexAuth(text);
  if (!local.ok || local.mode !== 'chatgpt') throw new Error(`The login in ${home} is not a ChatGPT login (${local.ok ? local.mode : local.error}); nothing changed.`);
  const secrets = await loadSecrets(dir);
  const stored = secrets[CODEX_AUTH_KEY] ? parseCodexAuth(secrets[CODEX_AUTH_KEY]) : null;
  const order = stored ? compareCodexLogins(local, stored) : 'no-store';
  const amLeader = leader ?? (await isLeader());
  const plan = { key: CODEX_AUTH_KEY, home, target: amLeader ? 'this machine' : ((await getLeaderInfo())?.ip || 'no leader'), local: describeCodexAuth(local), store: describeCodexAuth(stored), order };
  if (order === 'same') return { ok: true, adopted: false, state: 'same', ...plan };
  if (!yes) return { ok: true, planned: true, ...plan };
  const sent = await sendCodexLoginToLeader({ dir, text, force, exec, leader: amLeader });
  return { ...plan, ...sent, ok: sent.ok !== false && sent.accepted === true, adopted: sent.accepted === true };
}

/** How `gh` on this machine compares with the store. Changes nothing. */
export async function githubLoginStatus({ dir = brainDir, run = defaultRun } = {}) {
  const secrets = await loadSecrets(dir);
  return inspectGithubLogin({ token: secrets.github_token || secrets.GITHUB_TOKEN, run });
}

/** Give up this machine's own `gh` login and sign in from the store. Plans unless `yes`. */
export async function useStoreGithubLogin({ dir = brainDir, yes = false, run = defaultRun } = {}) {
  const secrets = await loadSecrets(dir);
  const token = secrets.github_token || secrets.GITHUB_TOKEN;
  if (!token) throw new Error('The store holds no github_token');
  const status = await inspectGithubLogin({ token, run });
  if (status.state === 'same') return { ok: true, changed: false, ...status };
  if (!yes) return { ok: true, planned: true, ...status };
  const result = await signInGh(token, run);
  if (result.status !== 'logged-in') return { ok: false, changed: false, error: result.error };
  const fingerprint = tokenFingerprint(token);
  await saveGithubRecord(dir, { store: fingerprint, gh: fingerprint });
  await appendAuditAsync(dir, { action: 'login_projection', key: 'github_token -> gh (operator)', actor: 'cli' });
  return { ok: true, changed: true, ...status };
}

/**
 * Save this machine's `gh` token as the mesh's `github_token`. This is what widens a credential
 * across the mesh, so it plans unless `yes`. Only the leader's store reaches other nodes, and the
 * next sync would overwrite a follower's own copy, so a follower writes to the leader over the mesh.
 */
export async function adoptGithubLogin({ dir = brainDir, yes = false, revokeOld = false, run = defaultRun, exec, fetchImpl = fetch, sleep } = {}) {
  const secrets = await loadSecrets(dir);
  const key = githubKeyName(secrets);
  const previous = secrets[key];
  const held = await readGhToken(run);
  if (held.state !== 'token') throw new Error(held.error || 'gh holds no token to adopt. Sign in with gh first; nothing changed.');
  if (!previous) throw new Error(`The store holds no ${key}; nothing changed. Save it with: total-recall auth secret set ${key} --stdin`);
  const fingerprint = tokenFingerprint(held.token);
  if (held.token === previous) return { ok: true, adopted: false, state: 'same', key, fingerprint: fingerprint.slice(0, 12) };

  const [gh, store] = await Promise.all([probeGithubToken(held.token, run), probeGithubToken(previous, run)]);
  if (gh.state === 'rejected') throw new Error("GitHub rejects gh's token; nothing changed. Sign in with gh again first.");
  if (gh.state !== 'ok' || store.state === 'unknown') throw new Error('Could not check both tokens with GitHub; nothing changed.');
  if (store.state === 'ok' && store.login !== gh.login) throw new Error(`gh is signed in as ${gh.login}, but ${key} belongs to ${store.login}; nothing changed.`);

  const leader = await isLeader();
  const leaderInfo = leader ? null : await getLeaderInfo();
  if (!leader && !leaderInfo?.ip) throw new Error('No leader found to write to; nothing changed.');
  const plan = {
    key,
    login: gh.login,
    target: leader ? 'this machine' : leaderInfo.ip,
    gh: { fingerprint: fingerprint.slice(0, 12), scopes: gh.scopes },
    store: { fingerprint: tokenFingerprint(previous).slice(0, 12), state: store.state, scopes: store.scopes },
    // A rejected token reports no scopes, which is not the same as holding none.
    ...(store.state === 'ok' ? compareScopes(gh, store) : { added: [], removed: [] }),
    revoke_old: revokeOld,
  };
  if (!yes) return { ok: true, planned: true, ...plan };

  if (leader) {
    await rotateSecret(dir, key, held.token, { actor: 'gh-login-adopt' });
  } else {
    // Checked first: without a grant the leader would change and this machine would never catch up.
    const granted = await listGrantedKeys(meshUrl(leaderInfo.ip, '/api/secrets/mesh', leaderInfo.port || serverPort()), fetch);
    if (!granted.includes(key)) throw new Error(`This machine holds no grant for ${key}, so it would not receive the token back; nothing changed.`);
    const runOnLeader = exec || (await import('./mesh.mjs')).execMeshCommand;
    const rotated = await runOnLeader(leaderInfo.ip, `total-recall auth secret rotate ${key} --stdin`, { input: held.token, timeoutMs: 60_000 });
    if (!rotated.success) throw new Error(`The leader did not take the token, so nothing changed: ${String(rotated.stderr || 'no detail').split('\n')[0].replaceAll(held.token, '***')}`);
    // Prove it came back through the sync every other node uses.
    await syncGrantedSecrets(leaderInfo.ip, { dir, port: leaderInfo.port });
    if ((await loadSecrets(dir))[key] !== held.token) throw new Error(`The leader took the token, but this machine did not get it back. Check that its grant includes ${key}. The old token was left working.`);
    // The leader runs no sync of its own, so its gh would keep the old token.
    const leaderLogin = await runOnLeader(leaderInfo.ip, 'gh auth login --hostname github.com --git-protocol https --with-token && gh auth setup-git --hostname github.com', { input: held.token, timeoutMs: 60_000 });
    plan.leader_gh = leaderLogin.success ? 'signed-in' : 'failed';
  }
  await saveGithubRecord(dir, { store: fingerprint, gh: fingerprint });
  await appendAuditAsync(dir, { action: 'login_adopted', key: `gh -> ${key}${plan.added.length ? ` (adds ${plan.added.join(', ')})` : ''}`, actor: 'cli' });

  if (!revokeOld || store.state !== 'ok') return { ok: plan.leader_gh !== 'failed', adopted: true, ...plan };
  // Never end the old token while a machine still signs in with it.
  if (plan.leader_gh === 'failed') return { ok: false, adopted: true, ...plan, revocation: { revoked: false, skipped: "the leader's gh still uses the old token" } };
  const revocation = await revokeGithubToken(previous, { run, fetchImpl, ...(sleep ? { sleep } : {}) });
  await appendAuditAsync(dir, { action: revocation.revoked ? 'revoke' : 'revoke_failed', key: `${key} (previous value)`, actor: 'cli' });
  // GitHub does not say whether this ends only the one token, so check the new one still works.
  revocation.new_token_works = (await probeGithubToken(held.token, run)).state === 'ok';
  return { ok: revocation.revoked && revocation.new_token_works, adopted: true, ...plan, revocation };
}

export async function syncLoop() {
  secretsSyncMode();
  if (!(await isLeader())) {
    const leaderInfo = await getLeaderInfo();
    if (leaderInfo?.ip) {
      try { await syncGrantedSecrets(leaderInfo.ip, { port: leaderInfo.port }); }
      catch (err) { logger.error('secrets-sync', 'Failed to sync granted secrets', { error: err.message }); }
    }
  }
  // Even when the leader is unreachable, the last synced token should still be signed in.
  try { await projectLogins(); }
  catch (err) { logger.error('secrets-sync', 'Login projection failed', { error: err.message }); }
}
