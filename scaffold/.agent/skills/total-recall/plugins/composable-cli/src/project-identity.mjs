import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha256 } from './store-paths.mjs';

const brainConfig = '.agent/skills/total-recall/config/brain.json';

export function projectRoot(cwd = process.cwd()) {
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' });
  if (git.status === 0) return git.stdout.trim();
  for (let dir = path.resolve(cwd); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, brainConfig)) || packageRepository(dir)) return dir;
  }
  return path.resolve(cwd);
}

export function brainProjectId(root) {
  try {
    const id = JSON.parse(fs.readFileSync(path.join(root, brainConfig), 'utf8')).project_id;
    return typeof id === 'string' && id.trim() ? id : null;
  } catch { return null; }
}

function repositoryIdentity(remote) {
  let identity;
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(remote)) {
    try {
      const url = new URL(remote.replace(/^git\+/i, ''));
      if (url.host) identity = url.host.toLowerCase() + url.pathname;
    } catch { /* Keep an opaque origin without storing its raw value. */ }
  } else {
    const match = /^(?:[^@/]+@)?([^:/]+):\/?(.+)$/.exec(remote);
    if (match) identity = `${match[1].toLowerCase()}/${match[2]}`;
  }
  return identity?.replace(/\/+$/, '').replace(/\.git$/, '');
}

function packageRepository(root) {
  try {
    const { repository } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const value = typeof repository === 'string' ? repository : repository?.url;
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const remote = value.trim();
    const shorthand = /^(github|gitlab|bitbucket|gist):([\w./-]+)$/.exec(remote);
    if (shorthand) {
      const host = shorthand[1] === 'gist' ? 'gist.github.com' : `${shorthand[1]}.com`;
      return repositoryIdentity(`https://${host}/${shorthand[2]}`);
    }
    if (/^[\w.-]+\/[\w.-]+$/.test(remote)) return repositoryIdentity(`https://github.com/${remote}`);
    return repositoryIdentity(remote);
  } catch { return undefined; }
}

export function projectIdentities(cwd = process.cwd()) {
  const root = projectRoot(cwd);
  const git = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' });
  const remote = git.status === 0 ? git.stdout.trim() : '';
  const brain = brainProjectId(root);
  const local = `path:${fs.realpathSync(root)}`;
  const current = (remote ? repositoryIdentity(remote) || `origin:${sha256(remote)}` : packageRepository(root)) || brain || local;
  return { current, previous: [...new Set([brain, local])].filter(owner => owner && owner !== current) };
}

export function projectIdentity(cwd = process.cwd()) {
  return projectIdentities(cwd).current;
}
