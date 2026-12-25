/**
 * Route code-quality gate runs as jobs to an open mesh machine or Cloudroom.
 *
 * The default run stays local. `--route auto|mesh|cloudroom` (or a saved
 * `route`/`cloudroom` policy) picks a target instead:
 *
 *   cloudroom  an isolated Cloudroom worker container on any node whose
 *              Cloudroom Core is ready (requires the prepared image and scope)
 *   mesh       a verified source snapshot plus a detached mesh job on any
 *              online node with recorded access and an installed Total Recall CLI
 *   auto       Cloudroom when a prepared image is configured, else any open
 *              mesh machine, else local only when local fallback is explicit
 *
 * A routed job never silently claims a local result: if no target can be
 * selected the run fails closed unless `localFallback: true` is explicit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { trJson, trCommand } from '../core/fleet-io.mjs';
import { normalizeTier } from '../core/tier.mjs';
import { stateDir } from '../core/state.mjs';
import snapshot from './snapshot.mjs';
import { runCloudroom } from './cloudroom-run.mjs';

export const ROUTE_MODES = ['auto', 'mesh', 'cloudroom', 'local'];
const nodePattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/;
const CONFIG_REL = path.join('.agent', 'skills', 'code-quality', 'config.json');
const CQ_JOB_DEST_RE = /^~\/tr-checks\/cq-job-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function readPinnedLeaderHosts() {
  try {
    const agentDir = process.env.AGENT_DIR || path.join(os.homedir(), '.agent');
    const file = path.join(agentDir, 'skills', 'total-recall', 'config', 'leader.json');
    if (!fs.existsSync(file)) return new Set();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Set([data?.host, data?.ip, data?.hostname].filter(Boolean).map(v => String(v).toLowerCase()));
  } catch {
    return new Set();
  }
}

function isProductionTarget(peer, leaderHosts = readPinnedLeaderHosts()) {
  if (!peer) return false;
  const labels = Array.isArray(peer.labels) ? peer.labels.map(l => String(l).toLowerCase()) : [];
  const role = String(peer.role || '').toLowerCase();
  if (labels.includes('production') || labels.includes('droplet') || labels.includes('leader') || role === 'production' || role === 'leader') return true;
  const candidates = [peer.ip, peer.name, peer.hostname].filter(Boolean).map(v => String(v).toLowerCase());
  return candidates.some(v => v === 'cloud.mesh' || v.startsWith('cloud.') || leaderHosts.has(v));
}

function isLaptopTarget(peer) {
  if (!peer) return false;
  const labels = Array.isArray(peer.labels) ? peer.labels.map(l => String(l).toLowerCase()) : [];
  const role = String(peer.role || '').toLowerCase();
  if (labels.some(l => l === 'laptop' || l === 'workstation' || l === 'no-compute' || l === 'no-ci' || l === 'no-heavy-compute')) return true;
  if (role === 'laptop' || role === 'workstation') return true;
  const candidates = [peer.name, peer.hostname].filter(Boolean).map(v => String(v).toLowerCase());
  return candidates.some(v => /\bmacbook\b|\bchromebook\b|\bthinkpad\b/.test(v) || v.includes('macbook-pro') || v.includes('macbook-air'));
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

/** Parse the flags of `code-quality run --route …`. Unknown or repeated flags fail. */
export function parseRouteArgs(args) {
  const result = { tier: 'fast', route: undefined, node: undefined, image: undefined, repo: undefined, only: undefined,
    includePaths: [], excludePaths: [], json: args.includes('--json'), wait: undefined };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--json' || flag === '--no-global-lock') continue;
    const keys = { '--tier': 'tier', '--route': 'route', '--node': 'node', '--image': 'image', '--repo': 'repo', '--only': 'only',
      '--include-path': 'includePaths', '--exclude-path': 'excludePaths', '--wait': 'wait' };
    const key = Object.hasOwn(keys, flag) ? keys[flag] : null;
    if (!key) throw new Error('Invalid routed run option: ' + flag);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(flag + ' requires a value');
    if (Array.isArray(result[key])) { result[key].push(value); continue; }
    if (seen.has(flag)) throw new Error('Duplicate option ' + flag);
    seen.add(flag);
    result[key] = key === 'wait' ? Number(value) : value;
  }
  result.tier = normalizeTier(result.tier);
  if (!result.tier) throw new Error('Invalid --tier');
  if (result.route !== undefined && !ROUTE_MODES.includes(result.route)) {
    throw new Error(`Invalid --route ${result.route} (expected: ${ROUTE_MODES.join('|')})`);
  }
  if (result.node !== undefined && !nodePattern.test(result.node)) throw new Error('Invalid --node');
  if (result.only !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(result.only)) throw new Error('Invalid --only');
  if (result.image !== undefined && !/^sha256:[a-f0-9]{64}$/.test(result.image)) {
    throw new Error('--image must be an exact sha256:<digest>');
  }
  if (result.wait === undefined) result.wait = result.tier === 'full' ? 3600 : 600;
  if (!Number.isInteger(result.wait) || result.wait < 1 || result.wait > 5400) {
    throw new Error('--wait must be a whole number of seconds between 1 and 5400');
  }
  return result;
}

