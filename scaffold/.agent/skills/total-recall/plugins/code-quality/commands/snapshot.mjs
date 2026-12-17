/**
 * total-recall code-quality snapshot (--node <name> | --host <user@host>) [--port N] [--identity <file>] [--name <dir>] [--install] [--source-only] [--omit-env] [--include-path <path>]... [--exclude-path <path>]... [--dry-run] [--json]
 *
 * Put the exact source under test on the sanctioned test node. The file list
 * comes from git (tracked plus untracked files git does not ignore) in this
 * repository and in the real repository behind each linked plugin, so ignored
 * private state such as .env, the brain folder and node_modules never leaves
 * the machine. A second deny list stops the snapshot if a secret-looking file
 * is tracked anyway. A SHA-256 manifest is written beside the source so the
 * node can prove which source it tested.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inspectCommit, packCommit } from './commit-source.mjs';

export const PLUGINS_REL = path.join('.agent', 'skills', 'total-recall', 'plugins');

export const DENY = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
  /(^|\/)tr\.env$/,
  /(^|\/)secrets\.enc$/,
  /\.(pem|key|p12|pfx)$/,
  /(^|\/)id_(rsa|ed25519|ecdsa)(\.pub)?$/,
  /(^|\/)browser-profile\//,
  // The live brain at the repository root; the scaffold's curated seeds under scaffold/.agent ship on purpose.
  /^\.agent\/skills\/total-recall\/(config|logs|memory-[^/]+|plugin-state)\//,
];

// Runtime brain data is not test source. Exclude these exact source-relative
// roots only in explicit source-only mode; keep default refusal unchanged.
const LIVE_BRAIN=/^\.agent\/skills\/total-recall\/(config|logs|memory-[^/]+|plugin-state)\//;
export function isLiveBrainState(rel){
  const parts=rel.split(path.sep);
  const prefix=PLUGINS_REL.split(path.sep);
  const sourceRel=prefix.every((p,i)=>parts[i]===p)?parts.slice(prefix.length+1).join('/'):parts.join('/');
  return LIVE_BRAIN.test(sourceRel);
}

export function isDenied(rel) {
  const unix = rel.split(path.sep).join('/');
  return DENY.some((re) => re.test(unix));
}

/** Files git would ship from one repository: tracked and untracked-not-ignored, present on disk. */
export function listRepoFiles(repoDir, run = spawnSync) {
  let r;
  // EAGAIN means the machine is briefly out of processes, not that the repository is unreadable.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    r = run('git', ['-C', repoDir, 'ls-files', '-co', '--exclude-standard', '-z'], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
    if (r.error?.code !== 'EAGAIN') break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * (attempt + 1));
  }
  if (r.error || r.status !== 0) throw new Error(`${repoDir} is not a readable git repository: ${(r.stderr || '').toString().trim() || r.error?.message}`);
  return r.stdout.toString('utf8').split('\0').filter(Boolean)
    .filter((rel) => { try { return fs.lstatSync(path.join(repoDir, rel)).isFile(); } catch { return false; } });
}

/**
 * Files the npm package ships. They are public by definition, and some (such as a
 * bundled scaffold) are git-ignored, so the git list alone misses them.
 */
