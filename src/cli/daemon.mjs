/**
 * total-recall daemon
 *
 * Manage the background dream cycle daemon.
 * On Linux with systemd, delegates to systemctl.
 * On macOS/other, manages a background Node.js process directly.
 *
 * Usage:
 *   npx total-recall daemon start   Start the background daemon
 *   npx total-recall daemon stop    Stop the background daemon
 *   npx total-recall daemon status  Show daemon status
 *   npx total-recall daemon --help  Show this help
 */

import { execSync, execFileSync, spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBrainDir } from './agent-dir.mjs';
import { startDaemon, stopDaemon, readPid, getDaemonObservation } from '../core/daemon-control.mjs';
import { resolveDaemonMode, setDaemonMode } from '../core/daemon-memory-mode.mjs';
import { assertLocalDaemonAllowed } from '../core/local-daemon-policy.mjs';
import { stableNodePath, isVersionedCellarPath } from '../core/stable-node.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', '..');
// System daemon always targets the global brain — never the cwd project vault.
const BRAIN_DIR = resolveBrainDir('global');
const LOG_FILE = path.join(BRAIN_DIR, 'logs', 'daemon.log');

function commandExists(cmd) {
  if (!cmd || !/^[a-zA-Z0-9_-]+$/.test(cmd)) {
    return false;
  }
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}

function hasSystemd() {
  return os.platform() === 'linux' && commandExists('systemctl') && fs.existsSync('/run/systemd/system');
}

/**
 * `ensure` stops the daemon before `systemctl enable --now` starts the unit. On a host
 * whose daemon the brain server starts, there is no unit, so the stop left no daemon.
 * Refuse before anything is stopped. `systemctl show` succeeds for a unit that does not
 * exist, so read its LoadState.
 */
export function requireDaemonUnit(run = spawnSync) {
  const load = run('systemctl', ['show', 'total-recall-daemon', '--property=LoadState', '--value'], { encoding: 'utf8' });
  if (load.status !== 0) throw new Error('Cannot inspect managed daemon');
  const state = (load.stdout || '').trim();
  if (state !== 'loaded') {
    throw new Error(`Daemon ensure refused: this host has no total-recall-daemon unit (LoadState ${state || 'unknown'}). Its daemon is started by the brain server, which restarts it within a minute if it stops. Nothing was stopped.`);
  }
}

function launchAgentPlist(name) {
  return path.join(os.homedir(), 'Library', 'LaunchAgents', `${name}.plist`);
}

function hasLaunchd() {
  return os.platform() === 'darwin' && fs.existsSync(launchAgentPlist('com.totalrecall.daemon'));
}

function isExecutableFile(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false;
  try { fs.accessSync(value, fs.constants.X_OK); return fs.statSync(value).isFile(); } catch { return false; }
}

/**
 * Validate a launchd job's ProgramArguments[0] before any stop or reload. An executable that is
 * missing, not executable, or under a removable Cellar version is replaced by the stable PATH node
 * and written back atomically. Returns { repaired, from, to }. A missing plist is not repaired here.
 */
export function repairLaunchdExecutable({ plistPath, run = spawnSync, exists = isExecutableFile, stableNode = stableNodePath } = {}) {
  if (!fs.existsSync(plistPath)) return { repaired: false, reason: 'no plist' };
  const read = run('plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' });
  if (read.status !== 0 || read.error) throw new Error(`Cannot read ${plistPath}: ${(read.stderr || read.error?.message || '').trim()}`);
  const plist = JSON.parse(read.stdout);
  const current = Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments[0] : undefined;
  if (exists(current) && !isVersionedCellarPath(current)) return { repaired: false, from: current, to: current };
  const target = stableNode();
  if (!exists(target) || isVersionedCellarPath(target)) throw new Error(`No stable Node executable for ${plistPath}: ${target}`);
  plist.ProgramArguments[0] = target;
  const json = JSON.stringify(plist);
  const xml = run('plutil', ['-convert', 'xml1', '-o', '-', '-'], { input: json, encoding: 'utf8' });
  if (xml.status !== 0 || xml.error) throw new Error(`Cannot convert repaired plist: ${(xml.stderr || xml.error?.message || '').trim()}`);
  const pending = `${plistPath}.${process.pid}.tmp`;
  fs.writeFileSync(pending, xml.stdout, { mode: 0o600 });
  fs.renameSync(pending, plistPath);
  return { repaired: true, from: current, to: target };
}

/**
 * Repair the managed job's executable and, when it changed, boot the stale job out so launchd
 * reloads the corrected definition. Ensure and start both call this before they enable or kickstart.
 */