function defaultReadConfig(root) {
  const file = path.join(stateDir(root), 'config.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Saved policy from the repo config, without inventing an implicit fallback. */
export function readRoutePolicy(root, { readConfig = defaultReadConfig } = {}) {
  const config = readConfig(root);
  if (!config) return {};
  const route = config.route ?? null;
  if (route !== null && (typeof route !== 'object' || Array.isArray(route))) {
    throw new Error('Invalid route policy');
  }
  const allowed = ['mode', 'localFallback', 'includePaths', 'excludePaths', 'waitSeconds'];
  if (route && Object.keys(route).some(k => !allowed.includes(k))) throw new Error('Invalid route policy');
  if (route?.mode !== undefined && !ROUTE_MODES.includes(route.mode)) throw new Error('Invalid route mode');
  if (route?.localFallback !== undefined && typeof route.localFallback !== 'boolean') {
    throw new Error('route.localFallback must be a boolean');
  }
  return { route, cloudroom: config.cloudroom ?? null };
}

/** Online, non-self mesh peers (the vault-only placeholder and offline nodes are excluded). */
export function openPeers(nodes) {
  return (Array.isArray(nodes) ? nodes : [])
    .filter(node => node && node.online === true && node.self !== true && node.vault_only !== true)
    .map(node => ({
      name: node.os_hostname || node.title || node.hostname || node.ip,
      hostname: node.hostname || null,
      ip: node.ip || null,
      os: node.os || null,
      role: node.role || null,
      labels: Array.isArray(node.labels) ? node.labels : [],
    }))
    .filter(node => typeof node.name === 'string' && node.name.length > 0);
}

/**
 * Order targets for a route. Pure: takes node/access/cloudroom evidence and
 * returns the candidates in the order they should be tried.
 *
 * `accesses` maps peer name -> resolved access record ({user, host}).
 * `cloudroomReady` maps peer name -> boolean (Cloudroom Core ready on that node).
 */
export function selectRouteTargets({ route = 'auto', peers = [], accesses = {},
  cloudroom = null, cloudroomReady = {}, node = null } = {}) {
  const ordered = [];
  const usable = peer => !node || peer.name === node || peer.ip === node;
  const selected = peers.filter(usable);
  if (route === 'cloudroom' && !(cloudroom && cloudroom.image)) {
    throw new Error('Cloudroom route requires a prepared image (config.cloudroom.image or --image)');
  }
  if ((route === 'cloudroom' || route === 'auto') && cloudroom && cloudroom.image) {
    for (const peer of selected) {
      if (cloudroomReady[peer.name] !== true) continue;
      if (!accesses[peer.name]?.user || !accesses[peer.name]?.host) continue;
      ordered.push({ kind: 'cloudroom', node: peer.name, reason: 'cloudroom-core-ready' });
    }
  }
  if (route === 'mesh' || route === 'auto') {
    for (const peer of selected) {
      if (isProductionTarget(peer)) continue;
      if (!node && isLaptopTarget(peer)) continue;
      const access = accesses[peer.name];
      if (!access?.user || !access?.host) continue;
      ordered.push({ kind: 'mesh', node: peer.name, reason: 'mesh-access' });
    }
  }
  if (route === 'local') ordered.push({ kind: 'local', node: os.hostname(), reason: 'explicit-local' });
  return ordered;
}

/** Resolve recorded mesh access for each peer; an unrecorded login is not a target. */
export async function resolveAccesses(peers, { tr = trJson } = {}) {
  const accesses = {};
  for (const peer of peers) {
    const result = await tr(['mesh', 'access', peer.name, '--json'], { timeout: 20_000 });
    const data = result.data;
    if (result.exitCode === 0 && data?.user && data?.host) {
      accesses[peer.name] = { user: data.user, host: data.host, port: Number(data.port || 22) };
    }
  }
  return accesses;
}

/** Ask each peer whether its installed Total Recall CLI carries the gate runner and Cloudroom. */
export async function probePeers(peers, { tr = trJson } = {}) {
  const probes = {};
  for (const peer of peers) {
    const probe = await tr(['mesh', 'exec', peer.name, '--timeout', '25', '--json',
      'command -v total-recall >/dev/null 2>&1 && total-recall --version 2>/dev/null; echo ---; total-recall cloudroom status 2>/dev/null'],
    { timeout: 40_000 });
    const out = String(probe.data?.stdout || '');
    const [cliPart, cloudPart = ''] = out.split('---');
    probes[peer.name] = { cli: /total-recall v\d+/.test(cliPart), cloudroom: /ready:\s*true/.test(cloudPart) };
  }
  return probes;
}

/**
 * Execute one routed run. Returns an evidence object, like the Cloudroom run.
 * `deps` makes the transport injectable for tests.
 */
export async function routeRun(args, {
  tr = trJson, trRaw = trCommand, snapshotFn = snapshot, runCloudroomFn = runCloudroom,
  readConfig = defaultReadConfig, probe = probePeers, access = resolveAccesses, now = Date.now,
  cwd = process.cwd(), sourceRootsFn = sourceRoots,
} = {}) {
  const options = parseRouteArgs(args);
  const root = fs.realpathSync(options.repo ? path.resolve(cwd, options.repo) : cwd);
  if (stateDir(root) !== path.join(root, path.dirname(CONFIG_REL))) {
    throw new Error('Routed execution requires repository-owned gate state');
  }
  const configBytes = fs.readFileSync(path.join(root, CONFIG_REL));
  const configDigest = hash(configBytes);
  const policy = readRoutePolicy(root, { readConfig });
  const route = options.route ?? policy.route?.mode ?? (policy.cloudroom ? 'cloudroom' : 'local');
  const localFallback = policy.route?.localFallback === true;
  const image = options.image ?? policy.cloudroom?.image ?? null;
  const includePaths = options.includePaths.length ? options.includePaths : (policy.route?.includePaths ?? policy.cloudroom?.includePaths ?? []);
  const excludePaths = options.excludePaths.length ? options.excludePaths : (policy.route?.excludePaths ?? policy.cloudroom?.excludePaths ?? []);
  const evidence = { schema: 1, route, repoRoot: root, tier: options.tier, configDigest,
    backend: null, node: null, startedAt: new Date(now()).toISOString(), attempts: [] };
  const finish = extra => ({ ...evidence, ...extra, finishedAt: new Date(now()).toISOString() });

  if (route === 'local') {
    evidence.backend = 'local';
    evidence.node = os.hostname();
    return finish({ ok: true, fallback: false, local: true, repo: root, args: ['--tier', options.tier] });
  }

  const nodesResult = await tr(['mesh', 'nodes', '--json'], { timeout: 30_000 });
  const peers = openPeers(nodesResult.data?.nodes);
  const accesses = await access(peers, { tr });
  const probes = await probe(peers, { tr });
  const cloudroomReady = {};
  for (const peer of peers) if (probes[peer.name]?.cloudroom === true) cloudroomReady[peer.name] = true;

  let targets = selectRouteTargets({ route, peers, accesses, cloudroom: image ? { image } : null, cloudroomReady, node: options.node });
  targets = targets.filter(target => target.kind !== 'mesh' || probes[target.node]?.cli !== false);

  if (!targets.length && localFallback) {
    evidence.backend = 'local';
    evidence.node = os.hostname();
    evidence.attempts.push({ kind: 'local', ok: true, reason: 'local-fallback' });
    return finish({ ok: true, fallback: true, local: true, repo: root, args: ['--tier', options.tier] });
  }
  if (!targets.length) {
    throw new Error(`No open machine or Cloudroom target is available for the ${route} route; refusing local fallback`);
  }

  for (const target of targets) {
    if (target.kind === 'cloudroom') {
      const argsForCloudroom = ['--tier', options.tier, '--backend', 'cloudroom', '--node', target.node,
        '--image', image, ...includePaths.flatMap(p => ['--include-path', p]), ...excludePaths.flatMap(p => ['--exclude-path', p])];
      try {
        const result = await runCloudroomFn(argsForCloudroom);
        evidence.attempts.push({ kind: 'cloudroom', node: target.node, ok: result?.ok === true, runId: result?.runId });
        if (result?.ok === true) {
          const receipt = finish({ backend: 'cloudroom', node: target.node, ok: true, result });
          // Bring the worker's own report home so `code-quality report` shows the
          // Cloudroom result, exactly as the mesh route does.
          const workerReport = result.worker?.report;
          if (workerReport) {
            await importRemoteReport(root, { report: workerReport, text: result.diagnostics ?? '' },
              { node: target.node, jobId: result.runId ?? 'cloudroom' });
          }
          writeRouteReceipt(root, result.runId ?? 'cloudroom', receipt);
          return receipt;
        }
      } catch (error) {
        evidence.attempts.push({ kind: 'cloudroom', node: target.node, ok: false, error: error.message });
      }
      continue;
    }
    if (target.kind === 'mesh') {
      let dest = null;
      try {
        const attempt = await runMeshJob({ root, node: target.node, tier: options.tier, only: options.only, wait: options.wait, configDigest, tr, trRaw, snapshotFn, sourceRootsFn });
        dest = attempt.result?.dest ?? null;
        evidence.attempts.push({ kind: 'mesh', node: target.node, ...attempt.summary });
        if (attempt.ok) {
          const remoteReport = await fetchRemoteReport({ node: target.node, dest, trRaw });
          const receipt = finish({ backend: 'mesh', node: target.node, ok: true, result: { ...attempt.result, remoteReport: remoteReport?.summary ?? null } });
          if (remoteReport?.report) {
            await importRemoteReport(root, remoteReport, { node: target.node, jobId: attempt.result.jobId });
          }
          writeRouteReceipt(root, attempt.result.jobId, receipt);
          return receipt;
        }
      } catch (error) {
        evidence.attempts.push({ kind: 'mesh', node: target.node, ok: false, error: error.message });
      } finally {
        if (dest) await cleanupRemoteJobDir({ node: target.node, dest, trRaw });
      }
    }
  }
  return finish({ ok: false, error: 'Every routed target failed', exitCode: 2 });
}

/** Persist a routed-run receipt beside the other private gate receipts (0600, never public). */
export function writeRouteReceipt(root, jobId, evidence) {
  try {
    const reports = path.join(stateDir(root), 'reports');
    fs.mkdirSync(reports, { recursive: true, mode: 0o700 });
    const file = path.join(reports, `route-${jobId}.json`);
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    return file;
  } catch { return null; }
}

/** Top-level tracked roots of the repository, the reviewed scope for a mesh snapshot. */
export function sourceRoots(root, { run = spawnSync, lstatSync = fs.lstatSync } = {}) {
  const result = run('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error('Mesh route needs a readable git repository');
  const roots = new Set();
  for (const rel of String(result.stdout || '').split('\0').filter(Boolean)) {
    if (rel.split('/').includes('node_modules')) continue;
    const first = rel.split('/')[0];
    if (!/^[A-Za-z0-9._-]+$/.test(first) || first === '.' || first === '..') continue;
    // --omit-env drops env files, so an env-only root would fail scope validation.
    if (/^\.env(\.|$)/.test(first) || first === 'tr.env' || first === 'secrets.enc') continue;
    // Snapshot rejects symlink-only include paths, so skip top-level symlinks.
    try {
      if (lstatSync(path.join(root, first)).isSymbolicLink()) continue;
    } catch {}
    roots.add(first);
  }
  if (!roots.size) throw new Error('Mesh route found no tracked source');
  return [...roots].sort();
}

/** Private pattern files named by the repo gate config; they never travel in the public source snapshot. */
export function patternFiles(root) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, CONFIG_REL), 'utf8'));
    const files = new Set();
    for (const check of config.checks ?? []) {
      for (const pattern of check.patterns ?? []) {
        if (typeof pattern.patternFile === 'string' && pattern.patternFile) files.add(pattern.patternFile);
      }
    }
    return [...files].filter(rel => !path.isAbsolute(rel) && !rel.split('/').includes('..'));
  } catch { return []; }
}

