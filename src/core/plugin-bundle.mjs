/**
 * Plugin bundles — the unit a node sends to a mesh peer.
 *
 * A bundle is plain JSON (no tar dependency) carrying every regular file of a
 * plugin, base64-encoded, plus a SHA-256 content hash computed over a canonical
 * ordering. The receiver recomputes the hash from the bytes it actually wrote
 * and refuses the install on any mismatch, so a truncated or altered transfer
 * can never become an installed plugin.
 *
 * Format contract (v1, unchanged): the hash covers file paths and bytes, not file modes. Modes travel as a
 * request (masked to 0o755) and are not authenticated; trust in a bundle comes from its advertised hash and
 * source. Changing that would be a new bundle format version and is intentionally out of scope.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBrainState } from './brain-state.mjs';
import { isPrivateReleasePath, releaseFiles } from './npm-pack-inventory.mjs';

export const BUNDLE_FORMAT = 'tr-plugin-bundle/1';
export const MAX_BUNDLE_FILES = 200;
export const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;

const SKIP_DIRS = new Set(['.git', 'node_modules']);

/**
 * List a plugin's files in canonical order.
 * Brain-local state, dotfiles, `.git/`, `node_modules/` and symlinks are excluded: they are either
 * local state or a way to smuggle a path outside the plugin.
 * @returns {Array<{ path: string, abs: string, size: number, mode: number }>}
 */
export function listPluginFiles(pluginDir) {
  const root = fs.realpathSync(pluginDir);
  const packagePath = path.join(root, 'package.json');
  const packageStat = fs.lstatSync(packagePath, { throwIfNoEntry: false });
  if (packageStat && !packageStat.isFile()) throw new Error('Plugin package.json must be a regular file');
  const pkg = packageStat ? JSON.parse(fs.readFileSync(packagePath, 'utf8')) : null;
  if (pkg && Object.hasOwn(pkg, 'files')) {
    if (!Array.isArray(pkg.files) || pkg.files.some(f => typeof f !== 'string' || !f.trim())) {
      throw new Error('Plugin package.json files must be an array of nonempty strings');
    }
    const files = releaseFiles(root);
    if (!files.includes('plugin.json')) throw new Error('Plugin release inventory must include plugin.json');
    return files.map(rel => {
      assertSafeRelativePath(rel);
      const abs = path.join(root, ...rel.split('/'));
      const stat = fs.lstatSync(abs);
      if (!stat.isFile() || fs.realpathSync(abs) !== abs) {
        throw new Error(`Plugin release file is not a regular in-root file: ${rel}`);
      }
      return { path: rel, abs, size: stat.size, mode: stat.mode & 0o777 };
    });
  }
  return listLegacyPluginFiles(root);
}

// Historical inventory, for checking old installation receipts only. Never use
// this to bypass the portable inventory when distributing an explicit package.
function listLegacyPluginFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (isBrainState(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        const stat = fs.lstatSync(abs);
        if (!stat.isFile()) continue;
        out.push({
          path: rel,
          abs,
          size: stat.size,
          mode: stat.mode & 0o777
        });
      }
    }
  };
  walk(root);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

const BRICK_ROOT_FILES = /^LICENSE[^/]*$/i;

/**
 * Files a plugin distributes to one audience.
 *
 * `host` is the portable release inventory (or the legacy inventory when no files contract is declared).
 * `brick` is the host-free capability only: the directory holding
 * `capability.entry`, plus LICENSE. package.json is regenerated with only its
 * runtime fields, and the README is left behind because it documents the host. The UI, the CLI
 * handler and the host manifest never leave with a brick, so a vendored copy
 * has no UI and no path back to Total Recall. Its plugin.json and package.json
 * are reduced copies, returned as `data` rather than read from disk.
 * @returns {Array<{ path: string, abs: string, size: number, mode: number, data?: Buffer }>}
 */
