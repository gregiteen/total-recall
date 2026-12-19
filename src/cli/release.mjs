/**
 * total-recall release — publish a package, propagate it, and verify every consumer.
 *
 * The missing capability this fills: publishing to npm and verifying that the
 * published artifact actually reached every registered consumer were manual
 * steps outside any TR command. A release that is only on npm is not released,
 * and a release whose consumers were never verified is a claim, not a fact.
 *
 * Usage:
 *   npx total-recall release plan <pkg> [--version X.Y.Z]
 *   npx total-recall release publish <pkg> [--version X.Y.Z] [--otp N]
 *   npx total-recall release propagate [--apply]
 *   npx total-recall release verify <pkg> [--version X.Y.Z]
 *   npx total-recall release all <pkg> [--version X.Y.Z] [--apply] [--otp N]
 *
 * Never publishes without --apply. Never trusts the publish command's own
 * report: verification reads the registry and each consumer's resolved
 * installation independently.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BRAIN_PACKAGES, discoverBrainConsumers, installedBrainPackage, linkedPluginOwners, updateAllBrains } from '../core/brain-updates.mjs';
import { globalBrainDir } from '../core/local-config.mjs';
import { listUpdateRoots, rootsFromEnv } from '../core/package-auto-update.mjs';
import { globalPluginsDir } from '../core/plugin-loader.mjs';

const DEFAULT_PACKAGES = BRAIN_PACKAGES;

/** @param {string[]} args */
export function parseArgs(args) {
  const opts = {
    action: null,
    packages: [],
    version: null,
    apply: false,
    otp: null,
    json: false,
    help: false,
    root: null,
    timeoutMs: 20 * 60 * 1000,
  };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--apply') opts.apply = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--version' && args[i + 1]) opts.version = args[++i];
    else if (a === '--otp' && args[i + 1]) opts.otp = args[++i];
    else if (a === '--root' && args[i + 1]) opts.root = args[++i];
    else if (a === '--timeout' && args[i + 1]) opts.timeoutMs = Number(args[++i]);
    else if (!a.startsWith('-')) positional.push(a);
  }
  opts.action = positional.shift() || null;
  opts.packages = positional;
  return opts;
}

const ACTIONS = ['plan', 'publish', 'propagate', 'verify', 'all'];

function printHelp() {
  console.log(`
  total-recall release — publish, propagate and verify a package release

  Usage:
    total-recall release plan <pkg> [--version X.Y.Z]
    total-recall release publish <pkg> [--version X.Y.Z] [--otp N] --apply
    total-recall release propagate [--apply] [--json]
    total-recall release verify <pkg> [--version X.Y.Z] [--json]
    total-recall release all <pkg> [--version X.Y.Z] [--apply] [--otp N] [--json]

  Actions:
    plan        Resolve the release version and report gate/consumer readiness. No writes.
    publish     Run npm publish with the package's lifecycle checks enabled. Requires --apply.
    propagate   Refresh required defaults and pin published versions across registered consumers (update --all-brains).
    verify      Independently confirm the requested registry version and tarball, each consumer's resolved install,
                and that the server on this host runs the release.
    all         plan → publish → propagate → verify, stopping at the first failure.

  Rules enforced here:
    • Publishing requires --apply; plan/verify never write.
    • Verification never trusts the publish or propagate report: it re-reads the
      npm registry and each consumer's own resolved package.json.
    • A version that is only on npm is reported as incomplete, not as released.

  Options:
    --apply          Perform writes (required for publish/propagate).
    --version X.Y.Z  Expect or assert a specific version (defaults to the source package.json).
    --otp N          npm one-time password, passed through to npm publish.
    --root PATH      Source repo for the package (defaults to $PWD).
    --json           Machine-readable output.
`);
}

/** Read a package's source metadata without assuming a monorepo layout. */
export function readSourcePackage(root, pkg) {
  const candidates = [path.join(root, 'package.json')];
  // A workspace source may live one level down (packages/<dir>/package.json).
  for (const dir of ['packages', 'apps']) {
    const base = path.join(root, dir);
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base)) {
      candidates.push(path.join(base, entry, 'package.json'));
    }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const pkgJson = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (pkgJson.name === pkg) return { file, dir: path.dirname(file), pkgJson };
    } catch {
      /* ignore malformed candidates rather than failing the whole release */
    }
  }
  return null;
}

