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
import { markNpmInstallerComplete, recoverAbandonedNpmStages, recoverAbandonedPnpmStages } from './npm-stage-recovery.mjs';

export const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
// Native workspace installs can spend minutes inspecting a large, slow content store
// before emitting a single progress record. Give that quiet phase a separate budget.
export const DEFAULT_WORKSPACE_INSTALL_TIMEOUT_MS = 1_800_000;
export const MAX_INSTALL_TIMEOUT_MS = 3_600_000;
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

/** Verify a native pnpm 12 isolated workspace in a project or configured global store.
 * Recognize only explicit paths and positive, whole-segment workspace globs.
 * Installed metadata, lock graph and real importer links must all agree. */
export async function pnpmProjectTreeMatchesLock(root, manifest, storage = dependencyStorageStatus, onFailure = () => {}) {
  let context={};
  const reject=(reason,details={})=>{try{onFailure({reason,...context,...details});}catch{/* diagnostics cannot change admission */}return false;};
  try {
    if (!/^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager || '')) return reject('unsupported-manager');
    root = fs.realpathSync(root);
    const {parse,parseAllDocuments} = await import('yaml');
    const workspace = parse(fs.readFileSync(path.join(root,'pnpm-workspace.yaml'),'utf8'));
    if (!workspace || ![undefined,'project','global'].includes(workspace.virtualStoreType) ||
        (workspace.nodeLinker ?? 'isolated') !== 'isolated' ||
        !Array.isArray(workspace.packages) || !workspace.packages.length) return reject('unsupported-workspace-layout');
    const physical = directory => fs.lstatSync(directory).isDirectory() && fs.realpathSync(directory) === directory;
    const expected = new Set(['.']);
    for (const pattern of workspace.packages) {
      if (typeof pattern !== 'string' || !/^[A-Za-z0-9_-]+(?:\/(?:[A-Za-z0-9_-]+|\*))*$/.test(pattern)) return reject('unsupported-workspace-pattern');
      let candidates = [root];
      for (const segment of pattern.split('/')) {
        const next = [];
        for (const dir of candidates) {
          if (!physical(dir)) return reject('workspace-base-not-physical');
          if (segment === '*') {
            for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
              if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
              if (entry.isSymbolicLink() && fs.statSync(path.join(dir,entry.name),{throwIfNoEntry:false})?.isDirectory()) return reject('workspace-member-not-physical');
              if (entry.isDirectory()) next.push(path.join(dir,entry.name));
            }
          } else {
            const child = path.join(dir,segment);
            if (!physical(child)) return reject('workspace-base-not-physical');
            next.push(child);
          }
        }
        candidates = next;
      }
      for (const dir of candidates) {
        if (!fs.existsSync(path.join(dir,'package.json'))) continue;
        if (!physical(dir) || !fs.lstatSync(path.join(dir,'package.json')).isFile()) return reject('workspace-member-not-physical');
        expected.add(path.relative(root,dir).split(path.sep).join('/'));
      }
    }
    const modules=path.join(root,'node_modules'), virtual=path.join(modules,'.pnpm');
    context={phase:'installed-metadata'};
    if (!physical(modules) || !physical(virtual)) return reject('missing-root-tree');
    const recordPath=path.join(modules,'.modules.yaml');
    if(!fs.existsSync(recordPath))return reject('missing-installed-metadata');
    const record=JSON.parse(fs.readFileSync(recordPath,'utf8'));
    if(record.packageManager!==manifest.packageManager||record.nodeLinker!=='isolated')return reject('installed-manager-or-linker');
    if(!record.included?.dependencies||!record.included?.devDependencies||!record.included?.optionalDependencies)return reject('dependency-classes-not-included');
    if(!Array.isArray(record.pendingBuilds))return reject('pending-builds-metadata-missing');
    // A build the workspace policy explicitly denies (allowBuilds:<name> = false) is expected to
    // stay unbuilt; pnpm lists it under pendingBuilds too. Counting it as pending judged every
    // correctly configured workspace stale and made the core reinstall a working tree.
    const allowedPending=record.pendingBuilds.filter(entry=>{
      const name=String(entry).replace(/\(.*$/,'');
      // Workspace packages (. / packages/...) are allowed by their file: specifier key.
      if(workspace.allowBuilds?.[name]===true) return true;
      if(workspace.allowBuilds?.[name]===false) return false;
      const fileKey=Object.entries(workspace.allowBuilds??{}).find(([key,value])=>value===true&&key.startsWith(name+'@file:'));
      return Boolean(fileKey);
    });
    if(allowedPending.length)return reject('pending-builds',{count:allowedPending.length});
    if(!isDeepStrictEqual(record.allowBuilds??{},workspace.allowBuilds??{}))return reject('build-policy-mismatch');
    if(typeof record.storeDir!=='string'||!path.isAbsolute(record.storeDir))return reject('invalid-content-store');
    if(typeof record.virtualStoreDir!=='string')return reject('virtual-store-mismatch');
    const store=fs.realpathSync(record.storeDir);
    if (!physical(store) || !/^v\d+$/.test(path.basename(store))) return reject('content-store-not-physical');
    const configured=storage();
    const linkRoot=fs.realpathSync(path.resolve(modules,record.virtualStoreDir));
    const projectStore=linkRoot===virtual && workspace.virtualStoreType!=='global';
    // Global links must resolve to the explicitly selected shared store.
    // An implicit global layout is accepted only with a configured host store.
    const globalStore=linkRoot===path.join(store,'links') && physical(linkRoot) &&
      workspace.virtualStoreType!=='project' &&
      (configured.configured ? path.dirname(store)===fs.realpathSync(configured.pnpm) : workspace.virtualStoreType==='global');
    if(!projectStore && !globalStore)return reject('virtual-store-mismatch');
    const readGraph=file=>{
      const docs=parseAllDocuments(fs.readFileSync(file,'utf8'));
      if(docs.some(d=>d.errors.length)) throw new Error('Malformed pnpm lock');
      const graphs=docs.map(d=>d.toJS()).filter(d=>d?.importers?.['.'] &&
        !Object.hasOwn(d.importers['.'],'packageManagerDependencies') &&
        !Object.hasOwn(d.importers['.'],'configDependencies'));
      if(graphs.length!==1) throw new Error('Expected one project lock');
      return graphs[0];
    };
    context={phase:'lock-graph'};
    const project=readGraph(path.join(root,'pnpm-lock.yaml')), installed=readGraph(path.join(virtual,'lock.yaml'));
    if(String(project.lockfileVersion)!=='9.0')return reject('unsupported-lock-version');
    if(!isDeepStrictEqual(project,installed))return reject('installed-lock-mismatch',{sections:[...new Set([...Object.keys(project),...Object.keys(installed)])].filter(k=>!isDeepStrictEqual(project[k],installed[k]))});
    if(!isDeepStrictEqual(project.overrides??{},workspace.overrides??{}))return reject('lock-overrides-mismatch');
    if(!isDeepStrictEqual(Object.keys(project.importers).sort(),[...expected].sort()))return reject('importer-membership-mismatch');
    for(const [rel,importer] of Object.entries(project.importers)){
      context={phase:'importer',importer:rel};
      const dir=path.resolve(root,rel), pkg=rel==='.'?manifest:JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
      for(const field of ['dependencies','devDependencies','optionalDependencies']){
        context={phase:'importer',importer:rel,field};
        const declared={...(pkg[field]||{})}, locked=importer[field]||{};
        // pnpm records an identical production/dev declaration once in dependencies.
        if(field==='devDependencies'){
          for(const [name,spec] of Object.entries(declared)){
            if(!Object.hasOwn(locked,name) && pkg.dependencies?.[name]===spec && Object.hasOwn(importer.dependencies??{},name))delete declared[name];
          }
        }
        // Native pnpm auto-installs declared peers into the dependency importer.
        // Permit only declared peer specs, never arbitrary extra lock entries.
        if(field==='dependencies' && project.settings?.autoInstallPeers===true){
          for(const name of Object.keys(locked)){
            if(!Object.hasOwn(declared,name) && Object.hasOwn(pkg.peerDependencies??{},name) &&
              !Object.hasOwn(pkg.devDependencies??{},name) && !Object.hasOwn(pkg.optionalDependencies??{},name)){
              declared[name]=pkg.peerDependencies[name];
            }
          }
        }
        if(Object.keys(declared).length!==Object.keys(locked).length)return reject('dependency-count-mismatch',{declared:Object.keys(declared).length,locked:Object.keys(locked).length});
        for(const [name,spec] of Object.entries(declared)){
          context={phase:'importer',importer:rel,field,package:name};
          if(!/^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name))return reject('invalid-package-name');
          const entry=locked[name], ref=entry?.version;
          // Exact-name overrides are supported. Selector/range-dependent
          // rewrites are not inferred from an untrusted installed tree.
          const override=Object.hasOwn(workspace.overrides??{},name)?workspace.overrides[name]:undefined;
          const localOverride=typeof override==='string' && override.startsWith('link:') &&
            typeof entry?.specifier==='string' && entry.specifier.startsWith('link:') &&
            path.resolve(dir,entry.specifier.slice(5))===path.resolve(root,override.slice(5));
          if(typeof spec!=='string'||typeof ref!=='string'||typeof entry.specifier!=='string'||(entry.specifier!==spec && entry.specifier!==override && !localOverride))return reject('locked-specifier-mismatch');
          const localModules=path.join(dir,'node_modules');
          if(!physical(localModules))return reject('importer-tree-not-physical');
          const link=path.join(localModules,name), stat=fs.lstatSync(link,{throwIfNoEntry:false});
          if(!stat&&field==='optionalDependencies')continue;
          if(!stat?.isSymbolicLink())return reject('missing-or-invalid-package-link');
          const real=fs.realpathSync(link);
          const actual=JSON.parse(fs.readFileSync(path.join(real,'package.json'),'utf8'));
          if(ref.startsWith('link:')){
            if(!spec.startsWith('workspace:') && !localOverride)return reject('unexpected-local-link');
            const target=path.resolve(dir,ref.slice(5));
            if(localOverride && target!==path.resolve(root,override.slice(5)))return reject('workspace-link-mismatch');
            if(!expected.has(path.relative(root,target).split(path.sep).join('/')||'.') ||
              real!==target || !physical(target) || actual.name!==name)return reject('workspace-link-mismatch');
          }else{
            const bare=ref.split('(')[0], at=bare.lastIndexOf('@');
            let actualName=at>0?bare.slice(0,at):name, version=at>0?bare.slice(at+1):bare;
            // A direct HTTPS tarball records its version and integrity in the
            // package entry, rather than in the importer's version string.
            if(bare.startsWith('https://')){
              const lockedPackage=project.packages?.[name+'@'+bare];
              if(spec!==bare || lockedPackage?.resolution?.tarball!==bare ||
                !/^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(lockedPackage.resolution.integrity??''))return reject('tarball-lock-mismatch');
              actualName=name;
              version=lockedPackage.version;
            }
            if(typeof version!=='string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ||
              !real.startsWith(linkRoot+path.sep) || actual.name!==actualName || (actual.version!==version && actual.version!=='v'+version))return reject('registry-package-identity-mismatch');
          }
        }
      }
    }
    return true;
  }catch(error){return reject('verification-exception',{code:typeof error?.code==='string'&&/^[A-Z0-9_]{1,40}$/.test(error.code)?error.code:null});}
}

