/** Isolated native pnpm 12 project-workspace candidate preparation. No live writes. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { pnpmProjectTreeMatchesLock } from './ensure-dependencies.mjs';
import { pnpmStagePrefix, registerNpmStage, markNpmInstallerComplete, pauseVerifiedPnpmStage, claimVerifiedPnpmStage } from './npm-stage-recovery.mjs';

const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lifecycle = ['preinstall','install','postinstall','prepublish','preprepare','prepare','postprepare'];
const physical = file => stat(file)?.isDirectory() && fs.realpathSync(file) === file;
const readRegular = file => {
  if (!stat(file)?.isFile() || fs.realpathSync(file) !== file) throw new Error('Nonregular staging input: ' + file);
  return fs.readFileSync(file);
};
const supportedPattern = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\/\*)?$/;

function members(root, workspace) {
  if (!Array.isArray(workspace.packages) || !workspace.packages.length) throw new Error('Expected explicit workspace packages');
  const result = new Set(['.']);
  for (const pattern of workspace.packages) {
    if (typeof pattern !== 'string' || !supportedPattern.test(pattern) || pattern.split('/').includes('node_modules')) throw new Error('Unsupported workspace pattern: ' + pattern);
    const glob = pattern.endsWith('/*');
    const base = path.join(root, glob ? pattern.slice(0,-2) : pattern);
    if (!physical(base)) throw new Error('Nonphysical workspace directory: ' + base);
    const candidates = glob ? fs.readdirSync(base).filter(name => !name.startsWith('.') && name !== 'node_modules').map(name => path.join(base,name)) : [base];
    for (const dir of candidates) {
      if (!stat(path.join(dir,'package.json'))) continue;
      if (!physical(dir)) throw new Error('Nonphysical workspace member: ' + dir);
      result.add(path.relative(root,dir).split(path.sep).join('/'));
    }
  }
  return [...result].sort();
}

export function preparePnpmWorkspaceStage(root, { replacements = new Map(), stageParent, resumeStage } = {}) {
  root = fs.realpathSync(root);
  const workspaceFile = 'pnpm-workspace.yaml';
  const workspace = YAML.parse(readRegular(path.join(root,workspaceFile)).toString());
  const manifest = JSON.parse(readRegular(path.join(root,'package.json')));
  if (!/^pnpm@12\.\d+\.\d+$/.test(manifest.packageManager || '') || manifest.workspaces ||
      workspace?.virtualStoreType !== 'project' || (workspace.nodeLinker ?? 'isolated') !== 'isolated') throw new Error('Unsupported native pnpm workspace layout');
  if (workspace.patchedDependencies || workspace.configDependencies || workspace.pnpmfile || workspace.globalPnpmfile ||
      manifest.pnpm?.patchedDependencies || manifest.pnpm?.configDependencies) throw new Error('Custom pnpm staging inputs require explicit support');
  const workspaces = members(root,workspace);
  const inputs = new Map();
  const trees = new Map();
  const capture = rel => inputs.set(rel, readRegular(path.join(root,rel)));
  capture(workspaceFile);
  capture('pnpm-lock.yaml');
  for (const rel of workspaces) {
    const dir = path.join(root,rel);
    const file = path.join(rel,'package.json');
    capture(file);
    const pkg = JSON.parse(inputs.get(file));
    if (lifecycle.some(key => pkg.scripts?.[key]) || stat(path.join(dir,'binding.gyp')) || pkg.bin || pkg.directories?.bin) {
      throw new Error('Workspace lifecycle or binaries require explicit staging support: ' + rel);
    }
    for (const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies']) {
      for (const value of Object.values(pkg[field] ?? {})) {
        if (typeof value !== 'string' || /^(file:|link:|portal:|patch:|\.\.?\/|\/)/i.test(value)) throw new Error('Unsupported local dependency: ' + rel);
      }
    }
    for (const config of ['.pnpmfile.cjs','pnpmfile.cjs','.pnpmfile.mjs']) {
      if (stat(path.join(dir,config))) throw new Error('Custom pnpm hooks require explicit staging support: ' + rel);
    }
    const config = path.join(rel,'.npmrc');
    if (stat(path.join(root,config))) capture(config);
    const tree = path.join(rel,'node_modules');
    const current = stat(path.join(root,tree));
    if (current && !physical(path.join(root,tree))) throw new Error('Nonphysical live dependency tree: ' + rel);
    trees.set(tree,current ? [current.dev,current.ino] : null);
  }
  for (const [rel,bytes] of replacements) {
    if (!inputs.has(rel) || !(rel === workspaceFile || rel.endsWith('package.json'))) throw new Error('Unsupported candidate replacement: ' + rel);
    if (rel === workspaceFile) {
      const next = YAML.parse(String(bytes));
      // Only exact override changes belong in a fleet update; preserve install policy.
      const {overrides: previousOverrides, ...before} = workspace;
      const {overrides: nextOverrides, ...after} = next;
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Candidate changes workspace install policy');
    } else {
      const original = JSON.parse(inputs.get(rel)), next = JSON.parse(String(bytes));
      const allowed = new Set(['dependencies','devDependencies','optionalDependencies','peerDependencies','overrides']);
      for (const key of new Set([...Object.keys(original),...Object.keys(next)])) {
        if (!allowed.has(key) && JSON.stringify(original[key]) !== JSON.stringify(next[key])) throw new Error('Candidate changes non-dependency manifest field: ' + key);
      }
    }
  }
  const checkInputs = () => {
    if (JSON.stringify(members(root,workspace)) !== JSON.stringify(workspaces)) throw new Error('Workspace membership changed during staging');
    for (const [rel,bytes] of inputs) if (digest(readRegular(path.join(root,rel))) !== digest(bytes)) throw new Error('Staging input changed: ' + rel);
    for (const [rel,identity] of trees) {
      const current = stat(path.join(root,rel));
      if (JSON.stringify(current ? [current.dev,current.ino] : null) !== JSON.stringify(identity) ||
          (current && !physical(path.join(root,rel)))) throw new Error('Live dependency tree changed: ' + rel);
    }
    for (const rel of workspaces) {
      const config = path.join(rel,'.npmrc');
      if (!inputs.has(config) && stat(path.join(root,config))) throw new Error('New npm configuration: ' + rel);
      for (const name of ['.pnpmfile.cjs','pnpmfile.cjs','.pnpmfile.mjs','binding.gyp']) if (stat(path.join(root,rel,name))) throw new Error('New staging input: ' + name);
    }
  };
  const parent = stageParent ?? path.dirname(root);
  if (!path.isAbsolute(parent) || !physical(parent)) throw new Error('Unsafe pnpm stage parent');
  if (resumeStage && replacements.size) throw new Error('Cannot resume a candidate with changed dependency pins');
  const stage = resumeStage ?? fs.mkdtempSync(path.join(parent,pnpmStagePrefix(root)));
  if (path.dirname(stage)!==parent || !path.basename(stage).startsWith(pnpmStagePrefix(root)) || !physical(stage)) throw new Error('Unsafe pnpm candidate location');
  const stageIdentity=fs.lstatSync(stage);
  let ownedStage=!resumeStage;
  const checkStage=()=>{
    const current=stat(stage);
    if (!current || current.dev!==stageIdentity.dev || current.ino!==stageIdentity.ino || !physical(stage) ||
        (process.platform!=='win32' && (current.uid!==process.getuid() || (current.mode&0o077)))) throw new Error('Owned pnpm stage changed: '+stage);
  };
  try {
    if (resumeStage) {
      claimVerifiedPnpmStage(stage,root,parent);
      ownedStage=true;
      checkStage();
      for (const [rel,bytes] of inputs) {
        if (!readRegular(path.join(stage,rel)).equals(bytes)) throw new Error('Paused pnpm input changed: '+rel);
      }
    } else {
      registerNpmStage(stage,root);
      for (const [rel,bytes] of inputs) {
        const dest = path.join(stage,rel);
        fs.mkdirSync(path.dirname(dest),{recursive:true,mode:0o700});
        fs.writeFileSync(dest,replacements.get(rel) ?? bytes,{flag:'wx',mode:0o600});
      }
    }
    checkInputs();
    const checkCandidateInputs = () => {
      checkStage();
      for (const [rel,bytes] of inputs) {
        if (rel === 'pnpm-lock.yaml') continue;
        const expected = Buffer.from(replacements.get(rel) ?? bytes);
        if (!readRegular(path.join(stage,rel)).equals(expected)) throw new Error('Installer modified candidate input: '+rel);
      }
    };
    const checkCandidatePolicy = () => {
      checkCandidateInputs();
      if (JSON.stringify(members(stage,workspace))!==JSON.stringify(workspaces)) throw new Error('Candidate workspace membership changed');
      for (const rel of workspaces) {
        const config=path.join(rel,'.npmrc');
        if (!inputs.has(config) && stat(path.join(stage,config))) throw new Error('Unexpected candidate npm configuration: '+rel);
        for (const name of ['.pnpmfile.cjs','pnpmfile.cjs','.pnpmfile.mjs','binding.gyp']) if (stat(path.join(stage,rel,name))) throw new Error('Unexpected candidate staging input: '+name);
      }
    };
    if (resumeStage) checkCandidatePolicy();
    return {root,stage,workspaces,trees,resumed:Boolean(resumeStage),checkInputs,checkCandidateInputs:checkCandidatePolicy,checkStage,
      markInstallerComplete:()=>{checkStage();markNpmInstallerComplete(stage,root);},
      pauseVerified:()=>{checkStage();checkInputs();checkCandidatePolicy();pauseVerifiedPnpmStage(stage,root);},dispose:()=>{
      if (stat(path.join(root,'.total-recall-pnpm-promotion.json'))) throw new Error('Pending promotion journal; preserve candidate and backups');
      checkStage();
      fs.rmSync(stage,{recursive:true,force:false});
    }};
  } catch (error) {
    if (!ownedStage) throw error;
    try { checkStage(); fs.rmSync(stage,{recursive:true,force:false}); }
    catch (cleanup) { throw new AggregateError([error,cleanup],'Staging failed; stage identity or cleanup unverified'); }
    throw error;
  }
}

export async function validatePnpmWorkspaceStage(prepared, { verify = pnpmProjectTreeMatchesLock } = {}) {
  prepared.checkInputs();
  prepared.checkStage();
  const {stage,workspaces} = prepared;
  const manifest = JSON.parse(readRegular(path.join(stage,'package.json')));
  if (!await verify(stage,manifest)) throw new Error('Staged pnpm graph or importer verification failed');
  // Relocation must not leave a link pointing at the disposable candidate.
  const walk = dir => {
    for (const entry of fs.readdirSync(dir,{withFileTypes:true})) {
      const file = path.join(dir,entry.name);
      if (entry.isSymbolicLink()) {
        const link = fs.readlinkSync(file), resolved = fs.realpathSync(file);
        if (path.isAbsolute(link) || !resolved.startsWith(stage+path.sep)) throw new Error('Nonrelocatable candidate link: ' + file);
      } else if (entry.isDirectory()) walk(file);
      else if (!entry.isFile()) throw new Error('Unsupported candidate entry: ' + file);
    }
  };
  for (const rel of workspaces) {
    const dir = path.join(stage,rel,'node_modules');
    if (stat(dir)) {
      if (!physical(dir)) throw new Error('Nonphysical candidate dependency tree: ' + rel);
      walk(dir);
    }
  }
  prepared.checkInputs();
  prepared.checkStage();
  return true;
}

/** Budget a verified candidate by its copy footprint, not its compressed or
 * hard-linked source allocation. Include directory/metadata headroom. */
