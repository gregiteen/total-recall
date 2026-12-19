/** Verify and maintain globally installed CLIs without replacing a source checkout. */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {acquireBrainUpdateLock,BRAIN_PACKAGES} from './brain-updates.mjs';
import {comparePackageVersions} from './package-version.mjs';
import { verifyRestrictedRelease } from './restricted-release-admission.mjs';
import { dependencyStorageEnv } from './dependency-storage.mjs';
import {updateSourceBrainPackage,sourceNeedsDependencyRepair} from './source-brain-updates.mjs';

/** A canonical npm link may target a package below the repository root. */
export function linkedGitCheckoutTarget(directory) {
  try {
    if (!fs.lstatSync(directory).isSymbolicLink()) return null;
    const target = fs.realpathSync(directory);
    let current = target;
    while (true) {
      if (fs.existsSync(path.join(current, '.git'))) return target;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  } catch { return null; }
}

/**
 * A global link that points at a source checkout of `name` under another
 * directory name (the package was once published as `total-recall`). Missing it
 * made the update `npm install -g` over the bin and replace the operator's
 * source checkout with a registry copy.
 */
export function findLinkedSourceCheckout(root,name){
  let entries=[];try{entries=fs.readdirSync(root,{withFileTypes:true});}catch{return null;}
  for(const entry of entries){
    if(!entry.isSymbolicLink())continue;
    try{
      const dir=fs.realpathSync(path.join(root,entry.name));
      if(JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8')).name===name&&fs.existsSync(path.join(dir,'.git')))return dir;
    }catch{}
  }
  return null;
}

export { exchangeDirectories as exchangeGlobalPackages } from './atomic-directory.mjs';
import { exchangeDirectories as exchangeGlobalPackages } from './atomic-directory.mjs';

function manifest(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
}

function npmBins(pkg) {
  return typeof pkg.bin === 'string' ? { [pkg.name.split('/').at(-1)]: pkg.bin } : pkg.bin || {};
}

// The version command does not load native dependencies. Probe real operations
// against the exact package-local modules rather than an ambient installation.
const NATIVE_PROBES = {
  'better-sqlite3': "const DB = require(process.argv[1]); const db = new DB(':memory:'); try { if (db.prepare('SELECT 1 AS ok').get().ok !== 1) throw Error('SQLite readback failed'); } finally { db.close(); }",
  bcrypt: "const bcrypt = require(process.argv[1]); if (!bcrypt.compareSync('probe', bcrypt.hashSync('probe', 4))) throw Error('bcrypt readback failed');",
};

function nativeRuntimeProblems(directory, exec) {
  const pkg = manifest(directory);
  const problems = [];
  for (const [name, probe] of Object.entries(NATIVE_PROBES)) {
    if (!pkg.dependencies?.[name]) continue;
    const dependency = path.join(directory, 'node_modules', name);
    let dependencyVersion;
    try {
      const installed = manifest(dependency);
      if (installed.name !== name) throw new Error('Dependency identity mismatch');
      dependencyVersion = installed.version;
    } catch (error) {
      problems.push({ name, error: error.message });
      continue;
    }
    const execution = exec(process.execPath, ['--eval', probe, dependency], {
      cwd: directory, encoding: 'utf8', timeout: 20_000,
    });
    if (execution.status !== 0) problems.push({
      name, version: dependencyVersion,
      error: execution.error?.message || String(execution.stderr || 'Native runtime probe failed').slice(-1000),
    });
  }
  return problems;
}

function requireNativeRuntime(directory, exec) {
  const problems = nativeRuntimeProblems(directory, exec);
  if (problems.length) throw new Error(`Core native runtime verification failed: ${problems.map(p => `${p.name}: ${p.error}`).join('; ')}`);
}

function approvedNativeScripts(pkg) {
  return Object.entries(pkg.allowScripts || {}).filter(([spec, allowed]) =>
    allowed === true && Object.keys(NATIVE_PROBES).some(name =>
      spec.startsWith(name + '@') && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(spec.slice(name.length + 1))
    )).map(([spec]) => spec).sort();
}

function registryNativeScripts(row, exec) {
  const result = exec('npm', ['view', `${row.package}@${row.latest}`, 'name', 'version', 'allowScripts', '--json'], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 128 * 1024, env: dependencyStorageEnv(),
  });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.slice(-1000) || 'Cannot read Core release script approvals');
  const response = JSON.parse(result.stdout);
  const metadata = Array.isArray(response) && response.length === 1 ? response[0] : response;
  if (metadata?.name !== row.package || metadata.version !== row.latest) {
    throw new Error(`Registry script approval identity mismatch for ${row.package}@${row.latest}`);
  }
  return approvedNativeScripts(metadata);
}