const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** No shell; bound output, inactivity and total duration; stop lifecycle-script children. */
export function runInstall(command, args, { cwd, timeoutMs, onProgress, checkCapacity }) {
  return new Promise(resolve => {
    const env={ ...dependencyStorageEnv(), CI: 'true' };
    const launch=pnpmLaunchSpec(command,args,{cwd,env});
    const child = spawn(launch.command, launch.args, {
      cwd, env, detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '', timedOut = false, error = null, outputBytes=0, lastOutput=null;
    const startedAt=Date.now();
    const diagnostics = () => ({elapsedMs:Date.now()-startedAt,outputBytes,lastOutputAgeMs:lastOutput===null?null:Date.now()-lastOutput});
    let timeoutKind=null;
    const stop = kind => {
      if (timedOut) return;
      timedOut = true;
      timeoutKind=kind;
      try {
        if (process.platform === 'win32') child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { /* the install already exited */ }
    };
    // Output signals activity, not installation success. Bound even noisy hangs.
    const idleTimer = setTimeout(() => stop('no-output'), timeoutMs);
    const ceilingTimer = setTimeout(() => stop('total-duration'), Math.min(timeoutMs*4, 7_200_000));
    const reportTimer = onProgress ? setInterval(() => {
      try { onProgress(diagnostics()); } catch { /* telemetry cannot change admission */ }
    }, 30_000) : null;
    const capacityTimer=checkCapacity ? setInterval(()=>{
      if (timedOut) return;
      try {
        const pressure=checkCapacity();
        if (!pressure) return;
        error='Dependency capacity guard stopped installation: '+pressure.reason;
      } catch (cause) { error='Dependency capacity guard failed: '+cause.message; }
      stop('capacity');
    },1000) : null;
    const collect = chunk => {
      outputBytes+=chunk.length;
      lastOutput=Date.now();
      output += chunk.toString().slice(0, Math.max(0, 65536 - output.length));
      if (!timedOut) idleTimer.refresh();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', err => { error = err.message; });
    child.on('close', (exitCode, signal) => {
      clearTimeout(idleTimer);
      clearTimeout(ceilingTimer);
      if (reportTimer) clearInterval(reportTimer);
      if (capacityTimer) clearInterval(capacityTimer);
      resolve({ exitCode, signal, timedOut, output, error, timeoutKind,
        installerDiagnostics:diagnostics() });
    });
  });
}

async function ensure(root, { reason = 'work', timeoutMs, onProgress, run = runInstall, packageRoot = RUNNING_PACKAGE_ROOT, diskPressure = updateDiskPressure } = {}) {
  const started = Date.now();
  const base = { root, reason, manager: null, lockfile: null, command: null };
  const result = (status, fields = {}) => ({ ...base, ok: status !== 'failed', status, durationMs: Date.now() - started, ...fields });
  let lock, lockFd;
  try {
    if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_INSTALL_TIMEOUT_MS)) throw new Error('Install inactivity timeout must be 1..3600000 ms');
    const pendingPromotion = fs.lstatSync(path.join(root,'.total-recall-pnpm-promotion.json'),{throwIfNoEntry:false});
    if (!pendingPromotion && !LOCKFILES.some(([,file])=>fs.existsSync(path.join(root,file)))) return result('skipped',{trigger:'no-lockfile'});
    lock = brainUpdateLockPath(root);
    lockFd = acquireBrainUpdateLock(lock, { waitMs: 0 });
    if (fs.lstatSync(path.join(root,'.total-recall-pnpm-promotion.json'),{throwIfNoEntry:false})) {
      if (sourceRuntimeLeasesActive(root)) throw new Error('Active runtime prevents workspace recovery');
      const {recoverPnpmPromotion}=await import('./pnpm-promotion.mjs');
      base.pnpmRecovery=recoverPnpmPromotion(root,{lockFd});
    }
    const locks = LOCKFILES.filter(([, file]) => fs.existsSync(path.join(root, file)));
    if (!locks.length) return result('skipped', { trigger: 'no-lockfile' });
    const pnpmStages = recoverAbandonedPnpmStages(root);
    if (pnpmStages.removed.length || pnpmStages.retained.length) base.pnpmStageRecovery = pnpmStages;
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
    const sharedPnpm = manager === 'pnpm' && /^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager || '') &&
      fs.existsSync(path.join(root,'pnpm-workspace.yaml'));
    const placement=dependencyStorageStatus();
    const preferFast=Boolean(sharedPnpm && placement.fastPnpm);
    let hydrate=preferFast && placement.fastPnpmMode==='hydrate';
    const selectedArgs=preferFast ? [...rawArgs,...(hydrate?['--prefer-offline']:['--offline','--frozen-store'])] : rawArgs;
    const args = manager === 'pnpm' ? dependencyStoragePnpmArgs(selectedArgs,process.env,{preferFast}) : selectedArgs;
    if(preferFast) base.cacheMode=hydrate?'local-capacity-guarded':'local-frozen-offline';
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
    timeoutMs ??= sharedPnpm ? DEFAULT_WORKSPACE_INSTALL_TIMEOUT_MS : DEFAULT_INSTALL_TIMEOUT_MS;
    const invokeInstaller = (manager,args,cwd,checkCapacity) => run(manager,args,{cwd,timeoutMs,...(onProgress ? {onProgress} : {}),...(checkCapacity ? {checkCapacity} : {})});
    const verifiedGlobalPnpm = sharedPnpm && await pnpmSharedTreeMatchesLock(root,manifest);
    const verifiedProjectPnpm = sharedPnpm && !verifiedGlobalPnpm && await pnpmProjectTreeMatchesLock(root,manifest,undefined,failure=>{base.projectGraphFailure=failure;});
    const verifiedPnpm = verifiedGlobalPnpm || verifiedProjectPnpm;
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
      return result('current', { trigger: verifiedGlobalPnpm ? 'pnpm-shared-tree-record' : 'pnpm-project-tree-record' });
    }
    // Never reinstall the package this process runs from: the install would delete the code
    // that is running, and every other total-recall process with it.
    if (packageRoot && root === packageRoot) {
      return result('failed', { trigger: 'running-package', error: `${root} is the Total Recall package this command runs from and its dependencies do not match ${lockfile}. Run '${manager} install' there yourself; it is never reinstalled automatically.` });
    }
    const trigger = fs.existsSync(installDir()) ? 'stale' : 'missing';
    if (sourceRuntimeLeasesActive(root)) return result('failed', { trigger: 'active-runtime', error: 'A source runtime may use this checkout; dependency replacement requires coordinated maintenance' });
    const stamp = { version: 1, manager, lockfile, lockHash, lockMtimeMs, installedAt: new Date().toISOString() };
    const failure = installed => result('failed', { ...installed, trigger, error: installed.error || (installed.timedOut ? (installed.timeoutKind === 'total-duration' ? 'Install reached its maximum total duration' : `Install produced no output for ${timeoutMs} ms`) : `Install exited ${installed.exitCode ?? installed.signal ?? 'without a status'}`) });
    const failed = installed => installed.error || installed.timedOut || installed.exitCode !== 0;
    // Reuse the fleet updater's native project-workspace transaction for a
    // frozen repair. Never run pnpm over the live importer trees.
    if (sharedPnpm) {
      const {parse,parseAllDocuments} = await import('yaml');
      const workspace = parse(fs.readFileSync(path.join(root,'pnpm-workspace.yaml'),'utf8'));
      if (workspace?.virtualStoreType === 'project') {
        const {preparePnpmWorkspaceStage,validatePnpmWorkspaceStage,pnpmCandidateCopyBytes,copyPnpmWorkspaceTrees} = await import('./staged-pnpm-dependencies.mjs');
        const {promotePnpmWorkspaceStage,hasPnpmPromotion} = await import('./pnpm-promotion.mjs');
        const prepared = preparePnpmWorkspaceStage(root);
        let external, externalStorage, pausedCandidates=[], retainedCandidate=false, installerStarted = false, installerComplete = false, storeLock, storeFd;
        try {
          // Fail before an installer call if the frozen lock does not even
          // enumerate precisely the captured workspace importers.
          const documents = parseAllDocuments(fs.readFileSync(lockPath,'utf8'));
          const graphs = documents.map(doc=>doc.toJS()).filter(graph=>graph?.importers?.['.'] &&
            !Object.hasOwn(graph.importers['.'],'packageManagerDependencies') &&
            !Object.hasOwn(graph.importers['.'],'configDependencies'));
          if (documents.some(doc=>doc.errors.length) || graphs.length!==1 ||
              String(graphs[0].lockfileVersion)!=='9.0' ||
              !isDeepStrictEqual(Object.keys(graphs[0].importers).sort(),prepared.workspaces)) {
            return result('failed',{trigger:'workspace-lock-mismatch',error:'Frozen lock does not match workspace membership'});
          }
          const pressure = diskPressure(root,{
            operation:'pnpm-stage',workspaceRoots:prepared.workspaces.map(rel=>path.resolve(root,rel)),
            completeGraph:verifiedProjectPnpm,
          });
          // Prefer a verified paused external candidate, including after
          // local capacity has improved. Never substitute for unknown capacity.
          const localPressure=pressure?.reason==='disk-pressure' && pressure.directory===root;
          if (!pressure || localPressure) {
            const storage=dependencyStorageStatus();
            if (storage.configured && fs.statSync(storage.root).dev!==fs.statSync(root).dev) {
              const recovery=recoverAbandonedPnpmStages(root,{stageParent:storage.root});
              const paused=recovery.retained.filter(row=>row.reason==='verified-paused');
              if (paused.length || localPressure) {
                const externalPressure=diskPressure(root,{operation:'pnpm-external-stage'});
                if (externalPressure) return result('failed',{trigger:externalPressure.reason,error:'Insufficient verified capacity for external workspace recovery',diskPressure:externalPressure});
                externalStorage={root:storage.root,device:fs.statSync(storage.root).dev};
                base.externalStageRecovery=recovery;
                pausedCandidates=paused;
              }
            }
          }
          if (pressure && !externalStorage) return result('failed',{trigger:pressure.reason,error:'Insufficient verified disk space for staged workspace recovery',diskPressure:pressure});
          const workspaceArgs=args;
          const checkHotPolicy=()=>{
            const current=dependencyStorageStatus();
            if(current.fastPnpm!==placement.fastPnpm || current.fastPnpmMode!==placement.fastPnpmMode) throw new Error('Dependency store changed during recovery');
          };
          const checkCapacity=hydrate?()=>{
            checkHotPolicy();
            return diskPressure(root,{operation:'pnpm-hot-running'});
          }:undefined;
          if(hydrate) {
            const hotPressure=diskPressure(root,{operation:'pnpm-hot-start'});
            if(hotPressure) {
              hydrate = false;
              base.hotCacheSkipped = { trigger: hotPressure.reason, diskPressure: hotPressure };
            }
          }
          const mutationOwner = dependencyStorageMutationOwner({cwd:root,preferFast});
          if (mutationOwner) {
            storeLock = brainUpdateLockPath(mutationOwner);
            storeFd = acquireBrainUpdateLock(storeLock,{waitMs:0});
            assertDependencyStoreIdle(mutationOwner);
          }
          // Do not consume a paused candidate before shared store admission:
          // another user's active installer must not destroy our checkpoint.
          if (externalStorage) {
            for (const row of pausedCandidates) {
              try {
                external=preparePnpmWorkspaceStage(root,{stageParent:externalStorage.root,resumeStage:row.stage});
                break;
              } catch (error) {
                (base.externalResumeRejected??=[]).push({stage:row.stage,error:error.message});
              }
            }
            if (!external && localPressure) external=preparePnpmWorkspaceStage(root,{stageParent:externalStorage.root});
          }
          prepared.checkInputs();
          const candidate=external ?? prepared;
          candidate.checkInputs();
          const checkExternal=()=>{
            if (!external) return;
            const current=dependencyStorageStatus();
            if (!current.configured || current.root!==externalStorage.root ||
                fs.statSync(current.root).dev!==externalStorage.device ||
                fs.statSync(external.stage).dev!==externalStorage.device) throw new Error('External staging volume changed');
            external.checkStage();
          };
          checkExternal();
          if(preferFast) {
            checkHotPolicy();
            if (!isDeepStrictEqual(workspaceArgs,dependencyStoragePnpmArgs(selectedArgs,process.env,{preferFast}))) throw new Error('Dependency store changed during recovery');
          }
          if (candidate.resumed) {
            installerComplete=true;
            base.resumedCandidate=candidate.stage;
          } else {
            installerStarted = true;
            const installed = await invokeInstaller(manager,workspaceArgs,candidate.stage,checkCapacity);
            installerComplete = !(installed.timedOut && process.platform==='win32');
            if (installerComplete) candidate.markInstallerComplete();
            if (failed(installed)) return failure(installed);
          }
          if (checkCapacity) {
            const hotPressure=checkCapacity();
            if(hotPressure) return result('failed',{trigger:hotPressure.reason,error:'SSD capacity changed during hydration',diskPressure:hotPressure});
          }
          candidate.checkCandidateInputs();
          const verify = async directory => hash(path.join(directory,lockfile))===lockHash &&
            await pnpmProjectTreeMatchesLock(directory,JSON.parse(fs.readFileSync(path.join(directory,'package.json'),'utf8')));
          if (hash(lockPath)!==lockHash || fs.statSync(lockPath).mtimeMs!==lockMtimeMs ||
              hash(path.join(candidate.stage,lockfile))!==lockHash) throw new Error('Frozen lock changed during staged install');
          if (external) {
            checkExternal();
            await validatePnpmWorkspaceStage(external,{verify});
            const candidateBytes=pnpmCandidateCopyBytes(external,root);
            base.candidateBytes=candidateBytes;
            const copyPressure=diskPressure(root,{operation:'pnpm-copy-stage',completeGraph:true,candidateBytes});
            if (copyPressure) {
              external.pauseVerified();
              retainedCandidate=true;
              return result('failed',{trigger:copyPressure.reason,error:'Verified external candidate exceeds safe local promotion capacity',diskPressure:copyPressure,retainedCandidate:external.stage});
            }
            checkExternal();
            if (sourceRuntimeLeasesActive(root)) throw new Error('Active runtime prevents staged workspace copy');
            prepared.markInstallerComplete(); // no installer runs in the local copy stage
            copyPnpmWorkspaceTrees(external,prepared);
            checkExternal();
            const reservePressure=diskPressure(root,{operation:'pnpm-external-stage'});
            if (reservePressure) {
              external.pauseVerified();
              retainedCandidate=true;
              return result('failed',{trigger:reservePressure.reason,error:'Capacity changed during workspace copy',diskPressure:reservePressure,retainedCandidate:external.stage});
            }
          }
          if (sourceRuntimeLeasesActive(root)) throw new Error('Active runtime prevents staged workspace promotion');
          await promotePnpmWorkspaceStage(prepared,{lockFd,verify,verifyPublished:verify});
          writeMarker();
          return result('installed',{trigger,recoverable:true,atomic:false,installMode:external?'external-staged-pnpm':'staged-pnpm'});
        } finally {
          try {
            if (!hasPnpmPromotion(root)) {
              try { if (external && !retainedCandidate && (!installerStarted || installerComplete)) external.dispose(); }
              finally { if (external || !installerStarted || installerComplete) prepared.dispose(); }
            }
          } finally {
            if (storeFd!==undefined) {fs.closeSync(storeFd);fs.unlinkSync(storeLock);}
          }
        }
      }
    }
    const pressure = diskPressure(root,{operation:verifiableNpm?'npm-stage':'bulk'});
    if (pressure) return result('failed', { trigger: pressure.reason, error: 'Insufficient verified disk space for automatic dependency restoration', diskPressure: pressure });
    // A modern npm lock can be verified against a separately installed tree.
    // Unsupported modern layouts fail before touching the existing installation.
    if (verifiableNpm) {
      const prepared = prepareNpmStage(root, lockfile);
      let installerComplete = false;
      try {
        const installed = await invokeInstaller(manager, [...args, '--global=false', '--prefix', prepared.stage], prepared.stage);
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
      installed = await invokeInstaller(manager, args, root);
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
