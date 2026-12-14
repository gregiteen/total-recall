/** Restore a repository's locked dependencies before edit or test work. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { spawn } from 'node:child_process';
import { pnpmLaunchSpec } from './pnpm-launcher.mjs';
import { fileURLToPath } from 'node:url';
import { brainUpdateLockPath, acquireBrainUpdateLock } from './brain-update-lock.mjs';
import { updateDiskPressure } from './update-disk-pressure.mjs';
import { dependencyStorageEnv, dependencyStoragePnpmArgs, dependencyStorageStatus, dependencyStorageMutationOwner, assertDependencyStoreIdle } from './dependency-storage.mjs';
import { prepareNpmStage, publishNpmStage } from './staged-npm-dependencies.mjs';
import { sourceRuntimeLeasesActive } from './source-runtime-guard.mjs';
import { markNpmInstallerComplete, recoverAbandonedNpmStages } from './npm-stage-recovery.mjs';

export const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
const MARKER = '.total-recall-install.json';
const LOCKFILES = [
  ['npm', 'npm-shrinkwrap.json'], ['npm', 'package-lock.json'],
  ['pnpm', 'pnpm-lock.yaml'], ['yarn', 'yarn.lock'],
  ['bun', 'bun.lock'], ['bun', 'bun.lockb'],
];
const pending = new Map();
// The package this module runs from. `npm ci` deletes node_modules before installing, so running
// it here breaks every total-recall command, the preflight gate included, for the whole install
// (2026-11-10: the release's checks and every agent tool call failed until a manual install).
const RUNNING_PACKAGE_ROOT = (() => {
  try { return fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')); }
  catch { return null; }
})();

/**
 * The tree matches the lockfile when every locked package is on disk at its locked version
 * (optional packages may be absent on this platform; workspace links are not copies; an absent
 * peer is npm's call). It reads each package's own package.json, never npm's record of the tree
 * (node_modules/.package-lock.json): `npm install --package-lock-only`, which the brain updater
 * runs, rewrites that record to the new versions without installing them. On 2026-11-12 21 linked
 * plugins held @ssss/cli 0.14.4 under a record and lock that both said 0.14.5, so every check that
 * trusted the record, and npm itself, reported the stale tree as current.
 */
export function npmTreeMatchesLock(root, lockfile = 'package-lock.json') {
  let lock;
  try { lock = JSON.parse(fs.readFileSync(path.join(root, lockfile), 'utf8')).packages; }
  catch { return false; }
  if (!lock || !fs.existsSync(path.join(root, 'node_modules'))) return false;
  for (const [key, entry] of Object.entries(lock)) {
    if (!key.startsWith('node_modules/') && !key.includes('/node_modules/')) continue;
    if (entry.link) {
      try {
        const link = path.join(root, key);
        if (!fs.lstatSync(link).isSymbolicLink() || fs.realpathSync(link) !== fs.realpathSync(path.resolve(root, entry.resolved))) return false;
      } catch { return false; }
      continue;
    }
    let version;
    try { version = JSON.parse(fs.readFileSync(path.join(root, key, 'package.json'), 'utf8')).version; }
    catch {
      if ((entry.optional || entry.peer) && !fs.existsSync(path.join(root, key))) continue;
      return false;
    }
    if (entry.version && version !== entry.version) return false;
  }
  return true;
}

/** Recognize a pnpm 12 standalone global-store projection without reinstalling.
 * Its own installed project graph must match exactly and direct links must resolve
 * to the correct locked package under the selected store. This is placement
 * and lock evidence, not a cryptographic audit of every transitive file. */