/** Run a detached mesh job: source snapshot -> install -> the gate on the peer. */
export async function runMeshJob({ root, node, tier, only = null, wait = 540, configDigest, tr = trJson, trRaw = trCommand, snapshotFn = snapshot, sourceRootsFn = sourceRoots }) {
  const name = `cq-job-${randomUUID()}`;
  const roots = sourceRootsFn(root);
  const scoped = roots.flatMap(rootPath => ['--include-path', rootPath]);
  const source = snapshotFn(['--node', node, '--name', name, '--source-only', '--omit-env', ...scoped], { root });
  if (!source.verified || source.name !== name) throw new Error('Mesh job source snapshot not verified');
  const dest = `$HOME/tr-checks/${name}`;
  // The source snapshot is a public inventory; private gate pattern files are sent separately with 0600.
  for (const rel of patternFiles(root)) {
    const local = path.join(root, rel);
    if (!fs.existsSync(local)) continue;
    const put = await trRaw(['mesh', 'file', 'put', node, local, `~/tr-checks/${name}/${rel}`, '--mode', '600'], { timeout: 60_000 });
    if (put.exitCode !== 0) throw new Error(`Private gate pattern file transfer failed: ${rel}`);
  }
  const remote = [
    `cd ${dest}`,
    'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile >.cq-install.log 2>&1 || { tail -n 20 .cq-install.log; echo "CQ-JOB-INSTALL-FAILED"; exit 2; }; elif [ -f package-lock.json ]; then npm ci --include=dev --no-audit --no-fund >.cq-install.log 2>&1 || { tail -n 20 .cq-install.log; echo "CQ-JOB-INSTALL-FAILED"; exit 2; }; elif [ -f package.json ]; then npm install --include=dev --no-audit --no-fund >.cq-install.log 2>&1 || { tail -n 20 .cq-install.log; echo "CQ-JOB-INSTALL-FAILED"; exit 2; }; fi',
    'rm -f .cq-install.log',
    'runner="$(dirname "$(dirname "$(readlink -f "$(command -v total-recall)")")")"/scaffold/.agent/skills/total-recall/plugins/code-quality/core/check.mjs',
    'test -f "$runner" || { echo "CQ-JOB-NO-RUNNER"; exit 2; }',
    `node "$runner" --tier ${tier}${only ? ` --only ${only}` : ''} --repo "$PWD" >&2`,
    'rc=$?',
    'echo "CQ-JOB-EXIT=$rc"',
    'exit $rc',
  ].join('; ');
  const started = await trRaw(['mesh', 'exec', node, '--detach', remote], { timeout: 60_000 });
  const jobId = String(started.stdout || '').trim().split(/\s+/).find(value => /^\d{14}-[a-f0-9]{8}$/.test(value));
  if (!jobId) throw new Error('Mesh job did not return a job id');
  let state = null;
  const deadline = Date.now() + wait * 1000;
  while (Date.now() < deadline) {
    const status = await tr(['mesh', 'job', node, jobId, '--wait', '20', '--json'], { timeout: 60_000 });
    state = status.data;
    if (state?.state === 'done' || state?.state === 'failed' || state?.state === 'cancelled') break;
  }
  const ok = state?.state === 'done' && state?.exit_code === 0;
  const logTail = String(state?.log_tail ?? '');
  return { ok, result: { jobId, dest: `~/tr-checks/${name}`, state: state?.state ?? 'unknown', exitCode: state?.exit_code ?? null, logTail },
    summary: { jobId, ok, state: state?.state ?? 'unknown', exitCode: state?.exit_code ?? null,
      ...(!ok && logTail ? { logTail: logTail.split('\n').slice(-20).join('\n') } : {}) } };
}