async function prepareLaunchdJob({ label = LAUNCHD_LABEL, uid = process.getuid(), run = spawnSync, plistPath = launchAgentPlist(label),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const result = repairLaunchdExecutable({ plistPath, run });
  const desired = result.to;
  if (!desired) return result;
  const target = `gui/${uid}/${label}`;
  // null: not loaded. Otherwise the executable the loaded job runs ('' when launchd omits it).
  // The reload decision uses this value, not whether the plist was rewritten by this call, so a
  // failed bootout is retried on the next ensure or start instead of skipped.
  const loadedProgram = () => {
    const r = run('launchctl', ['print', target], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const m = /^\s*program = (.+)$/m.exec(r.stdout || '');
    return m ? m[1].trim() : '';
  };
  const current = loadedProgram();
  if (current === null || current === desired) return result;
  console.error(`  Replacing obsolete executable ${current || 'unknown'} with ${desired} for ${label}`);
  const out = run('launchctl', ['bootout', target], { encoding: 'utf8' });
  if (out.status !== 0 || out.error) throw new Error(`launchctl bootout failed: ${(out.stderr || out.error?.message || `exit ${out.status}`).trim()}`);
  for (let i = 0; i < 40 && loadedProgram() !== null; i++) await sleep(250);
  if (loadedProgram() !== null) throw new Error(`${label} did not unload after its executable was repaired`);
  return result;
}

/**
 * Launchd `ensure`: repair the stale executable, enable and load the managed job, restart it when
 * asked, then succeed only when the PID launchd reports is the PID holding the brain lock.
 * Dependencies are injectable so the ordering and ownership rules can be tested without live launchctl.
 */
export async function ensureLaunchdDaemon(args = [], deps = {}) {
  const label = deps.label ?? LAUNCHD_LABEL;
  const uid = deps.uid ?? process.getuid();
  const run = deps.run ?? spawnSync;
  const readOwner = deps.readOwner ?? readPid;
  const stopOwner = deps.stopOwner ?? stopDaemon;
  const plistPath = deps.plistPath ?? launchAgentPlist(label);
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const settleMs = deps.settleMs ?? 3000;
  const target = `gui/${uid}/${label}`;
  const launchdPid = () => {
    const r = run('launchctl', ['list', label], { encoding: 'utf8' });
    const m = r.status === 0 && /"PID"\s*=\s*(\d+)/.exec(r.stdout || '');
    return m ? Number(m[1]) : 0;
  };
  // A stale executable must be repaired before the job is enabled, reloaded or verified.
  await prepareLaunchdJob({ label, uid, run, plistPath, sleep });
  // stop disables the job; ensure is an explicit start, so it re-enables it.
  const enable = run('launchctl', ['enable', target], { encoding: 'utf8' });
  if (enable.status !== 0) throw new Error(`Cannot enable ${label}: ${(enable.stderr || '').trim()}`);
  if (run('launchctl', ['list', label], { stdio: 'ignore' }).status !== 0) {
    const boot = run('launchctl', ['bootstrap', `gui/${uid}`, plistPath], { encoding: 'utf8' });
    if (boot.status !== 0) throw new Error(`Cannot load ${label}: ${(boot.stderr || '').trim()}`);
  }
  const owner = await readOwner();
  const managedPid = launchdPid();
  if (owner && owner !== managedPid && !await stopOwner()) throw new Error('Cannot stop verified detached daemon');
  if (args.includes('--restart') || !managedPid || (owner && owner !== managedPid)) {
    const kick = run('launchctl', ['kickstart', '-k', target], { encoding: 'utf8' });
    if (kick.status !== 0) throw new Error(`launchctl kickstart failed: ${(kick.stderr || '').trim()}`);
  }
  await sleep(settleMs);
  const pid = await readOwner();
  const current = launchdPid();
  if (!pid || pid !== current) throw new Error('Managed daemon did not retain ownership of the brain lock');
  return { ok: true, manager: 'launchd', pid, enabled: true };
}

function printHelp() {
  console.log(`
  total-recall daemon — Manage the Active Intelligence Daemon

  Usage: total-recall daemon <command>

  Commands:
    start     Start the background Active Intelligence Daemon
    ensure    Enable the managed daemon; --restart reloads current source
    stop      Stop the background daemon
    status    Show daemon status + recent log entries
    logs      Read daemon logs (--lines N, default 50)
    mode [full|memory-only]  Show or persist the mode for the next daemon start

  The daemon runs a durable task loop that:
    • Ingests IDE conversation logs (Claude Code, Codex, Gemini, etc.)
    • Dispatches open task envelopes via the executor registry (fail-loud)
    • Runs system dream periodically when the queue is empty (memory consolidation)
    • Does NOT invent idle research/LLM work unless TR_IDLE_TASKS=1
    • Agents enqueue work: npx total-recall task add "<intent>"

  On Linux with systemd, delegates to systemctl.
  On macOS with launchd (after deploy), delegates to launchctl.
  Otherwise, manages a detached Node.js process with a PID file.

  Options:
    --help, -h    Show this help
`);
}


// ─── systemd-backed commands ────────────────────────────────────────────────────

function systemdStart() {
  console.error('  Starting total-recall-daemon.service...');
  execSync('sudo systemctl start total-recall-daemon', { stdio: 'inherit' });
  console.error('  ✅ Daemon started');
}

function systemdStop() {
  console.error('  Stopping total-recall-daemon.service...');
  execSync('sudo systemctl stop total-recall-daemon', { stdio: 'inherit' });
  console.error('  ✅ Daemon stopped');
}

function systemdStatus() {
  try {
    execSync('systemctl status total-recall-daemon', { stdio: 'inherit' });
  } catch { /* systemctl exits non-zero for inactive services */ }
}

// ─── launchd-backed commands (macOS) ────────────────────────────────────────────

const LAUNCHD_LABEL = 'com.totalrecall.daemon';
const launchdDomain = () => `gui/${process.getuid()}`;
const launchdTarget = () => `${launchdDomain()}/${LAUNCHD_LABEL}`;
const launchdLoaded = () => spawnSync('launchctl', ['print', launchdTarget()], { stdio: 'ignore' }).status === 0;

function launchctlOrThrow(args, action) {
  const result = spawnSync('launchctl', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(`launchctl ${action} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`);
  }
}

/** Start re-enables the job explicitly, loads it if needed, then starts it. */
async function launchctlStart() {
  console.error(`  Starting ${LAUNCHD_LABEL} via launchctl...`);
  await prepareLaunchdJob({ label: LAUNCHD_LABEL });
  launchctlOrThrow(['enable', launchdTarget()], 'enable');
  if (!launchdLoaded()) launchctlOrThrow(['bootstrap', launchdDomain(), launchAgentPlist(LAUNCHD_LABEL)], 'bootstrap');
  launchctlOrThrow(['kickstart', launchdTarget()], 'kickstart');
  console.error('  ✅ Daemon started');
}

/**
 * KeepAlive restarts a job that is only stopped, so stop unloads it and disables
 * it until an explicit start or ensure. Any failure is an error, never a warning.
 */
function launchctlStop() {
  console.error(`  Stopping ${LAUNCHD_LABEL} via launchctl...`);
  launchctlOrThrow(['disable', launchdTarget()], 'disable');
  if (launchdLoaded()) launchctlOrThrow(['bootout', launchdTarget()], 'bootout');
  if (launchdLoaded()) throw new Error(`${LAUNCHD_LABEL} is still loaded after bootout`);
  console.error('  ✅ Daemon stopped and unloaded');
}

function launchctlStatus() {
  const result = spawnSync('launchctl', ['list', 'com.totalrecall.daemon'], { encoding: 'utf8' });
  const running = result.status === 0 && !String(result.stdout || '').includes('Could not find service');
  if (running) {
    console.error(`  🟢 Daemon is managed by launchd`);
    const lines = String(result.stdout || '').trim().split('\n');
    for (const line of lines) console.error(`    ${line}`);
  } else {
    console.error('  🔴 Daemon is not loaded in launchd');
  }

  const logFile = path.join(BRAIN_DIR, 'logs', 'daemon.log');
  try {
    const log = fs.readFileSync(logFile, 'utf8');
    const lines = log.trim().split('\n').slice(-5);
    if (lines.length) {
      console.error('\n  Recent log entries:');
      for (const line of lines) console.error(`    ${line}`);
    }
  } catch { /* no log file yet */ }
}

// ─── Direct process management ──────────────────────────────────────────────────

function directStart() {
  try {
    const pid = startDaemon();
    console.error(`  ✅ Daemon started (PID ${pid})`);
    console.error(`     Logs: ${LOG_FILE}`);
  } catch (err) {
    console.error(`  ❌ Failed to start daemon: ${err.message}`);
    process.exit(1);
  }
}

async function directStop() {
  const stopped = await stopDaemon();
  if (stopped) {
    console.error('  ✅ Daemon stopped');
  } else {
    console.error('  ⚠️  Daemon is not running');
  }
}

function directStatus() {
  const pid = readPid();
  if (pid) {
    console.error(`  🟢 Daemon is running (PID ${pid})`);
    console.error(`     Logs: ${LOG_FILE}`);

    // Show last 5 lines of log
    try {
      const log = fs.readFileSync(LOG_FILE, 'utf8');
      const lines = log.trim().split('\n').slice(-5);
      console.error('\n  Recent log entries:');
      for (const line of lines) {
        console.error(`    ${line}`);
      }
    } catch { /* no log file */ }
  } else {
    console.error('  🔴 Daemon is not running');
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────────

export default async function daemon(args) {
  const subcommand = args[0];

  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printHelp();
    return;
  }

  if (subcommand === 'mode') {
    if (args.length > 2) throw new Error('Usage: daemon mode [full|memory-only]');
    const configured = args.length === 2 ? setDaemonMode(BRAIN_DIR, args[1]) : undefined;
    console.log(JSON.stringify({ mode: resolveDaemonMode(BRAIN_DIR), ...(configured && { configured, restartRequired: true }) }));
    return;
  }

  if (['start', 'ensure'].includes(subcommand)) assertLocalDaemonAllowed();
  const useSystemd = hasSystemd();
  const useLaunchd = !useSystemd && hasLaunchd();

  // Managers must honor the same brain lock as direct lifecycle operations.
  if (['start', 'ensure', 'stop'].includes(subcommand)) {
    const observation = getDaemonObservation();
    if (['conflict', 'unknown'].includes(observation.status)) {
      throw new Error(`Daemon ${subcommand} refused: ${observation.reason || observation.status}; expected ${observation.expected_entry}${observation.entry ? `, observed ${observation.entry}` : ''}`);
    }
  }

  switch (subcommand) {
    case 'ensure': {
      if(useLaunchd){
        // macOS: the launchd agent owns the daemon. Repair, load, restart on --restart, then verify
        // that the launchd-reported PID holds the brain lock (see ensureLaunchdDaemon).
        console.log(JSON.stringify(await ensureLaunchdDaemon(args)));
        break;
      }
      if(!useSystemd)throw new Error('Managed daemon ensure needs systemd or a launchd agent on the daemon host');
      requireDaemonUnit();
      // A detached worker can hold the same brain lock while systemd reports a
      // successful short-lived start. Stop that verified owner before takeover.
      const managed=spawnSync('systemctl',['show','total-recall-daemon','--property=MainPID','--value'],{encoding:'utf8'});
      if(managed.status!==0)throw new Error('Cannot inspect managed daemon');
      const owner=readPid(),managedPid=Number(managed.stdout.trim());
      if(owner && (owner!==managedPid || args.includes('--restart'))){
        if(owner===managedPid)execFileSync('systemctl',['stop','total-recall-daemon'],{stdio:'inherit'});
        else if(!await stopDaemon())throw new Error('Cannot stop verified detached daemon');
      }
      execFileSync('systemctl',['enable','--now','total-recall-daemon'],{stdio:'inherit'});
      await new Promise(resolve=>setTimeout(resolve,3000));
      const active=spawnSync('systemctl',['is-active','--quiet','total-recall-daemon']);
      const current=spawnSync('systemctl',['show','total-recall-daemon','--property=MainPID','--value'],{encoding:'utf8'});
      const pid=readPid();
      if(active.status!==0 || !pid || pid!==Number(current.stdout?.trim()))throw new Error('Managed daemon did not retain ownership of the brain lock');
      console.log(JSON.stringify({ok:true,manager:'systemd',pid,enabled:true}));
      break;
    }
    case 'logs': {
      const index = args.indexOf('--lines');
      const lines = index < 0 ? 50 : Number(args[index + 1]);
      if (!Number.isInteger(lines) || lines < 1 || lines > 10000) throw new Error('--lines must be an integer from 1 to 10000');
      if (useSystemd) {
        const result = spawnSync('journalctl', ['-u', 'total-recall-daemon.service', '-n', String(lines), '--no-pager'], { stdio: 'inherit' });
        if (result.error || result.status !== 0) throw new Error('Could not read the daemon journal');
      } else {
        if (!fs.existsSync(LOG_FILE)) throw new Error('No daemon log exists');
        console.log(fs.readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-lines).join('\n'));
      }
      break;
    }
    case 'start':
      if (useSystemd) systemdStart();
      else if (useLaunchd) await launchctlStart();
      else directStart();
      break;
    case 'stop':
      if (useSystemd) systemdStop();
      else if (useLaunchd) launchctlStop();
      else await directStop();
      break;
    case 'status':
      console.log(JSON.stringify({ daemon: getDaemonObservation() }));
      if (useSystemd) systemdStatus();
      else if (useLaunchd) launchctlStatus();
      else directStatus();
      break;
    default:
      console.error(`  Unknown daemon command: ${subcommand}`);
      console.error(`  Valid commands: start, ensure, stop, status, logs`);
      process.exit(1);
  }
}