export async function pnpmSharedTreeMatchesLock(root, manifest, storage = dependencyStorageStatus) {
  try {
    if (!/^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager || '') || manifest.workspaces) return false;
    const {parseAllDocuments,parse} = await import('yaml');
    const workspace = parse(fs.readFileSync(path.join(root,'pnpm-workspace.yaml'),'utf8'));
    if (workspace?.virtualStoreType !== 'global' || workspace.nodeLinker !== 'isolated' || workspace.packages) return false;
    const modules=path.join(root,'node_modules');
    if (!fs.lstatSync(modules).isDirectory()) return false;
    const record=JSON.parse(fs.readFileSync(path.join(modules,'.modules.yaml'),'utf8'));
    if (record.packageManager !== manifest.packageManager || record.nodeLinker !== 'isolated' ||
        !record.included?.dependencies || !record.included?.devDependencies || !record.included?.optionalDependencies ||
        !Array.isArray(record.pendingBuilds) || record.pendingBuilds.length ||
        typeof record.storeDir !== 'string' || !path.isAbsolute(record.storeDir) ||
        typeof record.virtualStoreDir !== 'string') return false;
    const store=fs.realpathSync(record.storeDir), links=fs.realpathSync(path.resolve(modules,record.virtualStoreDir));
    if (links !== path.join(store,'links')) return false;
    const configured=storage();
    if (configured.configured && path.dirname(store) !== fs.realpathSync(configured.pnpm)) return false;
    // pnpm 12's project lock can contain a separate package-manager/config
    // document which its installed lock omits. Compare the full project
    // graph structurally, including all transitive resolutions and settings.
    const projectLock = file => {
      const docs = parseAllDocuments(fs.readFileSync(file,'utf8'));
      if (docs.some(doc=>doc.errors.length)) throw new Error('Malformed pnpm lock');
      const projects = docs.map(doc=>doc.toJS()).filter(doc=>doc?.importers?.['.'] &&
        !Object.hasOwn(doc.importers['.'],'packageManagerDependencies') &&
        !Object.hasOwn(doc.importers['.'],'configDependencies'));
      if (projects.length !== 1 || Object.keys(projects[0].importers).length !== 1) throw new Error('Expected a single project lock');
      return projects[0];
    };
    const project=projectLock(path.join(root,'pnpm-lock.yaml'));
    const installed=projectLock(path.join(modules,'.pnpm','lock.yaml'));
    if (String(project.lockfileVersion)!=='9.0' || !isDeepStrictEqual(project,installed)) return false;
    const importer=project.importers['.'];
    for (const field of ['dependencies','devDependencies','optionalDependencies']) {
      const declared=manifest[field] || {}, locked=importer[field] || {};
      if (Object.keys(declared).length !== Object.keys(locked).length) return false;
      for (const [name,spec] of Object.entries(declared)) {
        if (!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) || locked[name]?.specifier !== spec) return false;
        const ref=locked[name]?.version;
        if (typeof ref !== 'string') return false;
        // For aliases the lock ref is real-name@version; ordinary refs start at version.
        const bare=ref.split('(')[0];
        const aliased=bare.lastIndexOf('@') > 0;
        const actualName=aliased ? bare.slice(0,bare.lastIndexOf('@')) : name;
        const version=aliased ? bare.slice(bare.lastIndexOf('@')+1) : bare;
        if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) return false;
        const link=path.join(modules,name), stat=fs.lstatSync(link,{throwIfNoEntry:false});
        if (!stat && field==='optionalDependencies') continue;
        if (!stat?.isSymbolicLink()) return false;
        const real=fs.realpathSync(link);
        if (!real.startsWith(links+path.sep)) return false;
        const actual=JSON.parse(fs.readFileSync(path.join(real,'package.json'),'utf8'));
        if (actual.name!==actualName || actual.version!==version) return false;
      }
    }
    return true;
  } catch { return false; }
}

const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** No shell, bounded output, and a deadline that also stops lifecycle-script children. */
function runInstall(command, args, { cwd, timeoutMs }) {
  return new Promise(resolve => {
    const env={ ...dependencyStorageEnv(), CI: 'true' };
    const launch=pnpmLaunchSpec(command,args,{cwd,env});
    const child = spawn(launch.command, launch.args, {
      cwd, env, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '', timedOut = false, error = null;
    const collect = chunk => { output += chunk.toString().slice(0, Math.max(0, 65536 - output.length)); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* the install already exited */ }
    }, timeoutMs);
    child.on('error', err => { error = err.message; });
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, output, error });
    });
  });
}