export function pluginBundleFiles(pluginDir, { audience = 'host' } = {}) {
  const files = listPluginFiles(pluginDir);
  if (audience === 'host') return files;
  if (audience !== 'brick') throw new Error(`Unknown bundle audience '${audience}'`);
  const root = fs.realpathSync(pluginDir);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const entry = manifest.capability?.entry;
  if (typeof entry !== 'string') throw new Error(`Plugin '${manifest.id}' declares no capability.entry, so it cannot be vendored as a brick`);
  const capDir = path.posix.dirname(entry);
  const inCap = (p) => (capDir === '.' ? p === entry : p.startsWith(`${capDir}/`));
  const kept = files.filter((f) => f.path.split('/')[0] !== 'ui' && (inCap(f.path) || BRICK_ROOT_FILES.test(f.path)));
  if (!kept.some((f) => f.path === entry)) throw new Error(`capability.entry '${entry}' does not exist in plugin '${manifest.id}'`);
  const reduced = Buffer.from(`${JSON.stringify({
    id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description,
    brick: true, capability: manifest.capability,
    ...(manifest.requires ? { requires: manifest.requires } : {})
  }, null, 2)}\n`);
  const generated = [{ path: 'plugin.json', abs: null, size: reduced.length, mode: 0o644, data: reduced }];
  const pkgFile = path.join(root, 'package.json');
  if (fs.existsSync(pkgFile)) {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    const runtime = {};
    for (const k of ['name', 'version', 'type', 'description', 'license', 'dependencies']) if (pkg[k] !== undefined) runtime[k] = pkg[k];
    // A capability that declares its own dependencies keeps only those: the plugin's other
    // dependencies serve the host side (routes, CLI) and never leave with the brick.
    const own = manifest.capability.dependencies;
    if (own !== undefined) {
      if (!Array.isArray(own) || own.some((d) => typeof d !== 'string')) throw new Error(`Plugin '${manifest.id}' capability.dependencies must be an array of package names`);
      const missing = own.filter((d) => !pkg.dependencies?.[d]);
      if (missing.length) throw new Error(`Plugin '${manifest.id}' capability.dependencies names packages its package.json does not depend on: ${missing.join(', ')}`);
      const kept = Object.fromEntries(own.map((d) => [d, pkg.dependencies[d]]));
      if (Object.keys(kept).length) runtime.dependencies = kept; else delete runtime.dependencies;
    }
    const data = Buffer.from(`${JSON.stringify(runtime, null, 2)}\n`);
    generated.push({ path: 'package.json', abs: null, size: data.length, mode: 0o644, data });
  }
  return [...kept, ...generated]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function hashEntries(entries) {
  const h = crypto.createHash('sha256');
  for (const e of entries) {
    h.update(e.path);
    h.update('\0');
    h.update(String(e.data.length));
    h.update('\0');
    h.update(e.data);
  }
  return h.digest('hex');
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scaffold = path.join(packageRoot, 'scaffold/.agent/skills/total-recall/plugins');
const inventory = path.join(packageRoot, 'scripts/scaffold-plugins.json');

// Only Core's built-in scaffold was already packed and pinned at build time.
// Never use this shortcut for installed plugins, editable sources or exports.
function pinnedEntries(root) {
  const prefix = path.basename(root) + '/';
  const pins = JSON.parse(fs.readFileSync(inventory, 'utf8'));
  const files = Object.keys(pins).filter(key => key.startsWith(prefix)).sort().map(key => {
    const rel = key.slice(prefix.length);
    assertSafeRelativePath(rel);
    if (isPrivateReleasePath(rel) || rel.split('/').includes('node_modules')) throw new Error('Unsafe scaffold file: ' + rel);
    const abs = path.join(root, rel);
    const stat = fs.lstatSync(abs);
    if (!stat.isFile() || fs.realpathSync(abs) !== abs) throw new Error('Invalid scaffold file: ' + rel);
    return { abs, path: rel, mode: stat.mode & 0o777 };
  });
  if (!files.some(file => file.path === 'plugin.json')) throw new Error('Missing scaffold inventory for ' + prefix);
  const entries = readEntries(root, files);
  for (const entry of entries) {
    if (crypto.createHash('sha256').update(entry.data).digest('hex') !== pins[prefix + entry.path]) {
      throw new Error('Scaffold hash mismatch: ' + prefix + entry.path);
    }
  }
  return entries;
}

/** Snapshot public source bytes before any recipient directory is written. */
export function readPluginEntries(pluginDir) {
  const root = fs.realpathSync(pluginDir);
  if (path.dirname(root) === scaffold && fs.existsSync(inventory)) return pinnedEntries(root);
  return readEntries(root, listPluginFiles(root));
}

function readEntries(root, files) {
  return files.map((f) => {
    const rel = path.relative(root, fs.realpathSync(f.abs));
    if (rel.split(path.sep).join('/') !== f.path) {
      throw new Error(`Plugin source changed or escapes its root: ${f.path}`);
    }
    const fd = fs.openSync(f.abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error(`Plugin source is not a regular file: ${f.path}`);
      return { path: f.path, mode: f.mode, data: fs.readFileSync(fd) };
    } finally {
      fs.closeSync(fd);
    }
  });
}

function assertDistributionInventory(files) {
  for (const file of files) {
    assertSafeRelativePath(file.path);
    if (isPrivateReleasePath(file.path)) {
      throw new Error(`Plugin distribution contains a private file: ${file.path}; declare a portable package files inventory before sharing`);
    }
  }
}

/** SHA-256 over a plugin directory's canonical file list. */
export function hashPluginDir(pluginDir, { distribution = false } = {}) {
  const root = fs.realpathSync(pluginDir);
  const files = listPluginFiles(root);
  if (distribution) assertDistributionInventory(files);
  const entries = readEntries(root, files);
  return {
    sha256: hashEntries(entries),
    file_count: entries.length,
    size_bytes: entries.reduce((n, e) => n + e.data.length, 0)
  };
}

/** Match an existing installation receipt, including the pre-allowlist digest.
 * Legacy fallback checks all historically included bytes, not a subset. */
export function matchesInstalledPluginHash(pluginDir, expectedSha256) {
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) return false;
  if (hashPluginDir(pluginDir).sha256 === expectedSha256) return true;
  const root = fs.realpathSync(pluginDir);
  return hashEntries(readEntries(root, listLegacyPluginFiles(root))) === expectedSha256;
}

/** Pack a plugin directory into a transferable bundle. */
export function packPlugin(pluginDir, manifest) {
  const root = fs.realpathSync(pluginDir);
  const files = listPluginFiles(root);
  assertDistributionInventory(files);
  if (files.length > MAX_BUNDLE_FILES) {
    throw new Error(`Plugin has ${files.length} files; the limit is ${MAX_BUNDLE_FILES}`);
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total > MAX_BUNDLE_BYTES) {
    throw new Error(`Plugin is ${total} bytes; the limit is ${MAX_BUNDLE_BYTES}`);
  }
  const entries = readEntries(root, files);
  if (entries.reduce((n, e) => n + e.data.length, 0) > MAX_BUNDLE_BYTES) {
    throw new Error('Plugin exceeds the size limit');
  }
  return {
    format: BUNDLE_FORMAT,
    id: manifest.id,
    version: manifest.version,
    sha256: hashEntries(entries),
    files: entries.map((e) => ({ path: e.path, mode: e.mode, data_b64: e.data.toString('base64') }))
  };
}

function assertSafeRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 512) throw new Error('Bundle file path is empty or too long');
  if (p.includes('\\') || p.includes('\0')) throw new Error(`Bundle file path '${p}' contains a forbidden character`);
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new Error(`Bundle file path '${p}' is absolute`);
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new Error(`Bundle file path '${p}' is not a plain relative path`);
  }
}