/** Remove the exact temporary cq-job-<uuid> directory left on the peer after a routed gate run. */
export async function cleanupRemoteJobDir({ node, dest, trRaw = trCommand }) {
  if (!dest || !CQ_JOB_DEST_RE.test(dest)) return { ok: false, skipped: true };
  try {
    const res = await trRaw(['mesh', 'exec', node, '--timeout', '30', '--json', `rm -rf "${dest.replace(/^~/, '$HOME')}"`], { timeout: 45_000 });
    return { ok: res.exitCode === 0, dest };
  } catch (error) {
    return { ok: false, dest, error: error.message };
  }
}

/** Read the remote gate report left by the mesh job. */
export async function fetchRemoteReport({ node, dest, trRaw = trCommand }) {
  if (!dest) return null;
  const read = async file => {
    const r = await trRaw(['mesh', 'exec', node, '--timeout', '30', '--json', `cat ${dest}/.agent/skills/code-quality/reports/${file}`], { timeout: 45_000 });
    if (r.exitCode !== 0) return null;
    try { return JSON.parse(String(r.stdout || '')).stdout || ''; } catch { return String(r.stdout || ''); }
  };
  const json = await read('latest.json');
  const text = await read('latest.txt');
  if (!json) return null;
  try {
    const report = JSON.parse(json);
    return { report, text: text || '',
      summary: { runId: report.runId ?? null, tier: report.tier ?? null, cleanSource: report.cleanSource ?? false,
        totalFindings: report.totalFindings ?? 0, exitCode: report.checks?.every(c => c.ok) ? 0 : 1 } };
  } catch { return null; }
}

