import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { acquireBrainUpdateLock } from './brain-updates.mjs';
import { comparePackageVersions } from './package-version.mjs';

// Node's rename cannot replace a nonempty directory. Use the filesystem's
// exchange operation so the existing npm path always points at a complete tree.
const exchangePaths = `
import ctypes, os, sys

libc = ctypes.CDLL(None, use_errno=True)
source, target = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    rename = libc.renamex_np
    rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    result = rename(source, target, 2)  # RENAME_SWAP
elif sys.platform.startswith('linux'):
    rename = libc.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    result = rename(-100, source, -100, target, 2)  # AT_FDCWD, RENAME_EXCHANGE
else:
    raise OSError('Atomic directory exchange is unsupported on this platform')
if result:
    raise OSError(ctypes.get_errno(), os.strerror(ctypes.get_errno()))
`;

function exchange(source, target) {
  const result = spawnSync('python3', ['-I', '-c', exchangePaths, source, target], { encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) throw new Error(`Atomic package exchange failed: ${result.error?.message || result.stderr?.trim().split('\n').at(-1) || result.signal}`);
}

function manifestAt(directory) {
  return JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
}

function versionAt(directory) {
  try { return manifestAt(directory).version; }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
}

function packageFile(directory, relative) {
  const file = path.resolve(directory, relative);
  if (!file.startsWith(directory + path.sep) || !fs.realpathSync(file).startsWith(directory + path.sep) || !fs.statSync(file).isFile()) {
    throw new Error(`Invalid staged package file: ${relative}`);
  }
  return file;
}

function checkStagedPackage(root, stageRoot, binDir, row, exec) {
  const live = path.join(root, row.package);
  const staged = path.join(stageRoot, row.package);
  const manifest = manifestAt(staged);
  if (manifest.name !== row.package || manifest.version !== row.latest) throw new Error(`Staged package identity mismatch: ${row.package}`);
  if (!fs.statSync(path.join(staged, 'src')).isDirectory()) throw new Error(`Staged package has no source directory: ${row.package}`);
  if (manifest.main) packageFile(staged, manifest.main);
  const commands = Object.entries(manifest.bin || {});
  if (!commands.length) throw new Error(`Staged package has no executable: ${row.package}`);
  const links = [];
  for (const [name, relative] of commands) {
    if (path.basename(name) !== name || name === '.' || name === '..') throw new Error(`Invalid staged executable name: ${name}`);
    const entry = packageFile(staged, relative);
    fs.accessSync(entry, fs.constants.X_OK);
    const link = path.join(binDir, name);
    const destination = path.join(live, relative);
    const existing = fs.lstatSync(link, { throwIfNoEntry: false });
    if (!existing) links.push({ link, destination });
    else if (!existing.isSymbolicLink() || path.resolve(binDir, fs.readlinkSync(link)) !== destination) {
      throw new Error(`Existing executable uses a different path: ${link}`);
    }
  }
  const primary = path.join(staged, commands[0][1]);
  const version = exec(process.execPath, [primary, '--version'], { encoding: 'utf8', timeout: 15000 });
  const reported = String(version.stdout || '').trim().split(/\s+/).at(-1)?.replace(/^v/, '');
  if (version.status !== 0 || reported !== row.latest) throw new Error(`Staged executable failed version verification: ${row.package}`);
  return { live, staged, links, row };
}

/** Stage every download on the npm filesystem, then publish each package by one atomic rename. */
export function installStagedGlobalPackages(root, rows, exec) {
  if (!path.isAbsolute(root) || path.basename(root) !== 'node_modules' || path.basename(path.dirname(root)) !== 'lib') {
    throw new Error(`Unsupported global npm layout: ${root}`);
  }
  fs.mkdirSync(root, { recursive: true });
  root = fs.realpathSync(root);
  const lock = path.join(root, '.total-recall-global-update.lock');
  const fd = acquireBrainUpdateLock(lock);
  let stage;
  let keepStage = false;
  try {
    stage = fs.mkdtempSync(path.join(root, '.total-recall-stage-'));
    const binDir = path.resolve(root, '../../bin');
    const result = exec('npm', ['install', '--global', '--prefix', stage, '--no-audit', '--no-fund', ...rows.map(row => `${row.package}@${row.latest}`)], {
      encoding: 'utf8', timeout: 600000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.slice(-1000) || 'Global package staging failed');
    const stageRoot = path.join(stage, 'lib', 'node_modules');
    const candidates = rows.map(row => checkStagedPackage(root, stageRoot, binDir, row, exec));
    const activated = [];
    try {
      fs.mkdirSync(binDir, { recursive: true });
      for (const entry of candidates) {
        const { live, staged, row } = entry;
        const existing = fs.lstatSync(live, { throwIfNoEntry: false });
        if (fs.existsSync(path.join(live, '.git'))) throw new Error(`Source checkout appeared during staging: ${live}`);
        if (existing && comparePackageVersions(versionAt(live), row.latest) === 1) {
          throw new Error(`A newer version appeared during staging: ${row.package}`);
        }
        fs.mkdirSync(path.dirname(live), { recursive: true });
        if (existing) exchange(staged, live);
        else fs.renameSync(staged, live);
        const record = { live, staged, existing, links: [] };
        activated.push(record);
        for (const { link, destination } of entry.links) {
          fs.symlinkSync(path.relative(binDir, destination), link);
          record.links.push(link);
        }
        if (manifestAt(live).version !== row.latest) throw new Error(`Global version verification failed: ${row.package}`);
      }
    } catch (error) {
      try {
        for (const record of activated.reverse()) {
          for (const link of record.links) fs.unlinkSync(link);
          if (record.existing) exchange(record.staged, record.live);
          else fs.renameSync(record.live, record.staged);
        }
      } catch (rollback) {
        keepStage = true;
        throw new Error(`${error.message}. Rollback failed: ${rollback.message}. Saved package data: ${stage}`);
      }
      throw error;
    }
  } finally {
    try {
      if (stage && !keepStage) fs.rmSync(stage, { recursive: true, force: true });
    } finally {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
}
