import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';

const GENERATED_DIRECTORIES = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.turbo', '.vite', '.cache',
  '.vitest-tmp', '__pycache__', '.pytest_cache', '.venv',
]);
// These are compiled brain indexes and checker output. Vault documents and
// event stores can be authoritative even when an application ignores them.
const DERIVED_DIRECTORIES = new Set([
  '.agent/memory-derived',
  '.agent/skills/total-recall/memory-derived',
  '.agent/skills/code-quality/reports',
]);

export function disposablePatterns(local) {
  const result = local.git(['config', '--null', '--get-all', 'totalrecall.sweepDisposable']);
  if (result.status === 1 && !result.stdout && !result.stderr) return [];
  if (result.status !== 0) throw new Error('Could not read disposable path config');
  return result.stdout.split('\0').filter(Boolean).map(value => {
    const directory = value.endsWith('/');
    const pattern = directory ? value.slice(0, -1) : value;
    if (pattern.startsWith('!') || pattern.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Expected a positive repository-relative disposable path glob');
    }
    return { pattern, directory };
  });
}

function isDisposable(file, stat, patterns) {
  const name = path.posix.basename(file);
  const directory = stat.isDirectory();
  if (directory && (GENERATED_DIRECTORIES.has(name) || DERIVED_DIRECTORIES.has(file))) return true;
  if (stat.isFile() && name === '.DS_Store') return true;
  return patterns.some(entry => (!entry.directory || directory) && path.posix.matchesGlob(file, entry.pattern));
}

function unchanged(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function identicalToPrimary(root, primary, file, before) {
  if (!primary || !before.isFile()) return false;
  let source, reference;
  try {
    if (!lstatSync(primary).isDirectory()) return false;
    const parts = file.split('/');
    let parent = primary;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      if (!lstatSync(parent).isDirectory()) return false;
    }
    const mainFile = path.join(primary, file);
    const mainStat = lstatSync(mainFile);
    if (!mainStat.isFile() || mainStat.size !== before.size) return false;

    const workFile = path.join(root, file);
    const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    source = openSync(workFile, flags);
    reference = openSync(mainFile, flags);
    if (!unchanged(before, fstatSync(source)) || !unchanged(mainStat, fstatSync(reference))) return false;
    const a = Buffer.alloc(64 * 1024);
    const b = Buffer.alloc(a.length);
    for (;;) {
      const count = readSync(source, a, 0, a.length, null);
      if (readSync(reference, b, 0, b.length, null) !== count ||
        !a.subarray(0, count).equals(b.subarray(0, count))) return false;
      if (!count) break;
    }
    return unchanged(before, lstatSync(workFile)) && unchanged(mainStat, lstatSync(mainFile));
  } catch {
    // A missing file, read failure, or change during comparison is no proof.
    return false;
  } finally {
    if (source !== undefined) closeSync(source);
    if (reference !== undefined) closeSync(reference);
  }
}

export function protectedIgnoredPaths(root, primary, entries, patterns) {
  let count = 0;
  const paths = [];
  function retain(file) {
    count++;
    if (paths.length < 5) paths.push(file);
  }
  function visit(file, stat) {
    if (isDisposable(file, stat, patterns)) return;
    if (stat.isDirectory()) {
      const children = readdirSync(path.join(root, file)).sort();
      if (!children.length) retain(file + '/');
      for (const child of children) {
        if (child.includes('\uFFFD')) throw new Error('Unverified ignored path');
        const relative = file + '/' + child;
        visit(relative, lstatSync(path.join(root, relative)));
      }
    } else if (!identicalToPrimary(root, primary, file, stat)) retain(file);
  }

  for (const entry of entries) {
    const components = entry.replace(/\/$/, '').split('/');
    if (components.some(part => !part || part === '.' || part === '..' || part.includes('\uFFFD'))) {
      throw new Error('Unverified ignored path');
    }
    let relative = '';
    for (const [index, part] of components.entries()) {
      relative = relative ? relative + '/' + part : part;
      const stat = lstatSync(path.join(root, relative));
      if (index === components.length - 1) visit(relative, stat);
      else if (!stat.isDirectory()) throw new Error('Ignored path ancestor is not a directory');
      else if (isDisposable(relative, stat, patterns)) break;
    }
  }
  return { count, paths };
}
