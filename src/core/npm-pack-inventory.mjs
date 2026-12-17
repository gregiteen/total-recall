import fs from 'node:fs';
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

/** The portable release inventory shared by scaffold and explicit plugin bundles. */
export function releaseFiles(pluginDir, run = spawnSync) {
  const r = run('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pluginDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`npm pack --dry-run failed in ${pluginDir}: ${(r.stderr || '').trim().split('\n').pop() || r.error?.message}`);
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