function repairStagedNativeRuntime(directory, stage, exec) {
  const problems = nativeRuntimeProblems(directory, exec);
  if (!problems.length) return;
  const pkg = manifest(directory);
  const specs = problems.map(({ name, version }) => {
    const spec = `${name}@${version}`;
    if (!version || pkg.allowScripts?.[spec] !== true) throw new Error(`Core native dependency is missing or not approved for rebuild: ${spec}`);
    return spec;
  });
  const result = exec('npm', ['rebuild', '--global', '--prefix', stage, '--ignore-scripts=false',
    '--allow-scripts', specs.join(','), '--no-bin-links', ...specs], {
    encoding: 'utf8', timeout: 600_000, maxBuffer: 8 * 1024 * 1024, env: dependencyStorageEnv(),
  });
  if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.slice(-1000) || 'Native dependency rebuild failed');
  requireNativeRuntime(directory, exec);
}

function inspectStage(directory, row, exec) {
  const pkg = manifest(directory);
  if (pkg.name !== row.package || pkg.version !== row.latest) throw new Error(`Staged package identity is not ${row.package}@${row.latest}`);
  const bins = npmBins(pkg);
  const required = row.package === 'total-recall-brain' ? 'total-recall' : 'ssss';
  if (!bins[required]) throw new Error(`Staged package has no ${required} entrypoint`);
  if (row.package === 'total-recall-brain') fs.accessSync(path.join(directory, 'src', 'core', 'daemon-loop.mjs'), fs.constants.R_OK);
  const paths = Object.entries(bins).map(([name, entrypoint]) => {
    if (!/^[\w.-]+$/.test(name) || name === '.' || name === '..') throw new Error('Invalid global binary name');
    const file = fs.realpathSync(path.resolve(directory, entrypoint));
    if (!file.startsWith(fs.realpathSync(directory) + path.sep)) throw new Error(`Global binary ${name} escapes its staged package`);
    fs.accessSync(file, fs.constants.X_OK);
    return [name, path.relative(fs.realpathSync(directory), file)];
  });
  const version = exec(process.execPath, [path.join(directory, bins[required]), '--version'], { encoding: 'utf8', timeout: 20_000 });
  const reported = String(version.stdout || '').trim().split(/\s+/).at(-1)?.replace(/^v/, '');
  if (version.status !== 0 || reported !== row.latest) throw new Error(`Staged ${required} did not report version ${row.latest}`);
  return paths;
}

/** Production services must not be displaced by a global npm directory exchange. */
export function globalProductionServerGuard(directory, {
  exec = spawnSync, platform = process.platform, systemd = fs.existsSync('/run/systemd/system')
} = {}) {
  if (platform !== 'linux' || !systemd) return null;
  const result = exec('systemctl', ['show', 'total-recall-server.service', '-p', 'LoadState', '-p', 'WorkingDirectory'], {
    encoding: 'utf8', timeout: 10000
  });
  const values = Object.fromEntries(String(result.stdout || '').split('\n').filter(line => line.includes('=')).map(line => {
    const i = line.indexOf('=');
    return [line.slice(0, i), line.slice(i + 1)];
  }));
  if (values.LoadState === 'not-found') return null;
  if (result.status !== 0 || values.LoadState !== 'loaded' || !path.isAbsolute(values.WorkingDirectory || '')) {
    return 'Cannot verify production systemd server working directory; refusing global Core replacement';
  }
  const canonical = value => {
    try { return fs.realpathSync(value); } catch { return path.resolve(value); }
  };
  const live = canonical(directory);
  const service = canonical(values.WorkingDirectory);
  if (service === live || service.startsWith(live + path.sep)) {
    return 'Production systemd server uses the mutable global Core package; migrate it to a separately managed deployment before replacing Core';
  }
  return null;
}

