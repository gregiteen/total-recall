import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from './store-paths.mjs';

const brainConfig = '.agent/skills/total-recall/config/brain.json';

export function projectRoot(cwd = process.cwd()) {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (git.status === 0) return git.stdout.trim();
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, brainConfig))) return dir;
  }
  return path.resolve(cwd);
}

export function brainProjectId(root) {
  try {
    const id = JSON.parse(fs.readFileSync(path.join(root, brainConfig), 'utf8')).project_id;
    return typeof id === 'string' && id.trim() ? id : null;
  } catch { return null; }
}

function originIdentity(remote) {
  let identity;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(remote)) {
    try {
      const url = new URL(remote);
      if (url.host) identity = url.host.toLowerCase() + url.pathname;
    } catch { /* Keep an opaque origin without storing its raw value. */ }
  } else {
    const match = /^(?:[^@/]+@)?([^:/]+):\/?(.+)$/.exec(remote);
    if (match) identity = `${match[1].toLowerCase()}/${match[2]}`;
  }
  return identity ? identity.replace(/\/+$/, '').replace(/\.git$/, '') : `origin:${sha256(remote)}`;
}

export function projectIdentity(cwd = process.cwd()) {
  const root = projectRoot(cwd);
  const git = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' });
  const remote = git.status === 0 ? git.stdout.trim() : '';
  if (remote) return originIdentity(remote);
  return brainProjectId(root) ?? `path:${fs.realpathSync(root)}`;
}