export function pnpmCandidateCopyBytes(prepared, destination) {
  prepared.checkStage();
  const destinationBlock=fs.statfsSync(destination).bsize;
  if (!Number.isSafeInteger(destinationBlock) || destinationBlock<=0) throw new Error('Unknown destination block size');
  const block=Math.max(4096,destinationBlock);
  let bytes = 0;
  const walk = file => {
    const entry = fs.lstatSync(file);
    const size = entry.isFile() ? entry.size : 0;
    if (!Number.isSafeInteger(size) || size<0) throw new Error('Unknown candidate entry size');
    if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) throw new Error('Unsupported candidate entry: '+file);
    bytes += block + Math.ceil(size/block)*block;
    if (!Number.isSafeInteger(bytes)) throw new Error('Unknown candidate copy size');
    if (entry.isDirectory()) for (const name of fs.readdirSync(file)) walk(path.join(file,name));
  };
  for (const rel of prepared.workspaces) {
    const tree = path.join(prepared.stage,rel,'node_modules');
    if (stat(tree)) walk(tree);
  }
  if (!bytes) throw new Error('Empty pnpm candidate');
  return bytes;
}

/** Copy only validated dependency trees into an owned, same-volume stage.
 * Preserve relative symlinks; never copy the external owner marker or source. */
export function copyPnpmWorkspaceTrees(external, local) {
  if (external.root!==local.root || JSON.stringify(external.workspaces)!==JSON.stringify(local.workspaces) ||
      fs.statSync(local.stage).dev!==fs.statSync(local.root).dev) throw new Error('Incompatible local promotion stage');
  external.checkInputs(); external.checkCandidateInputs();
  local.checkInputs(); local.checkCandidateInputs();
  for (const rel of local.workspaces) {
    const from=path.join(external.stage,rel,'node_modules'), to=path.join(local.stage,rel,'node_modules');
    if (stat(to)) throw new Error('Local staging tree already exists: '+rel);
    if (!stat(from)) continue;
    if (!physical(from)) throw new Error('Nonphysical external candidate tree: '+rel);
    fs.cpSync(from,to,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true,preserveTimestamps:true});
  }
  external.checkInputs(); external.checkCandidateInputs();
  local.checkInputs(); local.checkCandidateInputs();
}
