/** Single-tree npm staging: never run npm ci over the live dependency tree. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { exchangeDirectories } from './atomic-directory.mjs';
import { npmStagePrefix, registerNpmStage } from './npm-stage-recovery.mjs';

const lifecycle = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const exists = file => fs.lstatSync(file, { throwIfNoEntry: false });
const plainPath = value => typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part !== 'node_modules') && !value.includes('\\');

// TypeScript/Vite can leave a cache-only node_modules directory in a hoisted
// npm workspace. It is not a second dependency tree. Permit only the known,
// inert cache shape; never follow links or accept package directories.
function hasNestedDependencies(workspaceRoot) {
  const dir = path.join(workspaceRoot, 'node_modules');
  const stat = exists(dir);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) return true;
  const cacheDirs = new Set(['.tmp', '.vite', '.vite/lock', '.vite-temp']);
  const inspect = (current, rel = '') => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const name = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory() && cacheDirs.has(name)) {
        if (inspect(path.join(current, entry.name), name)) return true;
      } else if (!(entry.isFile() && /^\.tmp\/tsconfig(?:\.[A-Za-z0-9_-]+)*\.tsbuildinfo$/.test(name))) {
        return true;
      }
    }
    return false;
  };
  return inspect(dir);
}

export function prepareNpmStage(root, lockfile, { targetRoot = root } = {}) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, lockfile), 'utf8'));
  if (!lock.packages || ![2,3].includes(lock.lockfileVersion)) throw new Error('Atomic dependency staging requires npm lockfile v2 or v3');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const inputs = new Map();
  const capture = rel => {
    const file = path.join(root, rel);
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) throw new Error('Unsupported symlinked staging input: ' + rel);
    inputs.set(rel, digest(file));
  };
  const checkManifest = (rel, pkg) => {
    if (lifecycle.some(name => pkg.scripts?.[name])) throw new Error('Project lifecycle scripts require explicit maintenance: ' + rel);
    if (exists(path.join(root, path.dirname(rel), 'binding.gyp'))) throw new Error('Project native lifecycle requires explicit maintenance: ' + rel);
    capture(rel);
  };
  checkManifest('package.json', manifest);
  capture(lockfile);
  if (exists(path.join(root, '.npmrc'))) capture('.npmrc');
  const live = path.join(targetRoot, 'node_modules');
  const initial = exists(live);
  if (initial && (!initial.isDirectory() || initial.isSymbolicLink())) throw new Error('Live dependency tree is not a real directory');
  const workspaces = new Set();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key) continue;
    if (!key.startsWith('node_modules/')) {
      if (!plainPath(key) || !entry || typeof entry !== 'object') throw new Error('Multiple dependency trees or non-local workspace paths require explicit maintenance: ' + key);
      const rel = key + '/package.json';
      const workspace = JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
      if (workspace.bin || workspace.directories?.bin) throw new Error('Workspace binaries require explicit maintenance: ' + key);
      checkManifest(rel, workspace);
      if (hasNestedDependencies(path.join(root, key)) || hasNestedDependencies(path.join(targetRoot, key))) throw new Error('Existing nested workspace dependency tree requires explicit maintenance: ' + key);
      workspaces.add(key);
    } else if (!entry.link && /^(file:|link:|workspace:|\.\.?\/|\/)/i.test(String(entry.resolved || ''))) {
      throw new Error('Local dependency requires explicit maintenance: ' + key);
    }
  }
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (entry.link && (!key.startsWith('node_modules/') || !workspaces.has(entry.resolved))) {
      throw new Error('Unverified workspace link: ' + key);
    }
  }
  // A workspace package may itself introduce a second dependency tree.
  // The lock and existing filesystem are both checked before staging.
  const checkInputs = ({ publishedSource = false } = {}) => {
    const current = exists(live);
    if (Boolean(initial) !== Boolean(current) || (current && (current.dev !== initial.dev || current.ino !== initial.ino || !current.isDirectory()))) {
      throw new Error('Live dependency tree changed during staging');
    }
    for (const [rel, before] of inputs) {
      if (digest(path.join(root, rel)) !== before) throw new Error('Dependency staging input changed during install: ' + rel);
      if (publishedSource && digest(path.join(targetRoot, rel)) !== before) throw new Error('Updated source differs from staged input: ' + rel);
    }
    for (const workspace of workspaces) if (hasNestedDependencies(path.join(root, workspace)) || hasNestedDependencies(path.join(targetRoot, workspace))) throw new Error('Nested workspace dependencies appeared during staging');
    if (!inputs.has('.npmrc') && (exists(path.join(root, '.npmrc')) || (publishedSource && exists(path.join(targetRoot, '.npmrc'))))) throw new Error('Project npm configuration appeared during staging');
  };
  const stage = fs.mkdtempSync(path.join(path.dirname(targetRoot), npmStagePrefix(targetRoot)));
  try {
    registerNpmStage(stage, targetRoot);
    for (const rel of inputs.keys()) {
      const dest = path.join(stage, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(root, rel), dest, fs.constants.COPYFILE_EXCL);
      if (rel === '.npmrc') fs.chmodSync(dest, 0o600);
      if (digest(dest) !== inputs.get(rel)) throw new Error('Dependency staging input changed while copying: ' + rel);
    }
    return { stage, lock, workspaces, checkInputs };
  } catch (error) { fs.rmSync(stage, { recursive: true, force: true }); throw error; }
}

export function validateNpmStage(root, prepared, { verify, stamp = () => {}, publishedSource = false }) {
  const { stage, lock, workspaces, checkInputs } = prepared;
  checkInputs({ publishedSource });
  const next = path.join(stage, 'node_modules'), live = path.join(root, 'node_modules');
  // npm legitimately omits node_modules when a lock contains only its root.
  if (!exists(next) && Object.keys(lock.packages).every(key => key === '')) fs.mkdirSync(next);
  const nextStat = exists(next), liveStat = exists(live);
  if (!nextStat?.isDirectory() || nextStat.isSymbolicLink()) throw new Error('Staged npm install did not create a real dependency tree');
  if (liveStat && (!liveStat.isDirectory() || liveStat.isSymbolicLink())) throw new Error('Live dependency tree is not a real directory');
  for (const workspace of workspaces) if (exists(path.join(stage, workspace, 'node_modules'))) throw new Error('Staging created a second workspace dependency tree');
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!entry.link) continue;
    const link = path.join(stage, key);
    if (!exists(link)?.isSymbolicLink() || path.isAbsolute(fs.readlinkSync(link)) ||
        fs.realpathSync(link) !== path.join(stage, entry.resolved)) throw new Error('Staged workspace link is not relocatable: ' + key);
  }
  if (!verify(stage)) throw new Error('Staged npm dependency versions do not match lockfile');
  stamp(next);
  checkInputs({ publishedSource });
  return { next, live, liveStat };
}

export function publishNpmStage(root, prepared, { verify, stamp, exchange = exchangeDirectories, publishedSource = true }) {
  const { next, live, liveStat } = validateNpmStage(root, prepared, { verify, stamp, publishedSource });
  if (liveStat) exchange(next, live);
  else fs.renameSync(next, live);
}