function publishStagedPackage({ row, root, directory, bins, exchange, guard, exec }) {
  const live = path.join(root, row.package);
  const binDir = path.resolve(root, '..', '..', 'bin');
  const alreadyInstalled = fs.lstatSync(live, { throwIfNoEntry: false });
  if (alreadyInstalled && !alreadyInstalled.isDirectory()) throw new Error('Global install is not a package directory');
  if (alreadyInstalled && fs.existsSync(path.join(live, '.git'))) {
    throw new Error(`Source checkout appeared during staging: ${row.package}`);
  }
  const livePackage = alreadyInstalled && manifest(live);
  if (comparePackageVersions(livePackage?.version, row.latest) === 1) {
    throw new Error(`A newer version appeared during staging: ${row.package}`);
  }
  const previous = livePackage && npmBins(livePackage);
  for (const [name, entry] of Object.entries(previous || {})) {
    const currentLink = fs.lstatSync(path.join(binDir, name), { throwIfNoEntry: false });
    if (currentLink && !bins.some(([nextName, nextEntry]) => nextName === name && path.resolve(directory, nextEntry) === path.resolve(directory, entry))) {
      throw new Error(`Staged package moves or removes live entrypoint ${name}`);
    }
  }
  const newLinks = [];
  for (const [name, entry] of bins) {
    const link = path.join(binDir, name);
    const target = path.join(live, entry);
    const status = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!status) newLinks.push([link, target]);
    else if (!status.isSymbolicLink() || path.resolve(binDir, fs.readlinkSync(link)) !== target) throw new Error(`Global binary ${name} is owned by another install`);
  }
  fs.mkdirSync(path.dirname(live), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  if (row.package === 'total-recall-brain') {
    const reason = guard(live, { exec });
    if (reason) throw new Error(reason);
  }
  if (alreadyInstalled) exchange(directory, live);
  else fs.renameSync(directory, live);
  const created = [];
  try {
    for (const [link, target] of newLinks) {
      fs.symlinkSync(path.relative(binDir, target), link);
      created.push(link);
    }
    if (manifest(live).version !== row.latest) throw new Error('Live version verification failed');
    for (const [name] of bins) fs.accessSync(path.join(binDir, name), fs.constants.X_OK);
    if (row.package === 'total-recall-brain') requireNativeRuntime(live, exec);
  } catch (error) {
    try {
      for (const file of created) fs.unlinkSync(file);
      if (alreadyInstalled) exchange(directory, live);
      else fs.renameSync(live, directory);
    } catch (rollback) {
      throw Object.assign(new Error(`${error.message}. Rollback failed: ${rollback.message}. Previous tree: ${directory}`), { keepStage: true });
    }
    throw error;
  }
}

function nativePackage(directory, name, version) {
  const target = path.join(directory, 'node_modules', name);
  const pkg = manifest(target);
  if (!fs.lstatSync(target).isDirectory() || fs.realpathSync(target) !== path.join(fs.realpathSync(directory), 'node_modules', name) ||
      pkg.name !== name || pkg.version !== version || !approvedNativeScripts(manifest(directory)).includes(name + '@' + version)) {
    throw new Error('Native dependency must be local, approved and unchanged: ' + name + '@' + version);
  }
  return target;
}

function publishNativeRepair({ row, directory, root, exec, exchange, guard }) {
  const live = path.join(root, row.package);
  const reason = guard(live, { exec });
  if (reason) throw new Error(reason);
  const pkg = manifest(live);
  if (!fs.lstatSync(live).isDirectory() || fs.existsSync(path.join(live, '.git')) ||
      pkg.name !== row.package || pkg.version !== row.installed) throw new Error('Core changed during native repair');
  const pairs = row.dependencies.map(({ name, version }) =>
    [nativePackage(directory, name, version), nativePackage(live, name, version)]);
  const swapped = [];
  try {
    for (const pair of pairs) {
      exchange(...pair);
      swapped.push(pair);
    }
    requireNativeRuntime(live, exec);
  } catch (error) {
    const failures = [];
    for (const pair of swapped.reverse()) {
      try { exchange(...pair); } catch (rollback) { failures.push(rollback.message); }
    }
    if (failures.length) throw Object.assign(new Error(
      error.message + '. Rollback failed: ' + failures.join('; ') + '. Previous dependencies: ' + directory
    ), { keepStage: true });
    throw error;
  }
}

