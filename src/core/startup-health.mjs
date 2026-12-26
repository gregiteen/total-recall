/** Read-only observations and explicitly requested local managed startup. No persistent state. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';
import { readProcessCommand } from './pid-lock.mjs';
import { CLI_COMMANDS } from './cli-commands.mjs';
import { readDaemonRuntimeMode, resolveDaemonMode } from './daemon-memory-mode.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const cliEntry = path.join(packageRoot, 'bin/total-recall.mjs');

/** Whether this package's dashboard bundle is as new as its frontend sources (the server rebuilds it). */
async function defaultDashboardCheck() {
  try {
    const { checkDistFreshness, dashboardTargets } = await import('./dashboard-bundle.mjs');
    if (!fs.existsSync(path.join(packageRoot, 'frontend', 'package.json'))) return { status: 'not-shipped' };
    const result = await checkDistFreshness(dashboardTargets(packageRoot));
    const status = result.ok ? 'current' : result.reason === 'missing-bundle' ? 'missing' : 'stale';
    return {
      status,
      ...(result.bundle ? { built_at: new Date(result.bundle.mtimeMs).toISOString() } : {}),
      ...(!result.ok && result.source ? { newer_source: path.relative(packageRoot, result.source.path) } : {}),
    };
  } catch (error) {
    return { status: 'unknown', reason: error.message };
  }
}

