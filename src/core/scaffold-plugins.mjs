/**
 * The scaffold ships pinned copies of a few owner plugins (auth today) so a new
 * brain works before anything is installed. The pin must describe exactly what
 * the npm package carries: the plugin's own `npm pack` contents without tests,
 * plus its lockfile for reproducible installs. `.gitignore` is never part of it,
 * because npm drops it from every package.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isBrainState } from './brain-state.mjs';
import { discoverPlugins } from './plugin-loader.mjs';
import { parseNpmPackInventory } from './npm-pack-inventory.mjs';

export const TEST_PATTERNS = [/^test\//, /^tests\//, /(^|\/)[^/]+\.(spec|test)\.[cm]?[jt]sx?$/, /^vitest\.config\.[cm]?[jt]s$/];

export function isReleaseFile(rel) {
  const unix = rel.split(path.sep).join('/');
  if (unix === '.gitignore' || unix.endsWith('/.gitignore')) return false;
  if (unix.split('/').includes('node_modules')) return false;
  // Skill evaluation files are shipped assets and can participate in the owner's manifest.
  if (unix.startsWith('skills/') && unix.includes('/evals/')) return true;
  return !TEST_PATTERNS.some((re) => re.test(unix));
}

/** Files of one plugin that ship in the scaffold, relative to the plugin root. */
export function releaseFiles(pluginDir, run = spawnSync) {
  const r = run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pluginDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`npm pack --dry-run failed in ${pluginDir}: ${(r.stderr || '').trim().split('\n').pop() || r.error?.message}`);
  const expectedName = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).name;
  const packed = parseNpmPackInventory(r.stdout, expectedName).files.map(f => f.path);
  const files = new Set(packed.filter(isReleaseFile));
  for (const file of files) {
    if (path.isAbsolute(file) || file.split(/[\\/]/).some(part => ['..', '.agent', '.agents', '.ssss', '.tr'].includes(part)) || isBrainState(file)) throw new Error(`Plugin release contains private brain state or unsafe path: ${file}`);
  }
  if (fs.existsSync(path.join(pluginDir, 'package-lock.json'))) files.add('package-lock.json');
  return [...files].sort();
}

const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function releaseContent(file,rel) {
  const raw=fs.readFileSync(file);
  if(rel!=='package.json')return raw;
  const pkg=JSON.parse(raw);
  // Runtime bundles exclude tests and development installs; do not install a
  // complete extra host package merely to satisfy a stripped test dependency.
  delete pkg.devDependencies;
  return Buffer.from(JSON.stringify(pkg,null,2)+'\n');
}

/** Compare (and with write:true, update) the scaffold copies and the pin. */
export function syncScaffoldPlugins({ root, ids, write = false, run = spawnSync, sources = new Map(), preserveUnselected = false }) {
  const scaffoldPlugins = path.join(root, 'scaffold', '.agent', 'skills', 'total-recall', 'plugins');
  const lockFile = path.join(root, 'scripts', 'scaffold-plugins.json');
  const lock = preserveUnselected ? Object.fromEntries(
    Object.entries(JSON.parse(fs.readFileSync(lockFile, 'utf8'))).filter(([file]) => !ids.includes(file.split('/')[0])),
  ) : {};
  const changes = [];
  // Validate every owner before copying any source or replacing the release pin.
  const plans = ids.map(id => {
    const local = path.join(root, '.agent', 'skills', 'total-recall', 'plugins', id);
    const selected = sources.get(id) || (fs.existsSync(local) ? local : discoverPlugins(root).find(plugin => plugin.id === id && plugin.valid)?.dir);
    if (!selected) throw new Error(`Required default plugin ${id} is not installed`);
    const source = fs.realpathSync(selected);
    if (JSON.parse(fs.readFileSync(path.join(source, 'plugin.json'), 'utf8')).id !== id) {
      throw new Error('Plugin source identity does not match ' + id);
    }
    const files = releaseFiles(source, run);
    return { id, source, files };
  });
  for (const { id, source, files } of plans) {
    const target = path.join(scaffoldPlugins, id);
    for (const rel of files) {
      const from = path.join(source, rel);
      const to = path.join(target, rel);
      const content = releaseContent(from, rel);
      const sha = crypto.createHash('sha256').update(content).digest('hex');
      const mode = fs.statSync(from).mode & 0o111 ? 0o755 : 0o644;
      lock[`${id}/${rel}`] = sha;
      const exists = fs.existsSync(to);
      if (exists && digest(to) === sha && (fs.statSync(to).mode & 0o777) === mode) continue;
      changes.push({ file: `${id}/${rel}`, change: exists ? 'updated' : 'added' });
      if (write) {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, content);
        fs.chmodSync(to, mode);
      }
    }
    const keep = new Set(files);
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(abs); if (write && fs.readdirSync(abs).length === 0) fs.rmdirSync(abs); continue; }
        const rel = path.relative(target, abs).split(path.sep).join('/');
        if (!keep.has(rel)) { changes.push({ file: `${id}/${rel}`, change: 'removed' }); if (write) fs.rmSync(abs); }
      }
    };
    walk(target);
  }
  // The release gate reads the pin, so a stale pin is drift even when every copied file matches its source.
  if (!write && fs.existsSync(lockFile)) {
    const pinned = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    const stale = [...new Set([...Object.keys(pinned), ...Object.keys(lock)])].some(key => pinned[key] !== lock[key]);
    if (stale) changes.push({ file: 'scripts/scaffold-plugins.json', change: 'stale pin' });
  }
  if (write) fs.writeFileSync(path.join(root, 'scripts', 'scaffold-plugins.json'), `${JSON.stringify(Object.fromEntries(Object.entries(lock).sort()), null, 2)}\n`);
  return { changes, files: Object.keys(lock).length };
}

/**
 * The owner repository of each plugin, from the folders beside this one. A machine's installed
 * copy of a plugin can be older than its repository, and syncing from it would put old code
 * into the release, so an owner repository wins wherever one exists. A linked git worktree
 * is one branch of an owner, such as a review candidate, and is never the owner.
 * @returns {Map<string, string>} plugin id to folder
 */
export function findOwnerRepos(root) {
  const parent = path.dirname(path.resolve(root));
  const owners = new Map();
  let names = [];
  try { names = fs.readdirSync(parent).sort(); } catch { return owners; }
  for (const name of names) {
    const dir = path.join(parent, name);
    if (dir === path.resolve(root)) continue;
    if (fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isFile()) continue;
    try {
      const id = JSON.parse(fs.readFileSync(path.join(dir, 'plugin.json'), 'utf8')).id;
      if (id && !owners.has(id)) owners.set(id, dir);
    } catch { /* not a plugin repository */ }
  }
  return owners;
}
