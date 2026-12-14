import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Explicit restricted runtime mode. It is selected before any normal daemon
// boot services start, not by filtering arbitrary task envelopes.
export function daemonMode(value = process.env.TR_DAEMON_MODE) {
  if (value === undefined || value === '' || value === 'full') return 'full';
  if (value === 'memory-only') return value;
  throw new Error('Invalid TR_DAEMON_MODE; refusing to start daemon');
}

// Store the operator's restriction outside the installed package so an update,
// service restart or missing environment variable cannot silently enable work.
export function resolveDaemonMode(brainDir, value = process.env.TR_DAEMON_MODE, read = fs.readFileSync) {
  const requested = daemonMode(value);
  let stored;
  try { stored = read(path.join(brainDir, 'config', 'daemon-mode'), 'utf8').trim(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const configured = stored === undefined ? 'full' : daemonMode(stored);
  if (stored === '') throw new Error('Empty daemon-mode configuration; refusing to start daemon');
  return configured === 'memory-only' || requested === 'memory-only' ? 'memory-only' : 'full';
}

export function setDaemonMode(brainDir, value) {
  if (!['full', 'memory-only'].includes(value)) throw new Error('Expected full or memory-only');
  const target = path.join(brainDir, 'config', 'daemon-mode');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const pending = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(pending, `${value}\n`, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(pending, target); }
  finally { if (fs.existsSync(pending)) fs.unlinkSync(pending); }
  return value;
}

const runtimeReceipt = pidFile => pidFile + '.mode.json';
function pidGeneration(pidFile, pid) {
  const first = fs.statSync(pidFile, { bigint: true });
  if (fs.readFileSync(pidFile, 'utf8').trim() !== String(pid)) throw new Error('Daemon PID ownership changed');
  const last = fs.statSync(pidFile, { bigint: true });
  const signature = stat => [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs].map(String).join(':');
  if (signature(first) !== signature(last)) throw new Error('Daemon PID generation changed');
  return signature(last);
}

// Publish actual runtime mode after ownership is established, never infer
// it from a changed operator config or an inherited environment.
export function recordDaemonRuntimeMode(pidFile, mode, pid = process.pid) {
  if (!['full','memory-only'].includes(mode)) throw new Error('Invalid observed daemon mode');
  const generation = pidGeneration(pidFile, pid);
  const file = runtimeReceipt(pidFile), temporary = file + '.' + crypto.randomUUID();
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, pid, mode, generation }), { mode: 0o600, flag: 'wx' });
    if (pidGeneration(pidFile, pid) !== generation) throw new Error('Daemon ownership changed during mode publication');
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function readDaemonRuntimeMode(pidFile, pid) {
  try {
    const file = runtimeReceipt(pidFile);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) return null;
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (r.version !== 1 || r.pid !== pid || !['full','memory-only'].includes(r.mode) ||
        r.generation !== pidGeneration(pidFile, pid)) return null;
    return r.mode;
  } catch { return null; }
}

export async function memoryMaintenancePass({ ingest, sync, compile, paths, running = () => true }) {
  const result = {};
  // No scheduler, model selection, lesson review, cron, plugin service,
  // updater or provider usage refresh can be reached through this path.
  if (!running()) return result;
  result.ingest = await ingest(paths.sessionsDir);
  if (!running()) return result;
  result.sync = await sync();
  if (!running()) return result;
  result.compile = await compile({
    vaultDir: paths.vaultDir,
    skillsDir: paths.skillsDir,
    derivedDir: paths.derivedDir,
    instructionsFile: paths.instructionsFile,
    semantic: false,
  });
  return result;
}

export async function runMemoryMaintenanceLoop({
  pass, running, assertOwner, report, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  intervalMs = 60_000,
}) {
  while (running()) {
    if (assertOwner() !== 'owner') return 'duplicate';
    try {
      const result = await pass();
      await report({ ok: true, result });
    } catch (error) {
      await report({ ok: false, error: String(error.message || error) });
    }
    if (running()) await sleep(intervalMs);
  }
  return 'stopped';
}