export function runBounded(binary, args, { cwd = process.cwd(), timeoutMs = 15000, maxBytes = 262144 } = {}) {
  return new Promise(resolve => {
    let child, output = '', stderr = '', size = 0, reason = null, settled = false, timer, escalation;
    const finish = code => { if (settled) return; settled = true; clearTimeout(timer); resolve({ code, output, stderr: stderr.slice(-2000), reason }); };
    const kill = signal => { try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch {} };
    const stop = why => { if (reason || settled) return; reason = why; kill('SIGTERM'); escalation = setTimeout(() => { kill('SIGKILL'); finish(null); }, 500); };
    try { child = spawn(binary, args, { cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { reason = 'spawn-failed'; finish(null); return; }
    timer = setTimeout(() => stop('timeout'), timeoutMs);
    child.on('error', () => { reason = 'spawn-failed'; clearTimeout(escalation); finish(null); });
    child.stdout.on('data', chunk => { size += chunk.length; if (size <= maxBytes) output += chunk.toString(); else stop('output-limit'); });
    child.stderr.on('data', chunk => { size += chunk.length; if (size <= maxBytes) stderr += chunk.toString(); else stop('output-limit'); });
    child.on('close', code => { if (!reason) finish(code); });
  });
}

export async function verifyListener(pid, url, { run = runBounded, cwd = process.cwd() } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  const result = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'], { cwd, timeoutMs: 5000 });
  return result.code === 0 && !result.reason && result.output.split(/\r?\n/).includes(`p${pid}`);
}

const CWD_ARGS = pid => ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'];
const cwdLine = stdout => {
  const line = String(stdout || '').split(/\r?\n/).find(l => l.startsWith('n'));
  return line ? line.slice(1) || null : null;
};

/** A process's working directory, read live, or null when it cannot be determined. */
export function readProcessCwd(pid, { run = spawnSync } = {}) {
  try {
    const res = run('lsof', CWD_ARGS(pid), { encoding: 'utf8', timeout: 5_000 });
    if (res.status !== 0 || !res.stdout) return null;
    return cwdLine(res.stdout);
  } catch { return null; }
}

const processCwds = new Map();
const pendingProcessCwds = new Set();

/**
 * A process's working directory for a long-running server's request path.
 * The first look at a pid reads it live, because a one-shot answer of "unknown"
 * would report a healthy daemon as unidentifiable. Every later call answers at
 * once from that observation and refreshes it in the background, so /health
 * never waits for lsof again.
 */
export function cachedProcessCwd(pid, { read = readProcessCwd, run = execFile, cache = processCwds, pending = pendingProcessCwds } = {}) {
  const key = Number(pid);
  if (!Number.isInteger(key) || key <= 0) return null;
  if (!cache.has(key)) {
    const value = read(key);
    if (value) cache.set(key, value);
    return value || null;
  }
  if (!pending.has(key)) {
    pending.add(key);
    try {
      run('lsof', CWD_ARGS(key), { encoding: 'utf8', timeout: 5_000 }, (error, stdout) => {
        const value = error ? null : cwdLine(stdout);
        if (value) cache.set(key, value);
        pending.delete(key);
      });
    } catch { pending.delete(key); }
  }
  return cache.get(key) || null;
}

/**
 * Does the process holding `pid` look like the entry at `hint`?
 *
 * A launch agent starts its program with a path relative to the service's
 * WorkingDirectory (`node src/server/index.mjs`), so the recorded command line
 * carries no absolute path. Resolving it against the *caller's* cwd made this
 * check depend on where the operator happened to stand: `total-recall startup
 * check` run from any other directory reported a healthy local server as
 * `server-process-unverified`. Resolve against the process's own cwd instead,
 * An unresolved entry is unknown; a matching suffix alone cannot identify an
 * installation and must never authorize lifecycle actions.
 */
export function processIdentity(pidFile, hint, { alive = pid => { try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; throw err; } }, command = readProcessCommand, cwd = readProcessCwd } = {}) {
  let pid;
  try { pid = Number(fs.readFileSync(pidFile, 'utf8').trim()); }
  catch (err) { return err.code === 'ENOENT' ? { status: 'not-started' } : { status: 'unknown', reason: 'pid-unreadable' }; }
  if (!Number.isInteger(pid) || pid <= 0) return { status: 'unknown', reason: 'invalid-pid' };
  try { if (!alive(pid)) return { status: 'stopped' }; }
  catch { return { status: 'unknown', reason: 'process-liveness-unavailable', pid }; }
  let cmd;
  try { cmd = command(pid); } catch { /* unknown below */ }
  if (!cmd) return { status: 'unknown', reason: 'process-identity-unavailable', pid };
  const script = cmd.trim().match(/^(?:\S*node(?:\s+--[^ ]+)*)\s+(\S+)/)?.[1];
  let entry = null;
  if (script) {
    // Absolute script paths resolve directly; relative ones resolve against the
    // process's own working directory, never the caller's.
    let base = null;
    try {
      base = path.isAbsolute(script) ? null : cwd(pid);
      if (!path.isAbsolute(script) && !base) throw new Error('Missing process cwd');
      entry = fs.realpathSync(base ? path.resolve(base, script) : script);
      if (entry === fs.realpathSync(hint)) return { status: 'running', pid, entry, ...(path.basename(entry) === 'daemon-loop.mjs' && cmd.trim().split(/\s+/).includes('--memory-only') ? { mode: 'memory-only' } : {}) };
    } catch {
      if (retiredInstall(base, script, hint)) return { status: 'running', pid, entry: hint, retired: base };
      return { status: 'unknown', reason: 'process-entry-unavailable', pid };
    }
  }
  return { status: 'conflict', reason: 'foreign-pid', pid, ...(entry ? { entry } : {}) };
}

/**
 * True when the process still runs from this install's removed working directory.
 * npm retires packages alongside the live install. The atomic global updater instead
 * exchanges the package into its temporary npm prefix, then removes the entire prefix.
 */
export function retiredInstall(base, script, hint) {
  if (!base || path.isAbsolute(script)) return false;
  const gone = base.replace(/ \(deleted\)$/, '');
  if (fs.existsSync(gone)) return false;
  let root;
  try {
    const expected = fs.realpathSync(hint);
    const suffix = path.sep + path.normalize(script);
    if (!expected.endsWith(suffix)) return false;
    root = expected.slice(0, -suffix.length);
  } catch { return false; }
  const packageName = path.basename(root);
  const stagingPrefix = path.dirname(path.dirname(path.dirname(gone)));
  try {
    if (gone === path.join(stagingPrefix, 'lib', 'node_modules', packageName)
        && /^\.total-recall-stage-[A-Za-z0-9]{6}$/.test(path.basename(stagingPrefix))) {
      return fs.realpathSync(path.dirname(stagingPrefix)) === path.dirname(root)
        && !fs.lstatSync(stagingPrefix, { throwIfNoEntry: false });
    }
    const parent = fs.realpathSync(path.dirname(gone));
    const name = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return parent === path.dirname(root) && new RegExp(`^\\.${name}-[A-Za-z0-9]+$`).test(path.basename(gone));
  } catch { return false; }
}

function matchingVersionDaemonEntry(entry, expectedEntry) {
  if (!entry || path.basename(entry) !== 'daemon-loop.mjs') return false;
  const suffix = path.join('src', 'core', 'daemon-loop.mjs');
  if (!entry.endsWith(suffix) || !expectedEntry.endsWith(suffix)) return false;
  try {
    const observedPkg = JSON.parse(fs.readFileSync(path.join(entry.slice(0, -suffix.length), 'package.json'), 'utf8'));
    const expectedPkg = JSON.parse(fs.readFileSync(path.join(expectedEntry.slice(0, -suffix.length), 'package.json'), 'utf8'));
    return observedPkg?.name === 'total-recall-brain'
      && expectedPkg?.name === 'total-recall-brain'
      && typeof observedPkg.version === 'string'
      && observedPkg.version === expectedPkg.version;
  } catch {
    return false;
  }
}

/** The single installation-aware daemon observation for status and lifecycle. */
export function observeDaemon(brainDir, { identity = processIdentity, expectedEntry } = {}) {
  const defaultRoot = process.env.TR_PACKAGE_ROOT && path.isAbsolute(process.env.TR_PACKAGE_ROOT)
    ? process.env.TR_PACKAGE_ROOT
    : packageRoot;
  const expected_entry = expectedEntry ?? path.join(defaultRoot, 'src', 'core', 'daemon-loop.mjs');
  const pidFile = path.join(brainDir, 'daemon.pid');
  const raw = identity(pidFile, expected_entry);
  const result = { ...raw, expected_entry, source: 'local-pid' };
  if (raw.status === 'conflict' && raw.reason === 'foreign-pid' && matchingVersionDaemonEntry(raw.entry, expected_entry)) {
    result.status = 'running';
    result.observed_from = 'matching-version-checkout';
    delete result.reason;
  }
  let required;
  try { required = resolveDaemonMode(brainDir, 'full'); }
  catch { return { ...result, restriction: 'configuration-unreadable' }; }
  if (result.status !== 'running') return required === 'memory-only' ? { ...result, required_mode: required } : result;
  const observed = readDaemonRuntimeMode(pidFile, result.pid);
  if (observed) Object.assign(result, { mode: observed, mode_source: 'runtime-receipt' });
  else if (result.mode) result.mode_source = 'command-line-unverified';
  if (required === 'memory-only') Object.assign(result, { required_mode: required,
    restriction: observed === required ? 'verified' : observed ? 'mismatch' : 'unverified' });
  return result;
}

/** Read Mesh's existing explicit placement, never infer delegation from election alone. */
export async function configuredDaemonPlacement(brainDir, { cwd = process.cwd(), load } = {}) {
  try {
    load ||= (await import('./plugin-runtime.mjs')).loadPluginModule;
    const owner = await load('mesh', 'leader-election', { projectRoot: cwd });
    const pin = owner.leaderPin(brainDir);
    if (!pin) return { mode: 'local' };
    if (isIP(pin) !== 4) return { mode: 'unknown', reason: 'invalid-leader-pin' };
    const mesh = await load('mesh', 'mesh', { projectRoot: cwd });
    // Synchronous Mesh getters trigger refresh but return the current cache.
    // A new CLI process must await the initial read before classifying its
    // identity; server callers already discover placement off the request path.
    await mesh.ensureMeshStatus?.();
    const self = mesh.getMeshSelf();
    if (!self?.ip) return { mode: 'unknown', reason: 'mesh-self-unverified' };
    if (self.ip === pin) return { mode: 'local' };
    // getLeaderInfo is scoped by the owner runtime. Require it to agree with
    // this caller's explicit brain pin AND port, so another root cannot delegate
    // this brain's work through its own configuration.
    const port = owner.leaderPort(brainDir);
    const leader = await owner.getLeaderInfo();
    if (!Number.isInteger(port) || port < 1 || port > 65535
        || leader?.strategy !== 'pinned-mesh-ip' || leader.ip !== pin || leader.port !== port) {
      return { mode: 'unknown', reason: 'configured-leader-unverified' };
    }
    return { mode: 'remote', ip: pin, port };
  } catch { return { mode: 'unknown', reason: 'daemon-placement-unavailable' }; }
}

export const PEER_PROBE_HEADER = 'x-total-recall-health-probe';
// Mesh peers can be a WAN hop away: anything under 10 s reported a reachable
// cloud peer as down. The deadline stays; only the request path stops waiting.
export const PEER_PROBE_TIMEOUT_MS = 10000;
export const PEER_REFRESH_AFTER_MS = 5000;
export const PEER_OBSERVATION_MAX_AGE_MS = 30000;
// A server keeps refreshing what /health was asked about for this long after the last
// request. Refreshing only inside a request let every observation age past its 30 s
// limit between polls, so any monitor polling less often than that only ever saw
// `daemon-placement-stale` or `leader-observation-stale`.
export const KEEP_WARM_MS = 10 * 60 * 1000;
const peerObservations = new Map();
const peerInflight = new Map();
const lastRequested = new Map();
const warmTimers = new Set();
const unrefTimer = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; };

/**
 * Refresh `key` again after `refreshAfterMs` while it was requested within `keepWarmMs`.
 * One timer per key: a refresh a request started does not add a second chain.
 */
function keepWarm(key, refresh, { now, refreshAfterMs, keepWarmMs, schedule, requested, scheduled = warmTimers }) {
  if (!schedule || !(keepWarmMs > 0) || scheduled.has(key)) return;
  scheduled.add(key);
  schedule(() => {
    scheduled.delete(key);
    const last = requested.get(key);
    if (last === undefined || now() - last > keepWarmMs) { requested.delete(key); return; }
    refresh();
  }, refreshAfterMs);
}

/**
 * One credential-free look at the configured leader's /health. The marker
 * header asks a peer that understands it to answer from its own process only,
 * so a probed node never probes its own leader. A peer that predates the marker
 * simply ignores it; its observation of this node is non-blocking too, so a
 * reciprocal pin still cannot chain requests.
 */
async function probeLeader(url, fetchImpl, timeoutMs) {
  const failure = (status, reason) => ({ status, reason });
  try {
    // Never send this brain's PAT, cookies or any other credential to a peer,
    // and never follow redirects.
    const response = await fetchStartup(url, { redirect: 'error', credentials: 'omit',
      headers: { [PEER_PROBE_HEADER]: 'peer' } }, fetchImpl, timeoutMs);
    if (!response.ok) return failure('failed', 'leader-health-http-failure');
    let body;
    try { body = await response.json(); }
    catch { return failure('unknown', 'unrecognized-leader-health'); }
    const verdict = healthVerdict(body);
    if (verdict.status !== 'ready' || body.status !== 'healthy') {
      return failure(verdict.status === 'ready' ? 'degraded' : verdict.status, verdict.reason || 'leader-reports-degraded');
    }
    // A peer's own delegated report cannot prove this endpoint runs the worker.
    if (body.daemon_observation && (body.daemon_observation.source !== 'local-pid' || body.daemon_observation.status !== 'running')) {
      return failure('unknown', 'leader-daemon-unverified');
    }
    const observation = body.daemon_observation;
    return body.daemon === 'running' ? { status: 'running',
      ...Object.fromEntries(['mode','mode_source','restriction','required_mode'].filter(key => observation?.[key] !== undefined).map(key => [key, observation[key]]))
    } : failure('failed', 'leader-daemon-not-running');
  } catch { return failure('offline', 'leader-health-unreachable'); }
}

function startPeerRefresh(url, options) {
  const { fetchImpl, timeoutMs, now, cache, inflight } = options;
  const key = url.origin;
  if (inflight.has(key)) return inflight.get(key);
  const pending = probeLeader(url, fetchImpl, timeoutMs).then(verdict => {
    const entry = { at: now(), verdict };
    cache.set(key, entry);
    return entry;
  }).finally(() => {
    inflight.delete(key);
    keepWarm(`peer\0${key}`, () => startPeerRefresh(url, options), options);
  });
  inflight.set(key, pending);
  return pending;
}

/**
 * Peer observation for a request path that must not wait on the network.
 * It answers at once from the last real observation and refreshes in the
 * background. With no observation yet it says so (warming); once an observation
 * is too old to trust it says that too. It never serves a stale success.
 */
function cachedPeerObservation(url, options) {
  const { now, cache, refreshAfterMs, maxAgeMs } = options;
  options.requested?.set(`peer\0${url.origin}`, now());
  const hit = cache.get(url.origin);
  const age = hit ? now() - hit.at : null;
  if (!hit || age >= refreshAfterMs) void startPeerRefresh(url, options);
  if (!hit) return { status: 'unknown', reason: 'leader-observation-warming', warming: true };
  const seen = { observed_at: new Date(hit.at).toISOString(), age_ms: age };
  if (age > maxAgeMs) return { status: 'unknown', reason: 'leader-observation-stale', stale: true, last_status: hit.verdict.status, ...seen };
  return { ...hit.verdict, cached: true, ...seen };
}

const placementObservations = new Map();
const placementInflight = new Map();

/**
 * Resolve the configured placement off the request path. Discovery loads plugin
 * modules and reads Mesh state, which can wait on the network on a cold start, so
 * it starts after the current request has been answered and fills a cache.
 */
function startPlacementRefresh(key, options) {
  const { placement, brainDir, cwd, now, placements, placementPending } = options;
  if (placementPending.has(key)) return;
  const pending = new Promise(resolve => setImmediate(resolve))
    .then(() => placement(brainDir, { cwd }))
    .catch(() => ({ mode: 'unknown', reason: 'daemon-placement-unavailable' }))
    .then(value => { placements.set(key, { at: now(), value }); })
    .finally(() => {
      placementPending.delete(key);
      keepWarm(`placement\0${key}`, () => startPlacementRefresh(key, options), options);
    });
  placementPending.set(key, pending);
}

/**
 * Effective worker readiness, separate from the strict local lock observation.
 * Used only by startup/status/health; never authorizes local process lifecycle.
 * The local process is always read live and synchronously. By default placement
 * and the peer are read live too (startup check, status). A long-running server
 * passes `nonBlocking`: placement discovery and the peer probe both run in the
 * background, so a slow Mesh or peer can never hold up its own /health. Until
 * placement is known, the report is the strict local observation, marked
 * `warming`; a conflicting or unidentifiable local process is never hidden.
 */
export async function observeRuntimeDaemon(brainDir, { identity = processIdentity, localObservation,
  placement = configuredDaemonPlacement, fetchImpl = fetch, cwd = process.cwd(),
  peerTimeoutMs = PEER_PROBE_TIMEOUT_MS, nonBlocking = false, now = Date.now,
  refreshAfterMs = PEER_REFRESH_AFTER_MS, maxAgeMs = PEER_OBSERVATION_MAX_AGE_MS,
  cache = peerObservations, inflight = peerInflight,
  placements = placementObservations, placementPending = placementInflight,
  keepWarmMs = KEEP_WARM_MS, schedule = unrefTimer, requested = lastRequested, scheduled = warmTimers } = {}) {
  // A long-running server reads the daemon's working directory from its own last
  // observation; a one-shot caller (startup check, status) reads it live.
  const requestIdentity = nonBlocking && identity === processIdentity
    ? (pidFile, hint) => processIdentity(pidFile, hint, { cwd: cachedProcessCwd })
    : identity;
  const local = localObservation ?? observeDaemon(brainDir, { identity: requestIdentity });
  // Only a long-running server (nonBlocking) keeps its observations warm between requests.
  const warmth = nonBlocking ? { refreshAfterMs, keepWarmMs, schedule, requested, scheduled } : {};
  let owner;
  if (nonBlocking) {
    const key = `${brainDir}\0${cwd}`;
    requested.set(`placement\0${key}`, now());
    const hit = placements.get(key);
    const age = hit ? now() - hit.at : null;
    if (!hit || age >= refreshAfterMs) startPlacementRefresh(key, { placement, brainDir, cwd, now, placements, placementPending, ...warmth });
    if (!hit || age > maxAgeMs) {
      return { ...local, local, placement: { mode: 'unknown' }, warming: !hit, stale: Boolean(hit),
        placement_reason: hit ? 'daemon-placement-stale' : 'daemon-placement-warming' };
    }
    owner = hit.value;
  } else {
    try { owner = await placement(brainDir, { cwd }); }
    catch { owner = { mode: 'unknown', reason: 'daemon-placement-unavailable' }; }
  }
  if (owner?.mode === 'local') return local;
  const result = { status: 'unknown', source: 'configured-leader-health',
    scope: 'configured-background-worker-only; no cross-brain synchronization verified', local,
    placement: owner?.mode === 'remote' ? { mode: 'remote', ip: owner.ip, port: owner.port } : { mode: 'unknown' } };
  // Delegation never conceals a live foreign or unidentifiable local process.
  if (['conflict', 'unknown'].includes(local.status)) return { ...local, local, placement: result.placement };
  if (owner?.mode !== 'remote' || isIP(owner.ip) !== 4 || !Number.isInteger(owner.port) || owner.port < 1 || owner.port > 65535) {
    return { ...result, reason: owner?.reason || 'configured-leader-unverified' };
  }
  const url = new URL(`http://${owner.ip}:${owner.port}/health`);
  result.owner_url = url.origin;
  const options = { fetchImpl, timeoutMs: peerTimeoutMs, now, cache, inflight, refreshAfterMs, maxAgeMs, ...warmth };
  if (nonBlocking) return { ...result, ...cachedPeerObservation(url, options) };
  const entry = await startPeerRefresh(url, options);
  return { ...result, ...entry.verdict, observed_at: new Date(entry.at).toISOString(), cached: false, age_ms: 0 };
}

/**
 * Whose daemon a status report is looking at, when the command line and the server are two installs.
 *
 * On a systemd host they always are: server-release requires the unit to run from a checkout apart
 * from the installed package. The server starts its daemon from that checkout, so the installed
 * command saw a healthy daemon as a foreign program and reported a conflict on every run, and an
 * agent reading that report offered to stop it. When the server on this host reports the same PID
 * and entry as its own running daemon, the daemon is that server's, and status says so.
 * For display only. Lifecycle reads the strict observation and still refuses another install's daemon.
 */
export function daemonOwnedByLocalServer(observation, health) {
  const served = health?.daemon_observation?.local ?? health?.daemon_observation;
  const local = observation?.local ? daemonOwnedByLocalServer(observation.local, health) : undefined;
  const nested = local ? { local } : {};
  if (observation?.status !== 'conflict' || observation.reason !== 'foreign-pid' || !observation.entry
      || served?.status !== 'running' || served.source !== 'local-pid'
      || served.pid !== observation.pid || served.entry !== observation.entry) {
    return local ? { ...observation, ...nested } : observation;
  }
  const { reason: _reason, ...rest } = observation;
  const modeFields = Object.fromEntries(['mode','mode_source','restriction','required_mode'].filter(key => served[key] !== undefined).map(key => [key,served[key]]));
  return { ...rest, ...nested, ...modeFields, status: 'running', expected_entry: served.entry,
    cli_expected_entry: observation.expected_entry, verified_by: 'local-server-health' };
}

export function daemonStatusString({ status }) {
  return status === 'not-started' ? 'not_started' : status === 'stopped' ? 'dead' : status;
}

/** Keep the server's own readiness separate from overall worker readiness. */
export function daemonRestrictionSatisfied(observation) {
  return !['configuration-unreadable','mismatch','unverified'].includes(observation?.restriction);
}

export function runtimeHealthFields(daemonObservation, serverReady) {
  const daemon = daemonStatusString(daemonObservation);
  const placementKnown = daemonObservation.placement?.mode !== 'unknown'
    && !daemonObservation.warming && !daemonObservation.stale;
  return { status: serverReady && daemon === 'running' && placementKnown && daemonRestrictionSatisfied(daemonObservation) ? 'healthy' : 'degraded',
    server_ready: serverReady, daemon, daemon_observation: daemonObservation };
}

export function healthVerdict(body) {
  if (!body || typeof body.version !== 'string' || !Number.isFinite(body.uptime_seconds)
      || !Object.hasOwn(body, 'embedding_coverage') || !Object.hasOwn(body, 'daemon') || !body.vfs) {
    return { status: 'unknown', reason: 'unrecognized-health-response' };
  }
  if (body.vfs.exists !== true || body.vfs.skill_exists !== true) return { status: 'degraded', reason: 'vfs-unavailable' };
  // New health responses distinguish a usable server from missing worker
  // readiness, so ensure can recover a stopped local daemon without concealing
  // unrelated server failures. Older degraded responses stay failures.
  if (body.status !== 'healthy' && !(body.status === 'degraded' && body.server_ready === true)) return { status: 'degraded', reason: 'server-reports-degraded' };
  return { status: 'ready', version: body.version };
}

/** A server older than the code beside it: healthy, and not what was installed. */
export function serverCodeDrift(running, onDisk) {
  if (!running || !onDisk || running === onDisk) return null;
  return { running, on_disk: onDisk };
}

function packageVersionOnDisk() {
  try { return JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).version; } catch { return null; }
}

