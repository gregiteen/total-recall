import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isBrainState } from './brain-state.mjs';

export const TEST_PATTERNS = [/^test\//, /^tests\//, /(^|\/)[^/]+\.(spec|test)\.[cm]?[jt]sx?$/, /^vitest\.config\.[cm]?[jt]s$/];

export function isPrivateReleasePath(rel) {
  return /(^|\/)docs\/projects(\/|$)/i.test(rel) || isBrainState(rel) ||
    /(?:^|\/)(?:credentials\.json|secrets\.json|id_rsa|id_ed25519|[^/]+\.(?:key|p12|pfx))$/i.test(rel);
}

export function isReleaseFile(rel) {
  const unix = rel.split(path.sep).join('/');
  if (unix === '.gitignore' || unix.endsWith('/.gitignore')) return false;
  if (unix.split('/').includes('node_modules')) return false;
  if (/(^|\/)docs\/projects(\/|$)/i.test(unix)) return false;
  // Skill evaluation files are runtime assets declared by their owner.
  if (unix.startsWith('skills/') && unix.includes('/evals/')) return true;
  return !TEST_PATTERNS.some((re) => re.test(unix));
}

/** Maximum time npm pack may spend listing a plugin before we fail loudly. */
export const PACK_TIMEOUT_MS = 60_000;

/**
 * Copy the pack-relevant tree into a staging directory that omits `node_modules`
 * and hidden directories. npm-packlist follows a `node_modules` symlink (a pnpm
 * global virtual store link) into the external package store and can crawl it
 * forever; the release inventory never includes node_modules, so listing from a
 * staging copy gives the same files without the traversal. Files are hardlinked
 * where possible and copied otherwise.
 */
function stagePackTree(pluginDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pack-stage-'));
  const copy = (dir, dest) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      if (entry.isSymbolicLink()) continue; // npm packlist never follows symlinks in the package root
      if (entry.isDirectory() && entry.name.startsWith('.')) continue; // dot directories (.agent, .cursor, ...)
      const from = path.join(dir, entry.name);
      const to = path.join(dest, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        copy(from, to);
      } else if (entry.isFile()) {
        try { fs.linkSync(from, to); }
        catch { fs.copyFileSync(from, to); }
      }
    }
  };
  try {
    copy(pluginDir, root);
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return root;
}

/** The portable release inventory shared by scaffold and explicit plugin bundles. */
export function releaseFiles(pluginDir, run = spawnSync) {
  const staged = stagePackTree(pluginDir);
  let r;
  try {
    r = run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: staged,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: PACK_TIMEOUT_MS
    });
  } finally {
    fs.rmSync(staged, { recursive: true, force: true });
  }
  if (r.error || r.status !== 0) {
    const detail = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM'
      ? `timed out after ${PACK_TIMEOUT_MS} ms`
      : (r.stderr || '').trim().split('\n').pop() || r.error?.message;
    throw new Error(`npm pack --dry-run failed in ${pluginDir}: ${detail}`);
  }
  const expectedName = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).name;
  const packed = parseNpmPackInventory(r.stdout, expectedName).files.map(f => f.path);
  const files = new Set(packed.filter(isReleaseFile));
  for (const file of files) {
    const parts = file.split('/');
    if (path.isAbsolute(file) || /^[A-Za-z]:/.test(file) || file.includes('\\') || file.includes('\0') ||
        parts.some(part => !part || part.startsWith('.')) || isPrivateReleasePath(file)) {
      throw new Error(`Plugin release contains private brain state or unsafe path: ${file}`);
    }
  }
  if (fs.existsSync(path.join(pluginDir, 'package-lock.json'))) files.add('package-lock.json');
  return [...files].sort();
}

/** npm 11 emits an array; npm 12 emits an object keyed by package name. */
export function parseNpmPackInventory(stdout, expectedName) {
  const raw = String(stdout || '').trim();
  // Older npm wrappers can put a notice before the JSON.
  const start = raw.search(/^\s*[\[{]/m);
  if (start === -1) throw new Error('npm pack did not return a JSON inventory');
  const parsed = JSON.parse(raw.slice(start));
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed);
  const matches = expectedName ? entries.filter(entry => entry?.name === expectedName) : entries;
  if (matches.length !== 1 || !Array.isArray(matches[0]?.files) || !matches[0].files.length ||
      matches[0].files.some(file => typeof file?.path !== 'string' || !file.path)) {
    throw new Error('npm pack did not return exactly one valid package inventory');
  }
  return matches[0];
}