/**
 * Decode and check a bundle without touching the filesystem.
 * @returns {{ id: string, version: string, sha256: string, entries: Array<{path:string, mode:number, data:Buffer}> }}
 */
export function decodeBundle(bundle, { expectedSha256 } = {}) {
  if (!bundle || typeof bundle !== 'object' || bundle.format !== BUNDLE_FORMAT) {
    throw new Error('Not a Total Recall plugin bundle');
  }
  if (!Array.isArray(bundle.files) || bundle.files.length === 0) throw new Error('Bundle contains no files');
  if (bundle.files.length > MAX_BUNDLE_FILES) throw new Error('Bundle exceeds the file limit');

  const seen = new Set();
  let total = 0;
  const entries = bundle.files.map((f) => {
    assertSafeRelativePath(f?.path);
    if (isPrivateReleasePath(f.path)) throw new Error(`Bundle contains private file: ${f.path}`);
    if (seen.has(f.path)) throw new Error(`Bundle lists '${f.path}' twice`);
    seen.add(f.path);
    const data = Buffer.from(String(f.data_b64 || ''), 'base64');
    total += data.length;
    if (total > MAX_BUNDLE_BYTES) throw new Error('Bundle exceeds the size limit');
    return { path: f.path, mode: Number.isInteger(f.mode) ? f.mode & 0o755 : 0o644, data };
  });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  if (!seen.has('plugin.json')) throw new Error('Bundle has no plugin.json');

  const sha256 = hashEntries(entries);
  if (sha256 !== bundle.sha256) {
    throw new Error(`Bundle content hash mismatch (declared ${bundle.sha256}, actual ${sha256})`);
  }
  if (expectedSha256 && sha256 !== expectedSha256) {
    throw new Error(`Bundle content hash ${sha256} does not match the advertised ${expectedSha256}`);
  }
  return { id: bundle.id, version: bundle.version, sha256, entries };
}

/**
 * Write decoded entries into `<pluginsDir>/<id>` atomically: files go to a
 * dot-prefixed staging dir (invisible to discovery) that is renamed into place.
 */