async function ensure(root, { reason = 'work', timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS, run = runInstall, packageRoot = RUNNING_PACKAGE_ROOT, diskPressure = updateDiskPressure } = {}) {
  const started = Date.now();
  const base = { root, reason, manager: null, lockfile: null, command: null };
  const result = (status, fields = {}) => ({ ...base, ok: status !== 'failed', status, durationMs: Date.now() - started, ...fields });
  let lock, lockFd;
  try {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) throw new Error('Install timeout must be 1..600000 ms');
    const locks = LOCKFILES.filter(([, file]) => fs.existsSync(path.join(root, file)));
    if (!locks.length) return result('skipped', { trigger: 'no-lockfile' });
    lock = brainUpdateLockPath(root);
    lockFd = acquireBrainUpdateLock(lock, { waitMs: 0 });
    const recovery = recoverAbandonedNpmStages(root);
    if (recovery.removed.length || recovery.retained.length) base.stageRecovery = recovery;
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const declared = manifest.packageManager?.split('@')[0];
    const managers = new Set(locks.map(([manager]) => manager));
    const manager = declared || (managers.size === 1 ? locks[0][0] : null);
    if (!manager || !managers.has(manager)) throw new Error('Lockfiles do not identify one package manager; set package.json packageManager to a manager with a lockfile');
    const lockfile = locks.find(([name]) => name === manager)[1];
    const lockPath = path.join(root, lockfile);
    const lockHash = hash(lockPath);
    const lockMtimeMs = fs.statSync(lockPath).mtimeMs;
    const modernYarn = manager === 'yarn' && (/^yarn@(?:[2-9]|\d{2,})\./.test(manifest.packageManager || '') || /^__metadata:/m.test(fs.readFileSync(lockPath, 'utf8')));
    const rawArgs = manager === 'npm' ? ['ci'] : ['install', modernYarn ? '--immutable' : '--frozen-lockfile'];
    const args = manager === 'pnpm' ? dependencyStoragePnpmArgs(rawArgs) : rawArgs;
    Object.assign(base, { manager, lockfile, command: [manager, ...args] });
    const installDir = () => path.join(root, modernYarn && fs.existsSync(path.join(root, '.pnp.cjs')) ? '.yarn' : 'node_modules');
    const markerPath = () => path.join(installDir(), MARKER);
    let marker;
    try { marker = JSON.parse(fs.readFileSync(markerPath(), 'utf8')); } catch { /* no trusted install */ }
    const current = marker?.version === 1 && marker.manager === manager && marker.lockfile === lockfile
      && marker.lockHash === lockHash && marker.lockMtimeMs === lockMtimeMs;
    // A marker proves a previous install, not today's filesystem. Modern npm
    // locks describe the tree, so validate actual package versions on every use.
    let verifiableNpm = false;
    if (manager === 'npm') {
      try { verifiableNpm = Boolean(JSON.parse(fs.readFileSync(lockPath, 'utf8')).packages); }
      catch { /* older/invalid locks still go through the package manager */ }
    }
    const sharedPnpm = manager === 'pnpm' && /^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager || '') &&
      fs.existsSync(path.join(root,'pnpm-workspace.yaml'));
    const verifiedPnpm = sharedPnpm && await pnpmSharedTreeMatchesLock(root,manifest);
    if (current && (!verifiableNpm || npmTreeMatchesLock(root, lockfile)) && (!sharedPnpm || verifiedPnpm)) return result('current');
    const writeMarker = () => {
      fs.mkdirSync(installDir(), { recursive: true });
      fs.writeFileSync(markerPath(), `${JSON.stringify({ version: 1, manager, lockfile, lockHash, lockMtimeMs, installedAt: new Date().toISOString() })}\n`);
    };
    // Installed by hand or by an earlier npm run: npm's own record says the tree is current.
    if (verifiableNpm && npmTreeMatchesLock(root, lockfile)) {
      writeMarker();
      return result('current', { trigger: 'npm-tree-record' });
    }
    if (verifiedPnpm) {
      writeMarker();
      return result('current', { trigger: 'pnpm-shared-tree-record' });
    }
    // Never reinstall the package this process runs from: the install would delete the code
    // that is running, and every other total-recall process with it.
    if (packageRoot && root === packageRoot) {
      return result('failed', { trigger: 'running-package', error: `${root} is the Total Recall package this command runs from and its dependencies do not match ${lockfile}. Run '${manager} install' there yourself; it is never reinstalled automatically.` });
    }
    const trigger = fs.existsSync(installDir()) ? 'stale' : 'missing';
    if (sourceRuntimeLeasesActive(root)) return result('failed', { trigger: 'active-runtime', error: 'A source runtime may use this checkout; dependency replacement requires coordinated maintenance' });
    const pressure = diskPressure(root,{operation:verifiableNpm?'npm-stage':'bulk'});
    if (pressure) return result('failed', { trigger: pressure.reason, error: 'Insufficient verified disk space for automatic dependency restoration', diskPressure: pressure });
    const stamp = { version: 1, manager, lockfile, lockHash, lockMtimeMs, installedAt: new Date().toISOString() };
    const failure = installed => result('failed', { ...installed, trigger, error: installed.error || (installed.timedOut ? `Install timed out after ${timeoutMs} ms` : `Install exited ${installed.exitCode ?? installed.signal ?? 'without a status'}`) });
    const failed = installed => installed.error || installed.timedOut || installed.exitCode !== 0;
    // A modern npm lock can be verified against a separately installed tree.
    // Unsupported modern layouts fail before touching the existing installation.
    if (verifiableNpm) {
      const prepared = prepareNpmStage(root, lockfile);
      let installerComplete = false;
      try {
        const installed = await run(manager, [...args, '--global=false', '--prefix', prepared.stage], { cwd: prepared.stage, timeoutMs });
        // POSIX runInstall kills the entire process group on timeout; an
        // unconfirmed Windows timeout remains isolated for explicit inspection.
        installerComplete = !(installed.timedOut && process.platform === 'win32');
        if (installerComplete) markNpmInstallerComplete(prepared.stage, root);
        if (failed(installed)) return failure(installed);
        if (hash(lockPath) !== lockHash || fs.statSync(lockPath).mtimeMs !== lockMtimeMs) throw new Error('Lockfile changed during install; retry with the current lockfile');
        publishNpmStage(root, prepared, {
          verify: stage => npmTreeMatchesLock(stage, lockfile),
          stamp: dir => fs.writeFileSync(path.join(dir, MARKER), `${JSON.stringify(stamp)}\n`),
        });
        return result('installed', { trigger, atomic: true });
      } finally {
        if (installerComplete) fs.rmSync(prepared.stage, { recursive: true, force: true });
      }
    }
    // No atomic replacement exists for these manager/layout combinations.
    // Never remove a prior marker or run an in-place installer over an existing
    // tree. Fresh single-package installation remains supported, but neither
    // nested workspace trees nor PnP artifacts can be safely inferred missing.
    const legacyArtifacts = ['node_modules', '.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json', '.yarn'];
    const existing = legacyArtifacts.filter(rel => fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }));
    if (existing.length || manifest.workspaces || fs.existsSync(path.join(root, 'pnpm-workspace.yaml'))) {
      return result('failed', { trigger: 'atomic-repair-unavailable', error:
        `Automatic ${manager} replacement is not supported for this lockfile or layout; existing installation was preserved. Run the locked installer during explicit maintenance.`,
        existing, atomic: false });
    }
    let storeLock, storeFd;
    let installed;
    try {
      const mutationOwner = manager === 'pnpm' ? dependencyStorageMutationOwner({cwd:root}) : null;
      if (mutationOwner) {
        storeLock = brainUpdateLockPath(mutationOwner);
        storeFd = acquireBrainUpdateLock(storeLock,{waitMs:0});
        assertDependencyStoreIdle(mutationOwner);
      }
      installed = await run(manager, args, { cwd: root, timeoutMs });
    } finally {
      if (storeFd !== undefined) { fs.closeSync(storeFd); fs.unlinkSync(storeLock); }
    }
    if (failed(installed)) return failure(installed);
    if (hash(lockPath) !== lockHash || fs.statSync(lockPath).mtimeMs !== lockMtimeMs) throw new Error('Lockfile changed during install; retry with the current lockfile');
    fs.mkdirSync(installDir(), { recursive: true });
    fs.writeFileSync(markerPath(), `${JSON.stringify(stamp)}\n`);
    return result('installed', { trigger, atomic: false });
  } catch (err) {
    return result('failed', { error: err.message });
  } finally {
    if (lockFd !== undefined) { fs.closeSync(lockFd); fs.unlinkSync(lock); }
  }
}

/**
 * @returns {Promise<{ok:boolean, status:string, root:string, reason:string, manager:string|null, lockfile:string|null, command:string[]|null, durationMs:number}>}
 * `run` is a fixture seam. Production callers use the bounded installer above.
 * Concurrent callers in this host process share one install for the same real root.
 */
export async function ensureDependencies(root, options = {}) {
  let resolved;
  try { resolved = fs.realpathSync(root); }
  catch (err) { return { ok: false, status: 'failed', root, reason: options.reason || 'work', manager: null, lockfile: null, command: null, durationMs: 0, error: err.message }; }
  if (pending.has(resolved)) return pending.get(resolved);
  const job = ensure(resolved, options);
  pending.set(resolved, job);
  try { return await job; }
  finally { pending.delete(resolved); }
}
