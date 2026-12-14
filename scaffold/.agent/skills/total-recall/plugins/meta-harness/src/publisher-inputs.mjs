/** Only publisher-created disposable directories and named input files can be copied. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const names = new Set(['image.png', 'image.jpg', 'image.jpeg', 'image.webp', 'publisher-request.txt']);
const maxBytes = 20 * 1024 * 1024;
export function publisherWorkspace(cwd, agent) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !['codex','claude','agy'].includes(agent)) throw new Error('Invalid Publisher workspace');
  const real = fs.realpathSync(cwd);
  const stat = fs.lstatSync(cwd);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid()) ||
      path.dirname(real) !== fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith('publisher-' + agent + '-')) {
    throw new Error('Publisher requires its private disposable workspace.');
  }
  return real;
}
export function publisherInputs(cwd, agent, destination) {
  const source = publisherWorkspace(cwd, agent);
  const entries = fs.readdirSync(source);
  if (entries.length > 2 || entries.some(name => !names.has(name))) throw new Error('Unexpected Publisher input files.');
  let total = 0;
  for (const name of entries) {
    const fd = fs.openSync(path.join(source, name), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || (total += stat.size) > maxBytes) throw new Error('Invalid or oversized Publisher input.');
      if (destination) {
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const read = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!read) break;
          offset += read;
        }
        if (offset !== stat.size || fs.fstatSync(fd).size !== stat.size) throw new Error('Publisher input changed while reading.');
        fs.writeFileSync(path.join(destination, name), bytes, { flag: 'wx', mode: 0o600 });
      }
    } finally { fs.closeSync(fd); }
  }
  return source;
}


/** Transfer a bounded private snapshot before a detached owner is launched. */
export function stagePublisherInputs(cwd, agent) {
  publisherWorkspace(cwd, agent);
  const staged = fs.mkdtempSync(path.join(os.tmpdir(), 'publisher-' + agent + '-mh-'));
  try {
    publisherInputs(cwd, agent, staged);
    return publisherWorkspace(staged, agent);
  } catch (error) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw error;
  }
}

/** Only the detached owner disposes its transferred snapshot. */
export function releasePublisherInputs(cwd, agent) {
  if (typeof cwd !== 'string' || !path.basename(cwd).startsWith('publisher-' + agent + '-mh-')) {
    throw new Error('Not a Metaharness-owned Publisher snapshot.');
  }
  let real;
  try { real = publisherWorkspace(cwd, agent); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  fs.rmSync(real, { recursive: true, force: true });
  return true;
}