export function writeEntriesAtomic(pluginsDir, id, entries) {
  // This helper is also called directly for local copies, without decodeBundle.
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(id)) throw new Error('Invalid plugin id');
  for (const e of entries) {
    assertSafeRelativePath(e.path);
    if (isBrainState(e.path)) throw new Error(`Bundle contains brain-local state: ${e.path}`);
  }
  fs.mkdirSync(pluginsDir, { recursive: true });
  const dest = path.join(pluginsDir, id);
  if (fs.existsSync(dest)) throw new Error(`Plugin '${id}' is already installed at ${dest}`);
  const staging = path.join(pluginsDir, `.staging-${id}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    for (const e of entries) {
      const target = path.join(staging, ...e.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, e.data, { mode: e.mode });
    }
    fs.renameSync(staging, dest);
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  return dest;
}

const REPLACED_PREFIX = '.replaced-';
const STALE_REPLACED_MS = 10 * 60 * 1000;

/**
 * Finish or undo a replacement that stopped part-way. A copy set aside by
 * `replacePluginAtomic` is the last complete install: when the plugin directory
 * is missing it is moved back. Leftover set-aside copies are removed only once
 * they are old enough that no replacement can still be using them.
 * @returns {{ restored: string|null, removed: string[] }}
 */
export function recoverInterruptedReplace(pluginsDir, id, { now = Date.now() } = {}) {
  const result = { restored: null, removed: [] };
  if (!fs.existsSync(pluginsDir)) return result;
  const dest = path.join(pluginsDir, id);
  const asides = fs.readdirSync(pluginsDir)
    .filter((name) => name.startsWith(`${REPLACED_PREFIX}${id}-`) && /^[0-9a-f]{8}$/.test(name.slice(`${REPLACED_PREFIX}${id}-`.length)))
    .map((name) => ({ name, full: path.join(pluginsDir, name), mtime: fs.statSync(path.join(pluginsDir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  if (!fs.lstatSync(dest, { throwIfNoEntry: false }) && asides.length) {
    const newest = asides.shift();
    fs.renameSync(newest.full, dest);
    result.restored = newest.name;
  }
  for (const aside of asides) {
    if (now - aside.mtime < STALE_REPLACED_MS) continue;
    fs.rmSync(aside.full, { recursive: true, force: true });
    result.removed.push(aside.name);
  }
  return result;
}

/**
 * Replace an installed copy with the files of `sourceDir`, keeping the entries
 * named in `preserve` (installed dependencies by default).
 *
 * The new files are staged in a directory discovery ignores. The installed copy
 * is renamed aside, the stage is renamed into place and the preserved entries
 * are moved across, so the plugin directory is never a mix of two versions. Any
 * failure puts the previous copy back. A process that dies between the renames
 * leaves the previous copy set aside for `recoverInterruptedReplace`.
 *
 * Synchronous and free of the SSSS operation service: required plugins are
 * refreshed during bootstrap, before the kernel can write a record.
 */
export function replacePluginAtomic(sourceDir, pluginsDir, id, { preserve = ['node_modules'], rename = fs.renameSync } = {}) {
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(id)) throw new Error('Invalid plugin id');
  const dest = path.join(pluginsDir, id);
  const stat = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!stat) throw new Error(`Plugin '${id}' is not installed at ${dest}`);
  // A link is its owner's checkout. Replacing it would move that repository aside.
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`Plugin '${id}' is linked or not a directory and cannot be replaced in place`);
  const entries = readPluginEntries(sourceDir);
  for (const e of entries) {
    assertSafeRelativePath(e.path);
    if (isBrainState(e.path)) throw new Error(`Plugin source contains brain-local state: ${e.path}`);
  }
  if (!entries.some((e) => e.path === 'plugin.json')) throw new Error(`Plugin source ${sourceDir} has no plugin.json`);
  const suffix = crypto.randomBytes(4).toString('hex');
  const staging = path.join(pluginsDir, `.staging-${id}-${suffix}`);
  const aside = path.join(pluginsDir, `${REPLACED_PREFIX}${id}-${suffix}`);
  try {
    for (const e of entries) {
      const target = path.join(staging, ...e.path.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, e.data, { mode: e.mode });
    }
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  rename(dest, aside);
  const moved = [];
  try {
    rename(staging, dest);
    for (const name of preserve) {
      const from = path.join(aside, name);
      if (!fs.lstatSync(from, { throwIfNoEntry: false })) continue;
      rename(from, path.join(dest, name));
      moved.push(name);
    }
  } catch (err) {
    // Put the previous copy back exactly as it was, preserved entries included.
    for (const name of moved) fs.renameSync(path.join(dest, name), path.join(aside, name));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
    fs.renameSync(aside, dest);
    throw err;
  }
  fs.rmSync(aside, { recursive: true, force: true });
  return dest;
}

/** Copy a local plugin directory into `pluginsDir` atomically (same exclusions as bundles). */
export function copyPluginAtomic(sourceDir, pluginsDir, id) {
  const entries = readPluginEntries(sourceDir);
  return writeEntriesAtomic(pluginsDir, id, entries);
}