/** npm registry read. This is the independent source of truth for "published". */
export function publishedVersion(pkg, { exec = spawnSync } = {}) {
  const res = exec('npm', ['view', pkg, 'version', '--prefer-online'], { encoding: 'utf8', timeout: 60000 });
  if (res.status !== 0) return { ok: false, version: null, error: (res.stderr || '').trim() || 'npm view failed' };
  return { ok: true, version: (res.stdout || '').trim(), error: null };
}

/** npm refuses a version that already exists, so this refusal is evidence of a publish, still to confirm on the registry. */
export const alreadyPublishedRefusal = (output = '') => /cannot publish over the previously published version/i.test(output);

/** True once the registry serves this version's tarball. The listing appears minutes before the file does. */
export async function tarballServed(pkg, version, { exec = spawnSync, fetchImpl = globalThis.fetch } = {}) {
  const res = exec('npm', ['view', `${pkg}@${version}`, 'dist.tarball', '--prefer-online'], { encoding: 'utf8', timeout: 60000 });
  const url = (res.stdout || '').trim();
  if (res.status !== 0 || !url) return false;
  try {
    return (await fetchImpl(url, { method: 'HEAD' })).ok;
  } catch {
    return false;
  }
}

/**
 * Wait until a just-published version can be installed: listed as latest, and its tarball served.
 * 3.42.0 took about six minutes and 3.42.1 about eight, its listing four minutes ahead of its tarball.
 */
/** npm has taken 8 and then 23 minutes to serve an accepted publish, so a shorter wait reports failure on a good release. */
export const REGISTRY_WAIT = Object.freeze({ attempts: 120, delayMs: 20000 });

export async function awaitPublished(pkg, version, {
  attempts = REGISTRY_WAIT.attempts, delayMs = REGISTRY_WAIT.delayMs, requireLatest = true,
  exec = spawnSync, sleep, tarball = tarballServed,
} = {}) {
  const pause = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const spec = requireLatest ? pkg : `${pkg}@${version}`;
  let last = null;
  for (let i = 0; i < attempts; i++) {
    const read = publishedVersion(spec, { exec });
    last = read;
    if (read.ok && read.version === version) {
      if (await tarball(pkg, version, { exec })) return { ok: true, version: read.version, attempts: i + 1 };
      last = { ...read, error: `registry lists ${version} but does not serve its tarball` };
    }
    if (i < attempts - 1) await pause(delayMs);
  }
  return { ok: false, version: last?.version ?? null, error: last?.error ?? `registry still reports ${last?.version}`, attempts };
}

/**
 * The registered roots, plus every nested consumer and linked plugin owner under
 * them. This is the set `update --all-brains` installs into, so verify checks what
 * propagate touched instead of only the registered top level.
 */
function fleetRoots(opts = {}) {
  const registered = opts.scanRoots
    || [...listUpdateRoots(opts).map((row) => (typeof row === 'string' ? row : row.root)), ...rootsFromEnv()];
  const present = registered.filter((root) => root && fs.existsSync(root));
  const owners = opts.scanRoots ? [] : linkedPluginOwners(present, opts);
  const nested = discoverBrainConsumers([...present, ...owners], { onError: () => {} }).map((row) => row.root);
  return [...present, ...owners, ...nested];
}

/**
 * Every consumer root TR knows about: the project registry, TR_SYNC_REPOS, and what
 * they contain.
 * Used by verify so it never depends on the propagate step's own bookkeeping.
 */