function stageGlobalPackages(rows, root, exec, exchange, brainDir, guard) {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, '.total-recall-global-update.lock');
  const fd = acquireBrainUpdateLock(lock, { waitMs: 0 });
  let stage;
  let preserve = false;
  try {
    stage = fs.mkdtempSync(path.join(root, '.total-recall-stage-'));
    const specs = rows.map(row => `${row.package}@${row.latest}`);
    const core = rows.find(row => row.package === 'total-recall-brain');
    const approved = core ? registryNativeScripts(core, exec) : [];
    const npmVersion = core && exec('npm', ['--version'], { encoding: 'utf8', timeout: 15_000 });
    // npm 12's global policy uses trusted registry-resolution identity during
    // install. A later global rebuild may no longer have that provenance.
    // Older npm releases do not enforce --allow-scripts; stage without scripts
    // and use the targeted, approved rebuild instead.
    const policy = core ? (npmVersion.status === 0 && Number.parseInt(npmVersion.stdout, 10) >= 12 && approved.length ?
      ['--ignore-scripts=false', '--allow-scripts', approved.join(',')] : ['--ignore-scripts']) : [];
    const result = exec('npm', ['install', '--global', '--prefix', stage, '--install-strategy=nested', '--no-audit', '--no-fund', ...policy, ...specs],
      { encoding: 'utf8', timeout: 600_000, maxBuffer: 8 * 1024 * 1024, env: dependencyStorageEnv() });
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.slice(-1000) || 'Global package staging failed');
    const staged = rows.map(row => {
      const directory = path.join(stage, 'lib', 'node_modules', row.package);
      if(row.package==='total-recall-brain') {
        verifyRestrictedRelease(directory,{brainDir});
        if (JSON.stringify(approvedNativeScripts(manifest(directory))) !== JSON.stringify(approved)) throw new Error('Staged Core native script approvals differ from registry release metadata');
        repairStagedNativeRuntime(directory, stage, exec);
      }
      return { row, directory, bins: inspectStage(directory, row, exec) };
    });
    for (const item of staged) {
      try {
        if(item.row.package==='total-recall-brain')verifyRestrictedRelease(item.directory,{brainDir});
        if (item.row.dependencies) {
          publishNativeRepair({ ...item, root, exchange, guard, exec });
          item.row.dependencies = item.row.dependencies.map(({ name, version }) => ({ name, version, status: 'repaired' }));
        } else publishStagedPackage({ ...item, root, exchange, guard, exec });
        item.row.installed = item.row.latest;
        item.row.status = 'updated';
      } catch (error) {
        preserve ||= Boolean(error.keepStage);
        Object.assign(item.row, { status: 'failed', error: error.message });
      }
    }
  } finally {
    try { if (stage && !preserve) fs.rmSync(stage, { recursive: true, force: true }); }
    finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
}

// A managed package must update its own installation, never an unrelated
// npm prefix selected by the caller's PATH. Source checkouts retain their
// explicit linked-source update workflow.
export function managedGlobalRoot(runtimeRoot) {
  const root=fs.realpathSync(runtimeRoot);
  const parent=path.dirname(root);
  if(path.basename(root)!=='total-recall-brain' || path.basename(parent)!=='node_modules' ||
    path.basename(path.dirname(parent))!=='lib' || fs.existsSync(path.join(root,'.git')))return null;
  if(manifest(root).name!=='total-recall-brain')throw new Error('Unexpected managed runtime package identity');
  return parent;
}

