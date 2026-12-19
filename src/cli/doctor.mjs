/**
 * total-recall doctor
 *
 * System diagnostic utility to pre-flight check all dependencies,
 * hardware requirements, software binaries, port conflicts, and model servers
 * before doing a full deployment or initialization.
 *
 * Usage:
 *   npx total-recall doctor
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import child_process from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { getGlobalBrainDir } from './agent-dir.mjs';
import { processIdentity, verifyListener } from '../core/startup-health.mjs';
import { loadKnownRepoRoots } from '../core/skills-registry.mjs';
import { findDefaultPluginGaps, inspectRequiredPlugins } from '../core/required-plugins.mjs';
import { localServerUrl, observeRunningServer } from '../core/running-server.mjs';

// ─── Formatting & UI Helpers ────────────────────────────────────────────────
function log(msg)     { console.log(`  ${msg}`); }
function logOk(msg)   { console.log(`  ✅ \x1b[32m${msg}\x1b[0m`); }
function logWarn(msg) { console.log(`  ⚠️  \x1b[33m${msg}\x1b[0m`); }
function logFail(msg) { console.log(`  ❌ \x1b[31m${msg}\x1b[0m`); }
function logInfo(msg) { console.log(`  ℹ  \x1b[34m${msg}\x1b[0m`); }

function hr() {
  console.log('  ' + '─'.repeat(58));
}

function commandExists(cmd) {
  if (!cmd || !/^[a-zA-Z0-9_-]+$/.test(cmd)) {
    return false;
  }
  try {
    child_process.execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getSystemRamGb() {
  return Math.round(os.totalmem() / (1024 * 1024 * 1024));
}

function checkPort(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        resolve(false); // Port taken
      } else {
        resolve(true); // Other error (e.g. permission), treat as unavailable for binding
      }
    });
    server.once('listening', () => {
      server.close(() => resolve(true)); // Port free
    });
    server.listen(port, '127.0.0.1');
  });
}

export async function isOwnedServerPort(port, { brainDir = getGlobalBrainDir(), identity = processIdentity, listener = verifyListener } = {}) {
  const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/index.mjs');
  const candidates = [entry];
  // An installed CLI can inspect a server started from a registered source checkout.
  for (const root of loadKnownRepoRoots(brainDir)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (manifest.name === 'total-recall-brain') candidates.push(path.join(root, 'src/server/index.mjs'));
    } catch {}
  }
  for (const candidate of candidates) {
    const own = identity(path.join(brainDir, 'server.pid'), candidate);
    if (own.status === 'running' && await listener(own.pid, new URL(`http://127.0.0.1:${port}`))) return true;
  }
  return false;
}

// ─── Main Doctor Routine ─────────────────────────────────────────────────────
export default async function doctor(args = [], { observe = observeRunningServer } = {}) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
  total-recall doctor — Diagnose this machine's Total Recall runtime

  Checks hardware, default and required plugins, services and the brain, and reports warnings and failures.

    total-recall doctor
`);
    return;
  }
  console.log(`
  ┌─────────────────────────────────────────────────────────┐
  │  Total Recall System Doctor                             │
  │  Pre-flighting persistent runtime diagnostics...         │
  └─────────────────────────────────────────────────────────┘
`);

  let warnings = 0;
  let failures = 0;
  const defaultGaps = findDefaultPluginGaps();
  for (const gap of defaultGaps) logFail(gap.error);
  if (defaultGaps.length) {
    log('     Repair shared defaults with: total-recall update --defaults');
    failures += defaultGaps.length;
  }
  const { resolveBrainDir } = await import('./agent-dir.mjs');
  for (const brain of new Set([getGlobalBrainDir(), resolveBrainDir()])) {
    const required = inspectRequiredPlugins(brain);
    if (required.status !== 'ready') { logFail(`${brain}: ${required.errors.join('; ')}`); failures++; }
  }
  // Claude Code's auto memory is a second, Claude-only store that no other harness reads (R-RB3).
  let autoMemory;
  try {
    const { loadHarnessProviders } = await import('../core/harness-providers.mjs');
    const { providers } = await loadHarnessProviders();
    const own = providers.find(p => p.id === 'claude')?.hooksInstaller;
    autoMemory = own?.autoMemoryState ? own.autoMemoryState() : null;
  } catch { /* fall back to core */ }
  if (!autoMemory) {
    const { claudeAutoMemoryState } = await import('../core/claude-hooks.mjs');
    autoMemory = claudeAutoMemoryState();
  }
  if (autoMemory.enabled) { logWarn('Claude Code auto memory is on, so lessons can be saved outside Total Recall. Turn it off with: total-recall connect claude-code'); warnings++; }
  else if (autoMemory.installed) logOk('Claude Code auto memory is off; Total Recall is the memory.');
  if (autoMemory.files) logInfo(`${autoMemory.files} Claude auto-memory file(s) remain under ~/.claude/projects; save anything missing with total-recall remember.`);

  // ── Step 1: System Hardware Check ──
  hr();
  logInfo('1. HARDWARE COMPATIBILITY DIAGNOSTICS');
  
  const platform = os.platform();
  const arch = os.arch();
  const cpus = os.cpus().length;
  const ramGb = getSystemRamGb();

  log(`Platform:      ${platform} (${arch})`);
  log(`CPU Cores:     ${cpus} threads`);
  log(`Total Memory:  ${ramGb} GB RAM`);

  if (ramGb >= 4) {
    logOk('System RAM is fully sufficient for headless CLI agent dispatch (≥4 GB)');
  } else if (ramGb >= 2) {
    logWarn(`System RAM (${ramGb} GB) is slightly low, but sufficient for headless execution.`);
    warnings++;
  } else {
    logFail(`System RAM (${ramGb} GB) is critically low.`);
    failures++;
  }

  // ── Step 2: Binary Dependencies ──
  hr();
  logInfo('2. SOFTWARE DEPENDENCY CHECK');

  const dependencies = [
    { name: 'git', required: true, desc: 'sync and backup operations' },
    { name: 'curl', required: true, desc: 'REST communications & API fetches' },
    { name: 'python3', required: true, desc: 'native SearXNG search engine' },
    { name: 'pip3', required: false, desc: 'SearXNG package installation (fallback to python3 -m pip)' },
    { name: 'caddy', required: false, desc: 'auto-TLS reverse proxying' },
    { name: 'docker', required: false, desc: 'containerized fallback services' },
  ];

  for (const dep of dependencies) {
    const present = commandExists(dep.name === 'pip3' ? 'pip' : dep.name);
    if (present) {
      logOk(`${dep.name.padEnd(8)}: Present`);
    } else {
      if (dep.required) {
        logFail(`${dep.name.padEnd(8)}: MISSING — Required for ${dep.desc}`);
        failures++;
      } else {
        logWarn(`${dep.name.padEnd(8)}: Missing (Optional — used for ${dep.desc})`);
        warnings++;
      }
    }
  }

  // Check python venv capability
  if (commandExists('python3')) {
    try {
      child_process.execSync('python3 -c "import venv"', { stdio: 'ignore' });
      logOk('python-venv: Installed');
    } catch {
      logFail('python-venv: MISSING — Required for local SearXNG deployment');
      log('     Tip: Run: apt-get install -y python3-venv');
      failures++;
    }
  }

  // ── Step 3: Network Port Conflicts ──
  hr();
  logInfo('3. NETWORKING PORT AVAILABILITY');

  // The port this host's server is configured on. Checking 3000 on every host failed a machine
  // whose server answers elsewhere and whose port 3000 belongs to something unrelated.
  const serverUrl = localServerUrl({ brainDir: getGlobalBrainDir() });
  const serverPort = serverUrl ? Number(new URL(serverUrl).port) || 80 : null;
  if (!serverUrl) logOk('Total Recall API Server: this brain is served from another host, so no local port is needed');
  const ports = [
    ...(serverPort ? [{ num: serverPort, desc: 'Total Recall API Server', critical: true }] : []),
    { num: 8888, desc: 'SearXNG Web Search Engine', critical: false },
    { num: 80, desc: 'HTTP Caddy redirection (Let\'s Encrypt)', critical: false },
    { num: 443, desc: 'HTTPS Caddy TLS ingress', critical: false },
  ];

  for (const port of ports) {
    const free = await checkPort(port.num);
    if (free) {
      logOk(`Port ${String(port.num).padEnd(5)}: Free (${port.desc})`);
    } else {
      // A server started from another install (the checkout a system service runs) is not this
      // command's own process, but it is still Total Recall when it answers /health as one.
      const served = port.critical && !await isOwnedServerPort(port.num) ? await observe({ url: serverUrl, timeoutMs: 5000 }) : null;
      if (port.critical && !served) {
        logOk(`Port ${String(port.num).padEnd(5)}: In use by verified Total Recall server (${port.desc})`);
      } else if (served?.status === 'running') {
        logOk(`Port ${String(port.num).padEnd(5)}: In use by the Total Recall server answering /health there (version ${served.version})`);
      } else if (port.critical) {
        logFail(`Port ${String(port.num).padEnd(5)}: CONFLICT — Already bound by another service (${port.desc})`);
        failures++;
      } else {
        logWarn(`Port ${String(port.num).padEnd(5)}: In use (${port.desc})`);
        warnings++;
      }
    }
  }

  // ── Step 4: CLI Agents & Embeddings Providers ──
  hr();
  logInfo('4. CLI AGENTS & EMBEDDINGS PROVIDERS');

  const { loadRuntimeConfig } = await import('../core/runtime.mjs');
  let config;
  try {
    config = loadRuntimeConfig();
  } catch (err) {
    config = { agents: [] };
  }
  const agents = config.agents || [];

  if (agents.length > 0) {
    let healthyCount = 0;
    const { HARNESS_SPECS } = await import('../core/meta-harness.mjs').catch(() => ({ HARNESS_SPECS: {} }));
    for (const agent of agents) {
      const exists = commandExists(agent.binary);
      const spec = HARNESS_SPECS[agent.name] || HARNESS_SPECS[agent.binary];
      const enfTier = spec?.enforcement || 'advisory';
      if (exists) {
        logOk(`Agent ${agent.name.padEnd(8)}: Available (Binary: ${agent.binary}) [${enfTier}]`);
        healthyCount++;
      } else {
        logWarn(`Agent ${agent.name.padEnd(8)}: NOT FOUND in PATH (Binary: ${agent.binary}) [${enfTier}]`);
        warnings++;
      }
    }
  } else {
    logWarn('No CLI agents found in registry configuration.');
    warnings++;
  }

  try {
    const { loadPluginModule } = await import('../core/plugin-runtime.mjs');
    const { runtimeCredentials } = await loadPluginModule('auth', 'runtime-credentials');
    const { defaultBrainDir } = await loadPluginModule('auth', 'secrets-store');
    const credentials = runtimeCredentials({ brainDir: defaultBrainDir() });
    const configured = ['google_api_key', 'openai_api_key'].filter(key => credentials[key]);
    if (configured.length) {
      logOk(`Embedding credentials configured in auth: ${configured.join(', ')} (provider connectivity unverified)`);
    } else {
      logWarn('No embedding credential is configured in the selected auth store.');
      warnings++;
    }
  } catch {
    logFail('Selected auth store could not be read; embedding credentials are unverified.');
    failures++;
  }

  // ── Step 5: Privilege & Workspace Environment ──
  hr();
  logInfo('5. SECURITY & WORKSPACE INTEGRITY');

  // VFS permissions
  const home = os.homedir();
  const vfsPath = path.join(home, '.agent');
  if (fs.existsSync(vfsPath)) {
    try {
      fs.accessSync(vfsPath, fs.constants.R_OK | fs.constants.W_OK);
      logOk('VFS folder permissions (~/.agent): Read/Write Stable');
    } catch {
      logFail('VFS folder permissions (~/.agent): ACCESS DENIED');
      failures++;
    }
  } else {
    logOk('VFS folder (~/.agent): Ready to scaffold');
  }

  // Sudo access (non-blocking check)
  if (platform === 'linux') {
    try {
      child_process.execSync('sudo -n true', { stdio: 'ignore' });
      logOk('Sudo access: Passwordless sudo enabled (ideal for automated deploy)');
    } catch {
      logWarn('Sudo access: Passwordless sudo disabled (deployment will prompt for root password)');
      warnings++;
    }
  }

  // ── Instruction surface freshness ──
  hr();
  logInfo('INSTRUCTION SURFACE FRESHNESS');

  // A surface that stopped being rewritten is invisible from the exit code:
  // `compile` printed "Post-build verification passed: 0 drift" for months while
  // the file harnesses actually read stayed frozen, because drift detection
  // compares the vault to the jsonl indexes and never inspects the surface.
  // This compares the surface against the vault hash it was built from.
  try {
    const { instructionsFilePath } = await import('../core/config.mjs');
    const { computeVaultHash } = await import('../core/surface.mjs');
    const { resolveBrainDir } = await import('./agent-dir.mjs');

    const surfacePath = instructionsFilePath();
    const stat = fs.statSync(surfacePath, { throwIfNoEntry: false });

    // Compare against the vault that OWNS this surface. Using the global brain
    // unconditionally compared a project surface against the global vault and
    // warned on every run, even straight after a rebuild.
    const brainDir = resolveBrainDir();
    const vaultDir = path.join(brainDir, 'memory-vault');
    const hashFile = path.join(brainDir, 'memory-derived', 'vault-hash.txt');
    const brainExists = fs.existsSync(vaultDir);

    if (!stat || !stat.isFile() || stat.size === 0) {
      if (brainExists) {
        // A brain exists but produced no surface: exactly the silent failure
        // this check exists to catch, so it is a real failure.
        logFail(`No instruction surface at ${surfacePath} — this is the file harnesses read.`);
        failures++;
      } else {
        // Nothing initialised here yet; a missing surface is expected.
        logOk(`No brain at ${brainDir} yet; no surface required.`);
      }
    } else {
      logOk(`Surface present: ${surfacePath} (${stat.size} bytes)`);

      if (!brainExists || !fs.existsSync(hashFile)) {
        logWarn(`No compiled vault hash at ${hashFile}; freshness not verified.`);
        warnings++;
      } else {
        const stored = fs.readFileSync(hashFile, 'utf8').trim();
        const current = computeVaultHash(vaultDir);
        if (stored && current && stored !== current) {
          logWarn(`Vault ${brainDir} changed since the surface was compiled — run \`total-recall rebuild\`.`);
          warnings++;
        } else {
          logOk(`Surface is current with ${brainDir}.`);
        }
      }
    }
  } catch (err) {
    logWarn(`Surface freshness could not be determined: ${err.message}`);
    warnings++;
  }

  // ── Diagnostics Summary ──
  hr();
  console.log('\n  ┌─────────────────────────────────────────────────────────┐');
  if (failures === 0 && warnings === 0) {
    console.log('  │  🎉 Diagnostics Passed! System is perfectly healthy.     │');
    console.log('  │  Ready for npx total-recall setup or deploy.            │');
  } else if (failures === 0) {
    console.log(`  │  ⚠️  Diagnostics passed with ${warnings} warning(s).                 │`);
    console.log('  │  System is ready, but check recommendations above.      │');
  } else {
    console.log(`  │  ❌ Diagnostics failed with ${failures} error(s) and ${warnings} warning(s).    │`);
    console.log('  │  Please resolve critical failures before deploying.     │');
  }
  console.log('  └─────────────────────────────────────────────────────────┘\n');

  if (failures > 0) {
    process.exitCode = 1;
  }
}