export function consumerRoots(opts = {}) {
  // Explicit roots are authoritative: passing them means "verify exactly these",
  // which is what makes this callable from tests and from --root. Without them,
  // fall back to the whole registered fleet plus TR_SYNC_REPOS.
  const explicit = (opts.roots || []).filter(Boolean);
  const source = explicit.length ? explicit : fleetRoots(opts);
  const seen = new Set();
  const out = [];
  for (const root of source) {
    if (!root) continue;
    const resolved = path.resolve(root);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/** Read the version a consumer actually resolves for a package (declared + installed). */
export function consumerState(root, pkg, version = null) {
  const declaredFiles = [];
  const pkgFile = path.join(root, 'package.json');
  let declared = null;
  let devOnly = false;
  if (fs.existsSync(pkgFile)) {
    try {
      const j = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      const all = { ...(j.dependencies || {}), ...(j.devDependencies || {}), ...(j.optionalDependencies || {}) };
      declared = all[pkg] ?? null;
      devOnly = Boolean(j.devDependencies?.[pkg]) && !j.dependencies?.[pkg] && !j.optionalDependencies?.[pkg];
      if (declared) declaredFiles.push(pkgFile);
    } catch {
      /* unreadable package.json is reported as unknown, not as satisfied */
    }
  }
  if (!declared) return { root, declared: null, installed: null, satisfied: false, reason: 'not-declared' };

  // Resolve the version a spec pins. Handles plain versions ("0.14.4"),
  // npm: aliases ("npm:@scope/pkg@0.14.4") and ranges. A range is satisfied by
  // the installed version rather than by string equality.
  const spec = String(declared).trim();
  let want = null;
  let range = false;
  if (spec.startsWith('npm:')) {
    const afterAt = spec.slice(4);
    const idx = afterAt.lastIndexOf('@');
    want = idx > 0 ? afterAt.slice(idx + 1) : null;
  } else if (/^[~^]|^[<>]=?|\|\||\s-\s|\*|x$/i.test(spec)) {
    range = true;
  } else {
    want = spec;
  }

  const resolved = installedBrainPackage(root, pkg).file;
  const installedCandidates = [
    path.join(root, 'node_modules', pkg, 'package.json'),
    // A nested consumer resolves through its parent's node_modules.
    ...(resolved ? [resolved] : []),
    // npm: aliases install under the alias directory, which is what .bin shims run.
    ...aliasDirs(root, pkg),
  ];
  let installed = null;
  for (const file of installedCandidates) {
    if (!fs.existsSync(file)) continue;
    try {
      installed = JSON.parse(fs.readFileSync(file, 'utf8')).version ?? null;
      if (installed) break;
    } catch {
      /* keep looking */
    }
  }
  // A checkout with no copy of a dev dependency runs under the shared install. Nothing there is stale.
  if (!installed && devOnly) {
    return { root, declared, want, range, installed: null, satisfied: true, pinBehind: false, devNotInstalled: true, reason: 'dev-not-installed' };
  }
  // What a consumer runs is what counts, and the version named is the question. A pin can lag on
  // purpose, because `update` installs plugin copies with --no-save. Comparing against the pin
  // would fail those and pass a consumer whose pin and install both lag.
  const expected = version || want;
  // A checkout with no installed tree runs nothing, and `update` updates only its pin there.
  // The pin is the whole answer: it either names the release or it lags.
  if (!installed && want && !resolved && !fs.existsSync(path.join(root, 'node_modules'))) {
    const pinned = Boolean(expected && want === expected);
    return { root, declared, want, range, installed: null, satisfied: pinned, pinBehind: false, pinOnly: pinned, reason: pinned ? 'pin-only' : 'pin-behind-not-installed' };
  }
  const satisfied = Boolean(expected && installed === expected);
  return {
    root,
    declared,
    want,
    range,
    installed,
    satisfied,
    pinBehind: Boolean(satisfied && want && want !== installed),
    reason: !installed ? 'not-installed' : satisfied ? 'ok' : 'installed-mismatch',
  };
}

/** Alias install dirs for a package, e.g. @ssss/cli -> node_modules/@ssss/cli. */
function aliasDirs(root, pkg) {
  const dirs = [];
  const nm = path.join(root, 'node_modules');
  if (!fs.existsSync(nm)) return dirs;
  // Known alias pair for the SSSS CLI: the alias dir is what .bin/ssss executes.
  if (pkg === '@gregiteen/ssss-cli') {
    dirs.push(path.join(nm, '@ssss', 'cli', 'package.json'));
  }
  return dirs;
}

export function verifyConsumers(pkg, version, opts = {}) {
  const roots = consumerRoots(opts);
  const states = roots.map((root) => consumerState(root, pkg, version));
  const relevant = states.filter((s) => s.declared);
  const failing = relevant.filter((s) => !s.satisfied);
  return {
    pkg,
    version,
    roots_considered: roots.length,
    consumers: relevant.length,
    failing: failing.length,
    failures: failing.map((s) => ({ root: s.root, declared: s.declared, installed: s.installed, reason: s.reason })),
    pin_behind: relevant.filter((s) => s.pinBehind).map((s) => ({ root: s.root, declared: s.declared, installed: s.installed })),
    dev_not_installed: relevant.filter((s) => s.devNotInstalled).map((s) => s.root),
    pin_only: relevant.filter((s) => s.pinOnly).map((s) => s.root),
  };
}

/**
 * What the server on this host runs. Files moving does not replace a running process, so a
 * release is not verified here until the process is on it. Packages other than the brain and
 * explicit --root runs have no server to ask about.
 */
export async function verifyRunningServer(pkg, version, { check, explicitRoot = false } = {}) {
  if (pkg !== 'total-recall-brain' || explicitRoot) return { checked: false, ok: true };
  const server = await (check || (async (args) => {
    const [{ runningServerStatus }, { brainDir }] = await Promise.all([import('../core/running-server.mjs'), import('../core/config.mjs')]);
    return runningServerStatus({ brainDir, ...args });
  }))({ latest: version });
  return { checked: true, ok: !['stale', 'down'].includes(server.status), server };
}

/**
 * RFC 6238 TOTP (30s step, 6 digits, SHA1) from a base32 seed. Used to approve a staged npm
 * publish without a human prompt: `npm stage approve <id> --otp <code>` honors --otp headless.
 */
export function totpCode(secret, at = Date.now()) {
  const clean = String(secret || '').replace(/[^A-Z2-7]/gi, '').toUpperCase();
  if (!clean) return null;
  // RFC 4648 base32 -> bytes (not base64: Buffer.from(x, 'base64') would silently misdecode).
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0; const bytes = [];
  for (const ch of clean) { const idx = alphabet.indexOf(ch); if (idx < 0) continue; value = (value << 5) | idx; bits += 5; if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; } }
  const key = Buffer.from(bytes);
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const h = crypto.createHmac('sha1', key).update(buf).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
  return code;
}

/** The npm 2FA TOTP seed from Auth (`npm_totp_secret`), for headless stage approval. */
export async function defaultResolveNpmTotp({ loadSecrets, brainDir, storePath } = {}) {
  try {
    const secretsBrainDir = brainDir || process.env.TR_SECRETS_BRAIN || globalBrainDir;
    let loader = loadSecrets;
    if (!loader) {
      const authPluginStore = storePath || path.join(globalPluginsDir(), 'auth', 'src', 'secrets-store.mjs');
      if (!fs.existsSync(authPluginStore)) return null;
      ({ loadSecrets: loader } = await import(pathToFileURL(authPluginStore).href));
    }
    const secrets = await loader(secretsBrainDir);
    const entry = secrets?.npm_totp_secret || secrets?.NPM_TOTP_SECRET;
    const val = typeof entry === 'string' ? entry : entry?.value;
    if (val && String(val).trim()) return String(val).trim();
  } catch { /* no TOTP seed */ }
  return null;
}

export async function defaultResolveNpmToken({ loadSecrets, brainDir, storePath } = {}) {
  try {
    const secretsBrainDir = brainDir || process.env.TR_SECRETS_BRAIN || globalBrainDir;
    let loader = loadSecrets;
    if (!loader) {
      const authPluginStore = storePath || path.join(globalPluginsDir(), 'auth', 'src', 'secrets-store.mjs');
      if (!fs.existsSync(authPluginStore)) return null;
      ({ loadSecrets: loader } = await import(pathToFileURL(authPluginStore).href));
    }
    const secrets = await loader(secretsBrainDir);
    const entry = secrets?.npm_token || secrets?.NPM_TOKEN;
    const val = typeof entry === 'string' ? entry : entry?.value;
    if (val && String(val).trim()) return String(val).trim();
  } catch {
    /* fall back to existing npm auth */
  }
  return null;
}

function redactSecret(text, secret) {
  if (!secret || !text) return text;
  return text.split(secret).join('[REDACTED]');
}

export async function doPublish(dir, {
  otp,
  exec = spawnSync,
  timeoutMs,
  resolveNpmToken = defaultResolveNpmToken,
  resolveNpmTotp = defaultResolveNpmTotp,
  env = process.env,
} = {}) {
  const args = ['publish', '--ignore-scripts=false'];
  if (otp) args.push('--otp', otp);

  const envToken = (env?.NODE_AUTH_TOKEN || env?.NPM_TOKEN || '').trim() || null;
  const resolved = envToken ? null : await resolveNpmToken();
  const token = typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null;
  const hasAuthToken = Boolean(envToken || token);
  let userconfigPath = null;
  let userconfigDir = null;
  const execOpts = { cwd: dir, encoding: 'utf8', stdio: 'pipe', timeout: timeoutMs };
  if (env !== process.env) execOpts.env = { ...env };

  try {
    if (token) {
      userconfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-npm-auth-'));
      userconfigPath = path.join(userconfigDir, '.npmrc');
      fs.writeFileSync(userconfigPath, `//registry.npmjs.org/:_authToken=${token}\n`, { mode: 0o600 });
      fs.chmodSync(userconfigPath, 0o600);
      execOpts.env = { ...env, NPM_CONFIG_USERCONFIG: userconfigPath };
    }
    const res = exec('npm', args, execOpts);
    const ok = res.status === 0;
    let output = `${res.stdout || ''}${res.stderr || ''}`.trim();
    output = redactSecret(output, token);
    output = redactSecret(output, envToken);
    // Staged publish (npm 12 with a 2FA-restricted/bypass-2FA token): approve it headless with a
    // TOTP code from Auth so a release needs no human click. Without a seed the stage stays for
    // the operator to approve (the caller reports the staged line).
    const stageId = /staged with id ([\w-]+)/.exec(output || '')?.[1];
    if (ok && stageId && !env.TR_NPM_NO_AUTO_APPROVE) {
      const seed = await resolveNpmTotp();
      const code = otp || (seed ? totpCode(seed) : null);
      if (code) {
        const approve = exec('npm', ['stage', 'approve', stageId, '--otp', code], execOpts);
        const approveOutput = `${approve.stdout || ''}${approve.stderr || ''}`.trim();
        output = `${output}\n[stage approve ${stageId}] ${approveOutput || (approve.status === 0 ? 'approved' : 'failed')}`;
      }
    }
    if (!ok && !hasAuthToken && /\b(E401|E404|ENEEDAUTH)\b/i.test(output)) {
      output = `${output}\nHint: npm publish failed without an npm_token in Total Recall Auth or environment (NODE_AUTH_TOKEN/NPM_TOKEN). Store one with: total-recall auth secret set npm_token`;
    }
    return { ok, output };
  } finally {
    if (userconfigPath) {
      try { fs.rmSync(userconfigPath, { force: true }); } catch { /* ignore */ }
    }
    if (userconfigDir) {
      try { fs.rmSync(userconfigDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

async function verifyRelease(entry, { consumerRoot, log, deps }) {
  const { pkg, version } = entry;
  const label = `${pkg}@${version}`;
  const reg = await awaitPublished(pkg, version, {
    ...deps, attempts: 1, delayMs: 0, requireLatest: false,
  });
  entry.registry = reg;
  const consumers = verifyConsumers(pkg, version, {
    roots: consumerRoot ? [consumerRoot] : [],
    scanRoots: deps.scanRoots,
  });
  entry.consumers = consumers;
  if (!reg.ok) return `${label} is not readable from the npm registry (${reg.error}).`;
  if (consumers.consumers === 0) {
    return `${label}: found 0 consumers in ${consumers.roots_considered} root(s), so nothing was verified. Pass --root <repo> to verify a specific consumer or register the consumers.`;
  }
  if (consumers.failing > 0) {
    const first = consumers.failures[0];
    return `${label}: ${consumers.failing}/${consumers.consumers} consumers not satisfied. First: ${first.root} (${first.installed ?? 'not installed'}).`;
  }
  const running = await verifyRunningServer(pkg, version, {
    check: deps.runningServerStatus, explicitRoot: Boolean(consumerRoot),
  });
  entry.running_server = running.server || null;
  if (!running.ok) {
    return `${label}: ${running.server.reason} Replace it with: total-recall deploy release ${version} --adapter-secret <DEPLOY_MESH_REFERENCE>, or restart it on a host that is not production.`;
  }
  if (running.server?.status === 'current') log(`  ✓ the server on this host runs ${version}`);
  else if (running.server?.status === 'unknown') log(`    The server on this host could not be read: ${running.server.reason}`);
  log(`  ✓ ${label} verified: registry + ${consumers.consumers}/${consumers.consumers} consumers`);
  if (consumers.pin_behind.length) log(`    ${consumers.pin_behind.length} run it with an older pin in package.json, such as ${consumers.pin_behind[0].root}`);
  if (consumers.dev_not_installed.length) log(`    ${consumers.dev_not_installed.length} keep no dev copy of it and run under the shared install`);
  if (consumers.pin_only.length) log(`    ${consumers.pin_only.length} have nothing installed and pin the release, such as ${consumers.pin_only[0]}`);
  return null;
}

/**
 * @param {string[]} argv full process argv (bin convention)
 */
export async function run(argv = process.argv, deps = {}) {
  const opts = parseArgs(argv.slice(3));
  const exec = deps.exec || spawnSync;
  const log = opts.json ? () => {} : (...a) => console.log(...a);
  const emit = (obj) => { if (opts.json) console.log(JSON.stringify(obj, null, 2)); };

  if (opts.help || !opts.action) {
    printHelp();
    if (!opts.action && !opts.help) process.exitCode = 1;
    return;
  }
  if (!ACTIONS.includes(opts.action)) {
    console.error(`Unknown release action: ${opts.action}. Expected one of: ${ACTIONS.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  const report = { action: opts.action, packages: {}, ok: false, steps: [] };
  const fail = (message) => {
    report.error = message;
    report.ok = false;
    if (opts.json) emit(report); else console.error(`\n  ✗ ${message}\n`);
    process.exitCode = 1;
  };

  // propagate and verify act on the whole fleet and need no package argument.
  if (opts.action === 'propagate') {
    const dryRun = !opts.apply;
    log(`\n  Propagating ${DEFAULT_PACKAGES.join(' + ')} across every registered consumer${dryRun ? ' (plan)' : ''}...`);
    const summary = await (deps.updateAllBrains || updateAllBrains)({ dryRun, force: !dryRun, skipThrottle: !dryRun,
      ensureDefaults: true, brainDir: path.dirname(globalPluginsDir()) });
    report.steps.push({ step: 'propagate', dryRun, summary });
    report.ok = (summary.failed || 0) === 0;
    if (!report.ok) process.exitCode = 1;
    if (opts.json) { emit(report); return; }
    log(`\n  roots: ${summary.root_count ?? '—'}  consumers: ${summary.consumer_count ?? '—'}  failed: ${summary.failed ?? 0}`);
    if (dryRun) log('  Run with --apply to install.\n');
    return;
  }

  const packages = opts.packages.length ? opts.packages : DEFAULT_PACKAGES;
  if (!packages.length) return fail('No package given.');

  for (const pkg of packages) {
    const root = opts.root || process.cwd();
    const source = readSourcePackage(root, pkg);
    const entry = { pkg, root, source: source?.file ?? null };
    report.packages[pkg] = entry;

    if (opts.action === 'verify') {
      const version = opts.version || source?.pkgJson?.version;
      if (!version) return fail(`${pkg}: no --version and no source package.json found under ${root}`);
      entry.version = version;
      const error = await verifyRelease(entry, { consumerRoot: opts.root, log, deps });
      if (error) return fail(error);
      continue;
    }

    if (!source) return fail(`${pkg}: source package.json not found under ${root}. Pass --root <repo>.`);
    const version = opts.version || source.pkgJson.version;
    entry.version = version;
    if (opts.version && source.pkgJson.version !== opts.version) {
      return fail(`${pkg}: source is ${source.pkgJson.version} but --version ${opts.version} was requested. Bump the source first.`);
    }

    if (opts.action === 'plan') {
      const reg = publishedVersion(pkg, { exec });
      entry.registry = reg;
      entry.gates = source.pkgJson.scripts?.prepublishOnly ? 'present' : 'absent';
      entry.alreadyPublished = reg.ok && reg.version === version;
      log(`  ${pkg}: source ${version}, registry ${reg.version ?? '—'}${entry.alreadyPublished ? ' (already published)' : ''}, prepublish gate ${entry.gates}`);
      continue;
    }

    if (opts.action === 'publish' || opts.action === 'all') {
      const reg = publishedVersion(pkg, { exec });
      entry.registry_before = reg;
      if (reg.ok && reg.version === version) {
        log(`  · ${pkg}@${version} already published — skipping publish`);
        entry.published = 'already';
      } else {
        if (!opts.apply) return fail(`publish requires --apply (would publish ${pkg}@${version}).`);
        const pub = await doPublish(source.dir, {
          exec,
          otp: opts.otp,
          timeoutMs: opts.timeoutMs,
          ...(deps.resolveNpmToken ? { resolveNpmToken: deps.resolveNpmToken } : {}),
          ...(deps.resolveNpmTotp ? { resolveNpmTotp: deps.resolveNpmTotp } : {}),
          ...(deps.env ? { env: deps.env } : {}),
        });
        entry.gate = pub.ok ? 'passed' : 'unverified';
        report.steps.push({ step: 'prepublish', pkg, ok: pub.ok, skipped: !source.pkgJson.scripts?.prepublishOnly });
        entry.publish_output = pub.output;
        if (!pub.ok && !alreadyPublishedRefusal(pub.output)) return fail(`${pkg}: npm publish failed.\n${pub.output}`);
        // npm 12 staged publishing: a 2FA-restricted token stages the version and returns ok; the
        // version appears on the registry only after the maintainer approves the stage (2FA).
        // Say so, with the exact command, instead of looking hung in the registry wait.
        const stage = /staged with id ([\w-]+)/.exec(pub.output || '');
        if (stage || /\(staged\)/.test(pub.output || '')) {
          log(`  ⏳ ${pkg}@${version} is STAGED on npm${stage ? ` (stage id ${stage[1]})` : ''}.`);
          log(`     Approve it with: npm stage approve ${stage ? stage[1] : '<stage-id>'}   (needs the maintainer 2FA; then the registry wait continues here)`);
        }
        const confirmed = await (deps.awaitPublished || awaitPublished)(pkg, version, deps);
        entry.registry_after = confirmed;
        if (!confirmed.ok) return fail(`${pkg}@${version} published but the registry still reports ${confirmed.version}. Treat as NOT released.`);
        entry.published = 'yes';
        log(`  ✓ ${pkg}@${version} published and confirmed on the registry`);
      }
      if (opts.action === 'publish') continue;
    }

    if (opts.action === 'all') {
      const dryRun = !opts.apply;
      const summary = await (deps.updateAllBrains || updateAllBrains)({ dryRun, force: !dryRun, skipThrottle: !dryRun,
      ensureDefaults: true, brainDir: path.dirname(globalPluginsDir()) });
      report.steps.push({ step: 'propagate', pkg, summary });
      if ((summary.failed || 0) > 0) return fail(`${pkg}: propagation reported ${summary.failed} failure(s).`);
      const error = await verifyRelease(entry, { log, deps });
      if (error) return fail(error);
    }
  }

  report.ok = true;
  if (opts.json) emit(report);
  else if (opts.action === 'plan') log('\n  Plan only — nothing published or changed.\n');
  else log('');
}