export function updateGlobalBrainPackages({versions={},nativeOnly=false,apply=false,exec=spawnSync,sourceUpdate=updateSourceBrainPackage,exchange=exchangeGlobalPackages,
  guard=globalProductionServerGuard,brainDir,runtimeRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..')}={}) {
  const prefix=exec('npm',['root','--global'],{encoding:'utf8',timeout:15000});
  if(prefix.status!==0)return {failed:1,results:[{status:'failed',error:'Cannot resolve global npm root'}]};
  const root=prefix.stdout.trim();
  try {
    const managed=managedGlobalRoot(runtimeRoot);
    if(managed && fs.realpathSync(root)!==managed){
      return {failed:1,root,results:[{status:'failed',error:'Global npm prefix differs from the running managed Total Recall installation; refusing a duplicate install',expectedRoot:managed}]};
    }
  }catch(error){return {failed:1,root,results:[{status:'failed',error:error.message}]};}
  const results=[];
  const install=[];
  for(const name of BRAIN_PACKAGES){
    if (nativeOnly && name !== 'total-recall-brain') continue;
    let directory=path.join(root,name);
    if (nativeOnly) {
      const row = { package: name, status: 'up_to_date' };
      results.push(row);
      try {
        if (!fs.lstatSync(directory).isDirectory() || fs.existsSync(path.join(directory, '.git'))) {
          throw new Error('Native repair requires a managed Core installation');
        }
        const pkg = manifest(directory);
        if (pkg.name !== name || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version) || !pkg.dependencies?.['better-sqlite3']) {
          throw new Error('Unexpected managed Core manifest');
        }
        row.installed = pkg.version;
        row.dependencies = nativeRuntimeProblems(directory, exec);
        if (!row.dependencies.length) continue;
        row.status = 'needs_repair';
        if (!apply) continue;
        const reason = guard(directory, { exec });
        if (reason) throw new Error(reason);
        for (const dep of row.dependencies) nativePackage(directory, dep.name, dep.version);
        row.latest = row.installed;
        row.status = 'pending';
        install.push(row);
      } catch (error) {
        Object.assign(row, { status: 'failed', error: error.message });
      }
      continue;
    }
    if(!fs.existsSync(directory))directory=findLinkedSourceCheckout(root,name)||directory;
    const file=path.join(directory,'package.json');
    let installed;try{installed=JSON.parse(fs.readFileSync(file,'utf8')).version;}catch{}
    const row={package:name,installed:installed || null,latest:versions[name],status:'up_to_date'};results.push(row);
    const linkedTarget=linkedGitCheckoutTarget(path.join(root,name));
    if(linkedTarget){
      Object.assign(row,{status:'skipped',linked:true,source:true,target:linkedTarget,reason:'linked-git-checkout'});
      continue;
    }
    if(installed===versions[name]) {
      const source = fs.existsSync(path.join(directory,'.git'));
      const needsRepair = source ? sourceNeedsDependencyRepair(directory) :
        name === 'total-recall-brain' && installed && nativeRuntimeProblems(directory, exec).length > 0;
      if (!needsRepair) continue;
    }
    if(!versions[name]){row.status='failed';row.error='Published version is unavailable';continue;}
    if(installed && comparePackageVersions(installed,versions[name])===1){row.status='failed';row.error='Newer local/preview global package; refusing implicit downgrade';continue;}
    if(fs.existsSync(path.join(directory,'.git'))){
      const result=sourceUpdate({directory:fs.realpathSync(directory),name,version:versions[name],exec,brainDir});
      row.status=result.ok?'updated':result.serving?'serving':'failed';row.source=true;
      if(result.ok){row.installed=result.installed;row.commit=result.commit;}else if(result.serving)row.note=result.error;else row.error=`Source checkout update failed: ${result.error}`;
      continue;
    }
    if(name==='total-recall-brain') {
      const reason=guard(directory,{exec});
      if(reason){row.status='failed';row.error=reason;continue;}
    }
    row.status='pending';install.push(row);
  }
  if(install.length){
    try { stageGlobalPackages(install,root,exec,exchange,brainDir,guard); }
    catch(error) {
      for(const row of install.filter(row=>row.status==='pending'))Object.assign(row,{status:'failed',error:error.message});
      if(!install.some(row=>row.status==='failed'))results.push({status:'failed',error:error.message});
    }
  }
  return {failed:results.filter(row=>row.status==='failed').length,results,root};
}