export function listPackageFiles(root, run = spawnSync) {
  const manifestPath=path.join(root,'package.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
  // A versionless private workspace is source, not a distributable package.
  // Do not invent metadata or suppress pack errors for publishable packages.
  if(manifest.private===true && !manifest.version &&
     (manifest.workspaces || fs.existsSync(path.join(root,'pnpm-workspace.yaml'))))return [];
  const r = run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`npm pack --dry-run failed in ${root}: ${(r.stderr || '').trim().split('\n').pop() || r.error?.message}`);
  const text = String(r.stdout || '').trim();
  const start = text.search(/^\s*[\[{]/m);
  if (start === -1) throw new Error('npm pack did not return a JSON inventory');
  const parsed = JSON.parse(text.slice(start));
  const packages = Array.isArray(parsed) ? parsed : Object.values(parsed ?? {});
  const files = packages[0]?.files;
  if (packages.length !== 1 || !Array.isArray(files) || !files.length ||
      files.some((file) => typeof file?.path !== 'string' || !file.path)) {
    throw new Error('npm pack did not return one valid package inventory');
  }
  return files.map((f) => f.path.split('/').join(path.sep))
    .filter((rel) => { try { return fs.lstatSync(path.join(root, rel)).isFile(); } catch { return false; } });
}

/** Every file to copy, as { src, rel }. Linked plugins contribute their own repository's files. */
function validateScope(paths){
  if(!Array.isArray(paths)||new Set(paths).size!==paths.length)throw new Error('Duplicate or invalid snapshot scope');
  for(const value of paths){
    if(typeof value!=='string'||!value||value.startsWith('-')||value.includes('\\')||/[\x00-\x1f\x7f]/.test(value)||value.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('Invalid snapshot scope path: '+String(value));
  }
  return paths;
}
function withinScope(rel,scope){
  const unix=rel.split(path.sep).join('/');
  return scope.some(prefix=>unix===prefix||unix.startsWith(prefix+'/'));
}

export function buildSnapshot(root, { run = spawnSync, includePackage = true, sourceOnly = false, omitEnv = false, includePaths = [], excludePaths = [] } = {}) {
  validateScope(includePaths);validateScope(excludePaths);
  if((includePaths.length||excludePaths.length)&&!sourceOnly)throw new Error('Snapshot path scopes require --source-only');
  const own = new Set(listRepoFiles(root, run));
  if (includePackage) for (const rel of listPackageFiles(root, run)) own.add(rel);
  const entries = [...own].sort()
    .filter((rel) => !rel.startsWith(PLUGINS_REL + path.sep) && !rel.split(path.sep).includes('node_modules'))
    .map((rel) => ({ src: path.join(root, rel), rel }));
  const warnings = [];
  // The gate list is repo state that git ignores; the test node needs it to run the same gates.
  const gateConfig = path.join('.agent', 'skills', 'code-quality', 'config.json');
  if (fs.existsSync(path.join(root, gateConfig))) entries.push({ src: path.join(root, gateConfig), rel: gateConfig });
  const pluginsDir = path.join(root, PLUGINS_REL);
  if (fs.existsSync(pluginsDir)) {
    for (const name of fs.readdirSync(pluginsDir).sort()) {
      if (name.startsWith('.')) continue;
      const linkPath = path.join(pluginsDir, name);
      let real;
      try { real = fs.realpathSync(linkPath); } catch { warnings.push(`${name}: link target is missing; skipped`); continue; }
      if (!fs.existsSync(path.join(real, '.git'))) { warnings.push(`${name}: not a git repository; skipped rather than guessing which files are safe`); continue; }
      for (const rel of listRepoFiles(real, run)) entries.push({ src: path.join(real, rel), rel: path.join(PLUGINS_REL, name, rel) });
    }
  }
  const unique=new Map();
  for(const e of entries){
    if(unique.has(e.rel)&&unique.get(e.rel).src!==e.src)throw new Error('Conflicting snapshot destination: '+e.rel);
    unique.set(e.rel,e);
  }
  if(omitEnv&&!sourceOnly)throw new Error('--omit-env requires --source-only');
  const isEnv=e=>/(^|\/)\.env(?:\.[^/]+)?$|(^|\/)tr\.env$/.test(e.rel.split(path.sep).join('/'));
  const excluded=sourceOnly?[...unique.values()].filter(e=>isLiveBrainState(e.rel)):[];
  const excludedEnv=omitEnv?[...unique.values()].filter(e=>!isLiveBrainState(e.rel)&&isEnv(e)):[];
  const candidates=[...unique.values()].filter(e=>(!sourceOnly||!isLiveBrainState(e.rel))&&(!omitEnv||!isEnv(e)));
  for(const prefix of includePaths)if(!candidates.some(e=>withinScope(e.rel,[prefix])))throw new Error('Snapshot include path has no eligible files: '+prefix);
  const selected=candidates.filter(e=>(!includePaths.length||withinScope(e.rel,includePaths))&&!withinScope(e.rel,excludePaths));
  if(!selected.length)throw new Error('Snapshot source scope is empty');
  const excludedScope=candidates.length-selected.length;
  const denied=selected.filter(e=>{
    if(isDenied(e.rel))return true;
    const parts=e.rel.split(path.sep);
    const prefix=PLUGINS_REL.split(path.sep);
    if(prefix.every((p,i)=>parts[i]===p))return isDenied(parts.slice(prefix.length+1).join(path.sep));
    return false;
  }).map(e=>e.rel);
  return { entries:selected, denied, warnings, excludedLiveState:excluded.length, excludedEnv:excludedEnv.map(e=>e.rel).sort(), excludedScope };
}

export function manifestOf(entries) {
  return entries
    .map((e) => `${crypto.createHash('sha256').update(fs.readFileSync(e.src)).digest('hex')}  ${e.rel.split(path.sep).join('/')}`)
    .sort((a, b) => (a.slice(66) < b.slice(66) ? -1 : 1))
    .join('\n') + '\n';
}

/** Resolve the supported frozen installer before any remote write. */
export function snapshotInstallCommand(root){
  const manifest=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const locks=[['npm','npm-shrinkwrap.json'],['npm','package-lock.json'],['pnpm','pnpm-lock.yaml'],['yarn','yarn.lock'],['bun','bun.lock'],['bun','bun.lockb']].filter(([,name])=>fs.existsSync(path.join(root,name)));
  const managers=[...new Set(locks.map(([manager])=>manager))];
  const declared=manifest.packageManager;
  const manager=declared?.split('@')[0]??(managers.length===1?managers[0]:null);
  if(!manager||!managers.includes(manager)||(!declared&&managers.length!==1))throw new Error('Snapshot install requires one matching locked package manager');
  if(manager==='npm'&&(!declared||/^npm@\d+\.\d+\.\d+$/.test(declared)))return 'npm ci --include=dev --no-audit --no-fund';
  if(manager==='pnpm'&&/^pnpm@\d+\.\d+\.\d+$/.test(declared??''))return 'pnpm install --frozen-lockfile';
  throw new Error('Unsupported or unpinned snapshot package manager: '+manager);
}

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function repeatedFlags(args,name){
  const values=[];
  for(let i=0;i<args.length;i++)if(args[i]===name){
    if(!args[i+1]||args[i+1].startsWith('--'))throw new Error(name+' requires a relative path');
    values.push(args[++i]);
  }
  return values;
}

/** Resolve the node through Total Recall's recorded mesh access, never a guessed login. */
export function resolveTarget(args, run = spawnSync) {
  const host = flag(args, '--host');
  if (host) {
    if (!/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(host)) throw new Error('--host must be user@host');
    const [user, h] = host.split('@');
    return { user, host: h, port: Number(flag(args, '--port') || 22), identity: flag(args, '--identity') || null };
  }
  const node = flag(args, '--node');
  if (!node) throw new Error('snapshot needs --node <name> (recorded mesh access) or --host <user@host>');
  const r = run('total-recall', ['mesh', 'access', node], { encoding: 'utf8' });
  const text = String(r.stdout || '');
  const start = text.indexOf('{\n');
  let access = null;
  try { access = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch { /* reported below */ }
  if (r.status !== 0 || !access?.user || !access?.host) throw new Error(`No recorded mesh access for ${node}; record it with: total-recall mesh access ${node} --user <login>`);
  return { user: access.user, host: access.host, port: Number(access.port || 22), identity: access.identity_file || null };
}

export default function snapshot(args = [], { root = process.cwd(), run = spawnSync } = {}) {
  const repoRoot = String(run('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout || '').trim() || root;
  const name = flag(args, '--name') || `${path.basename(repoRoot)}-${new Date().toISOString().slice(0, 10)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('--name must begin with a letter or digit and contain only letters, digits, dot, dash and underscore');
  const sourceOnly=args.includes('--source-only');
  const omitEnv=args.includes('--omit-env');
  const includePaths=repeatedFlags(args,'--include-path'),excludePaths=repeatedFlags(args,'--exclude-path');
  if(sourceOnly&&!args.includes('--dry-run')&&!includePaths.length)throw new Error('Source-only transfer requires explicit --include-path scope');
  const committed=args.includes('--committed');
  validateScope(includePaths);validateScope(excludePaths);
  if(committed&&(!sourceOnly||!omitEnv||!includePaths.length||excludePaths.length||args.includes('--install')))
    throw new Error('Committed snapshots require full reviewed source-only scope, omit-env and no exclusions or install');
  const configRel='.agent/skills/code-quality/config.json';
  const commit=committed?inspectCommit(repoRoot,includePaths,configRel,{run,isDenied,isLiveBrainState}):null;
  const { entries, denied, warnings, excludedLiveState, excludedEnv, excludedScope } = commit
    ? {entries:[],denied:[],warnings:[],excludedLiveState:0,excludedEnv:[],excludedScope:0}
    : buildSnapshot(repoRoot, { run, sourceOnly, omitEnv, includePaths, excludePaths });
  if (denied.length) throw new Error(`Refusing to snapshot: secret-looking files are tracked or not ignored:\n  ${denied.join('\n  ')}`);
  const installCommand=args.includes('--install')?snapshotInstallCommand(repoRoot):null;
  if(installCommand){
    const paths=new Set(entries.map(e=>e.rel.split(path.sep).join('/')));
    const lockIncluded=installCommand.startsWith('pnpm ')?paths.has('pnpm-lock.yaml'):(paths.has('package-lock.json')||paths.has('npm-shrinkwrap.json'));
    if(!paths.has('package.json')||!lockIncluded)throw new Error('Snapshot install scope must include manifest and selected lockfile');
    if(installCommand.startsWith('pnpm ')&&fs.existsSync(path.join(repoRoot,'pnpm-workspace.yaml'))&&!paths.has('pnpm-workspace.yaml'))throw new Error('Snapshot install scope must include pnpm-workspace.yaml');
  }
  const result = { name, files: commit?.files.length??entries.length, bytes:commit?.bytes??entries.reduce((sum,e)=>sum+fs.statSync(e.src).size,0), warnings, sourceOnly, excludedLiveState, excludedEnv, includePaths, excludePaths, excludedScope, ...(installCommand?{installCommand}:{}), ...(commit?{committed:true,revision:commit.revision,tree:commit.tree,configDigest:commit.configDigest,objectCount:commit.objects.length}:{}) };
  if (args.includes('--dry-run')) return { ...result, dryRun: true };

  const target = resolveTarget(args, run);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'cq-snapshot-'));
  try {
    if(commit){
      const pack=packCommit(repoRoot,commit,{run});
      const packPath=path.join(stage,'commit.pack');
      fs.writeFileSync(packPath,pack,{mode:0o600});
      const configPath=path.join(stage,configRel);
      fs.mkdirSync(path.dirname(configPath),{recursive:true});
      fs.writeFileSync(configPath,commit.configBytes,{mode:0o600});
      entries.push({src:packPath,rel:'commit.pack'},{src:configPath,rel:configRel});
    }
    for (const e of commit?[]:entries) {
      const out = path.join(stage, e.rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.copyFileSync(e.src, out);
      const sourceStat = fs.statSync(e.src);
      fs.chmodSync(out, sourceStat.mode & 0o777);
      // Freshness gates compare source and bundle times. Copying in path order
      // must not make a current bundle appear older than its sources.
      fs.utimesSync(out, sourceStat.atime, sourceStat.mtime);
    }
    const manifest = manifestOf(entries.map(e=>({...e,src:path.join(stage,e.rel)})));
    if(manifest!==manifestOf(entries))throw new Error('Source changed during snapshot capture');
    fs.writeFileSync(path.join(stage, 'source.sha256'), manifest);
    const ssh = ['ssh', '-o', 'BatchMode=yes', '-p', String(target.port), ...(target.identity ? ['-i', target.identity] : [])].join(' ');
    const dest = `tr-checks/${name}/`;
    const remote=(cmd,timeout=30000)=>run('ssh',['-o','BatchMode=yes','-p',String(target.port),...(target.identity?['-i',target.identity]:[]),`${target.user}@${target.host}`,cmd],{encoding:'utf8',timeout});
    const mk = remote(sourceOnly?`umask 077; mkdir -p tr-checks && mkdir -m 700 ${dest}`:`mkdir -p ${dest}`);
    if (mk.status !== 0) throw new Error(`Could not prepare ${dest} on ${target.host}: ${(mk.stderr || '').trim()}`);
    // --delete keeps the node copy identical to the source list; node_modules installed there are preserved.
    const rs = run('rsync', ['-a', '--no-owner', '--no-group', ...(sourceOnly?[]:['--delete']), '--exclude', 'node_modules', '-e', ssh, `${stage}/`, `${target.user}@${target.host}:${dest}`], { encoding: 'utf8',timeout:180000 });
    if (rs.status !== 0) throw new Error(`rsync to ${target.host} failed: ${(rs.stderr || '').trim()}`);
    const checked=remote(`cd ${dest} && if command -v sha256sum >/dev/null 2>&1; then sha256sum -c --quiet source.sha256; else shasum -a 256 -c --quiet source.sha256; fi`,120000);
    if(checked.status!==0)throw new Error(`Remote source manifest verification failed on ${target.host}`);
    result.verified=true;
    if (args.includes('--install')) {
      // The snapshot carries source only; the gates need the dependencies installed beside it.
      const inst = remote(`export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; cd ${dest} && ${installCommand}`,840000);
      if (inst.status !== 0) throw new Error(`Frozen dependency install on ${target.host} failed: ${(inst.stderr || inst.stdout || '').trim().slice(-400)}`);
      result.installed = true;
    }
    return { ...result, node: `${target.user}@${target.host}`, dest: `~/${dest}`, manifestSha256: crypto.createHash('sha256').update(manifest).digest('hex') };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