export function appVerdict(result) {
  if (result.reason || result.code !== 0) return { status: 'failed', reason: result.reason || 'check-exit-failed' };
  let body;
  try { body = JSON.parse(result.output); } catch { return { status: 'unknown', reason: 'invalid-check-json' }; }
  return body?.ok === true && ['ready', 'healthy', 'running'].includes(body.status)
    ? { status: 'ready' } : { status: 'failed', reason: 'app-not-ready' };
}

function projectCommand(cwd, name) {
  const reserved = new Set(Object.keys(CLI_COMMANDS));
  if (reserved.has(name) || !/^[a-z][a-z0-9-]{0,63}$/.test(name || '')) return false;
  const file = path.join(cwd, '.agent', 'commands', name + '.mjs');
  try { return fs.statSync(file).isFile() && fs.realpathSync(file).startsWith(fs.realpathSync(cwd) + path.sep) ? file : false; } catch { return false; }
}

// Retry only transport failures, once. HTTP/auth failures are returned unchanged.
export async function fetchStartup(url, options = {}, fetchImpl = fetch, timeoutMs = 10000) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (error) { if (attempt === 1) throw error; }
  }
}

export async function startupHealth({ cwd = process.cwd(), brainDir, brainUrl = null, token = null, brainId = null, ensure = false,
  appCheck = null, appStart = null, run = runBounded, fetchImpl = fetch, onDiskVersion = packageVersionOnDisk, listener = verifyListener, platform = process.platform, home = os.homedir(), identity = processIdentity,
  dashboardCheck = null, pluginChecks = null, daemonPlacement = configuredDaemonPlacement } = {}) {
  const actions = [];
  const serverFile = path.join(brainDir, 'server.pid');
  const report = { checked_at: new Date().toISOString(), server: { status: 'not-configured' }, brain: { status: 'unknown' }, daemon: { status: 'unknown' },
    ssss: { status: 'unknown', role: 'document-engine-tooling; no standalone daemon required' }, app: { status: 'not-declared' }, actions };
  let local = false, remoteDaemon = { status: 'unknown', source: 'remote-health' };
  try { const url = new URL(brainUrl); local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname); if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) throw new Error(); }
  catch { brainUrl = null; }
  const probeServer = async () => {
    if (!brainUrl) return { status: 'not-configured' };
    try {
      const response = await fetchStartup(new URL('/health', brainUrl), { headers: token ? { Authorization: `Bearer ${token}` } : {}, redirect: 'error' }, fetchImpl);
      if (!response.ok) return { status: 'failed', reason: 'health-http-failure' };
      const body = await response.json();
      const verdict = healthVerdict(body);
      remoteDaemon = { status: body.daemon === 'running' ? 'running' : ['dead', 'stopped', 'not-started'].includes(body.daemon) ? 'stopped' : 'unknown', source: 'remote-health' };
      if (local) {
        const own = identity(serverFile, path.join(packageRoot, 'src', 'server', 'index.mjs'));
        if (own.status !== 'running') {
          const actualRoot = own.entry?.endsWith(path.join('src', 'server', 'index.mjs'))
            ? path.resolve(path.dirname(own.entry), '../..') : null;
          return { status: own.status === 'conflict' ? 'conflict' : 'unknown',
            reason: actualRoot ? `server runs from ${actualRoot}; expected ${packageRoot}; run total-recall server ensure` : 'server-process-unverified' };
        }
        if (!await listener(own.pid, new URL(brainUrl), { run, cwd })) return { status: 'unknown', reason: 'server-listener-unverified' };
      }
      const drift = local && verdict.status === 'ready' ? serverCodeDrift(verdict.version, onDiskVersion()) : null;
      return { ...verdict, ...(drift ? { stale: drift } : {}), source: local ? 'local-verified-listener' : 'remote-health' };
    } catch { return { status: 'offline', reason: 'health-unreachable' }; }
  };
  const probeDaemon = () => observeRuntimeDaemon(brainDir, { identity, placement: daemonPlacement, fetchImpl, cwd });
  const probeBrain = async () => {
    if (!brainUrl) return { status: 'unknown' };
    try {
      const url = new URL('/api/instructions', brainUrl);
      if (brainId) url.searchParams.set('brain', brainId);
      const response = await fetchStartup(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, redirect: 'error' }, fetchImpl);
      if (!response.ok) return { status: 'failed', reason: `instructions-http-${response.status}` };
      const text = await response.text();
      const type = response.headers?.get?.('content-type') || '';
      let valid = text.trim().length > 0 && !type.includes('html') && !/^\s*<(?:!doctype|html)/i.test(text);
      if (type.includes('json')) { try { const body = JSON.parse(text); valid = typeof body.content === 'string' && body.content.length > 0; } catch { valid = false; } }
      return { status: valid ? 'ready' : 'unknown', scope: 'instructions-access-only; selected project identity not independently verified', reason: valid ? undefined : 'unrecognized-instructions-response' };
    } catch { return { status: 'offline', reason: 'instructions-unreachable' }; }
  };
  const probeSsss = async () => {
    // SSSS is tooling that may be vendored by the project under test, installed
    // alongside this package, or only on PATH. Searching `cwd` alone reported a
    // working install as `unavailable` whenever the operator ran the check from
    // anywhere other than a repository root, which made `shared_ready` depend on
    // the caller's directory rather than on the machine.
    const candidates = [
      path.join(cwd, 'ssss'),
      path.join(cwd, 'node_modules', '.bin', 'ssss'),
      path.join(packageRoot, 'node_modules', '.bin', 'ssss'),
      path.join(packageRoot, '..', '.bin', 'ssss'),
    ];
    const tool = candidates.find(file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } }) || 'ssss';
    const tooling = await run(tool, ['--help'], { cwd });
    return { status: tooling.code === 0 && !tooling.reason && /ssss/i.test(tooling.output) ? 'available' : 'unavailable', role: report.ssss.role };
  };
  const runApp = async name => {
    const file = projectCommand(cwd, name);
    if (!file) return { code: 1, reason: 'invalid-current-repo-command', output: '' };
    const invoke = `import { pathToFileURL } from 'node:url'; const file = process.argv[1]; const name = process.argv[2]; const handler = await import(pathToFileURL(file)); if (typeof handler.run === 'function') await handler.run([process.execPath,file,name,'--json']); else if (typeof handler.default === 'function') await handler.default(['--json']); else throw new Error('Missing command handler');`;
    return run(process.execPath, ['--input-type=module', '-e', invoke, file, name], { cwd });
  };

  if (!ensure) {
    const [
      serverAndDaemon,
      brainResult,
      ssssResult,
      appResult,
      requiredPluginsResult,
      dashboardResult,
      pluginChecksResult,
    ] = await Promise.all([
      (async () => {
        const srv = await probeServer();
        const dmn = local ? await probeDaemon() : remoteDaemon;
        return { srv, dmn };
      })(),
      probeBrain(),
      probeSsss(),
      (async () => {
        if (!appCheck) return report.app;
        if (!projectCommand(cwd, appCheck)) return { status: 'not-configured', reason: 'check-not-current-repo-command' };
        return appVerdict(await runApp(appCheck));
      })(),
      (async () => {
        const { inspectRequiredPlugins } = await import('./required-plugins.mjs');
        return inspectRequiredPlugins(brainDir);
      })(),
      (dashboardCheck ?? defaultDashboardCheck)(),
      (pluginChecks ?? (async () => {
        const { runPluginStartupChecks } = await import('./plugin-startup-checks.mjs');
        return runPluginStartupChecks({ cwd });
      }))(),
    ]);
    report.server = serverAndDaemon.srv;
    report.daemon = serverAndDaemon.dmn;
    report.brain = brainResult;
    report.ssss = ssssResult;
    report.app = appResult;
    report.required_plugins = requiredPluginsResult;
    report.dashboard = dashboardResult;
    report.plugin_checks = pluginChecksResult;
  } else {
    report.server = await probeServer();
    report.daemon = local ? await probeDaemon() : remoteDaemon;
    const serverIdentity = local ? identity(serverFile, path.join(packageRoot, 'src', 'server', 'index.mjs')) : null;
    if (local && report.server.status === 'offline' && ['not-started', 'stopped'].includes(serverIdentity.status)) {
      const plist = path.join(home, 'Library', 'LaunchAgents', 'com.totalrecall.server.plist');
      if (platform === 'darwin' && fs.existsSync(plist)) {
        let started = await run('launchctl', ['start', 'com.totalrecall.server'], { cwd });
        if (started.code !== 0) started = await run('launchctl', ['load', plist], { cwd });
        actions.push({ component: 'server', action: 'existing-user-service-start', accepted: started.code === 0 && !started.reason });
        if (started.code === 0 && !started.reason) for (let i = 0; i < 10; i++) {
          report.server = await probeServer(); if (report.server.status !== 'offline') break;
          await new Promise(resolve => setTimeout(resolve, 300));
        }
      } else actions.push({ component: 'server', action: 'not-started', reason: 'no-existing-user-service' });
    }
    if (local && report.server.status === 'ready' && report.daemon.source === 'local-pid' && !report.daemon.placement && ['not-started', 'stopped'].includes(report.daemon.status)) {
      // Delegate lifecycle to the existing CLI. Never restart a live/unknown process.
      if (platform === 'linux' && fs.existsSync('/run/systemd/system')) actions.push({ component: 'daemon', action: 'not-started', reason: 'system-service-needs-owning-deploy' });
      else {
        const result = await run(process.execPath, [cliEntry, 'daemon', 'start'], { cwd });
        actions.push({ component: 'daemon', action: 'cli-start', accepted: result.code === 0 && !result.reason });
        for (let i = 0; i < 10; i++) {
          report.daemon = await probeDaemon(); if (report.daemon.status === 'running') break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    }
    report.brain = await probeBrain();
    report.ssss = await probeSsss();
    if (appCheck) {
      if (!projectCommand(cwd, appCheck)) report.app = { status: 'not-configured', reason: 'check-not-current-repo-command' };
      else {
        report.app = appVerdict(await runApp(appCheck));
        if (report.app.status !== 'ready' && appStart && projectCommand(cwd, appStart)) {
          const started = await runApp(appStart);
          actions.push({ component: 'app', action: 'declared-command-start', accepted: started.code === 0 && !started.reason });
          report.app = appVerdict(await runApp(appCheck));
        }
      }
    }
    const { inspectRequiredPlugins } = await import('./required-plugins.mjs');
    report.required_plugins = inspectRequiredPlugins(brainDir);
    // Reported, not part of readiness: a stale dashboard or unfinished work still
    // leaves the runtime usable, but neither may stay invisible.
    report.dashboard = await (dashboardCheck ?? defaultDashboardCheck)();
    report.plugin_checks = await (pluginChecks ?? (async () => {
      const { runPluginStartupChecks } = await import('./plugin-startup-checks.mjs');
      return runPluginStartupChecks({ cwd });
    }))();
  }
  report.shared_ready = report.required_plugins.status === 'ready' && report.server.status === 'ready' && report.brain.status === 'ready' && report.daemon.status === 'running' && daemonRestrictionSatisfied(report.daemon) && report.ssss.status === 'available';
  report.ready_scope = appCheck ? 'shared-and-declared-current-repo-app' : 'shared-runtime-only';
  report.ready = report.shared_ready && (!appCheck || report.app.status === 'ready');
  return report;
}