/** Bring the routed result home so `code-quality report` shows it, and record the run receipt. */
export async function importRemoteReport(root, remoteReport, { node, jobId }) {
  try {
    const dir = path.join(stateDir(root), 'reports');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The remote runner reports the snapshot path it ran in (for example
    // /root/tr-checks/cq-job-…). Rewrite that to this checkout so the local
    // report reader can verify the repository root and freshness.
    const report = { ...remoteReport.report, repoRoot: root, routed: { node, jobId } };
    fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    if (typeof remoteReport.text === 'string' && remoteReport.text) fs.writeFileSync(path.join(dir, 'latest.txt'), remoteReport.text, { mode: 0o600 });
    const receipt = { runId: report.runId ?? jobId, startedAt: report.startedAt ?? null, finishedAt: report.finishedAt ?? null,
      revision: report.gitHead ?? null, tier: report.tier ?? null, host: node, exitCode: report.checks?.every(c => c.ok) ? 0 : 1,
      configuration: report.configDigest ?? null, cleanSource: report.cleanSource === true,
      ran: report.checks?.length ?? 0, skipped: report.skippedChecks?.length ?? 0, blocking: report.totalFindings ?? 0,
      failedGates: (report.checks ?? []).filter(c => !c.ok).map(c => c.id),
      stoppedGates: [], routedJob: jobId };
    const { gateRunStore } = await import('../core/fleet-io.mjs');
    const store = await gateRunStore(dir);
    await store.append(receipt, { idempotencyKey: receipt.runId });
    return receipt;
  } catch { return null; }
}
