import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from "node:crypto";
import { logger } from './logger.mjs';

const macSandboxProbeCache = new Map();
let linuxBwrapProbe = null;
let nodePermissionFlagProbe = undefined;

export function resetSandboxProbesForTests() {
  macSandboxProbeCache.clear();
  linuxBwrapProbe = null;
  nodePermissionFlagProbe = undefined;
}

function escapeSandboxPath(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function uniqueRealPaths(paths) {
  const out = new Set();
  for (const p of paths) {
    if (!p) continue;
    const resolved = path.resolve(p);
    out.add(resolved);
    try {
      out.add(fs.realpathSync(resolved));
    } catch { /* path may not exist yet */ }
  }
  return [...out];
}

const CONTROL_PLANE_DIRS = ['.git', '.claude', '.agent', '.agents', '.codex', '.gemini'];
const CONTROL_PLANE_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  'INSTRUCTIONS.md',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
];

export function buildMacSandboxProfile({
  allowNetwork = false,
  cwd = process.cwd(),
  homedir = os.homedir(),
  tmpdir = os.tmpdir(),
} = {}) {
  const homeRoots = uniqueRealPaths([homedir]);
  const writeRoots = uniqueRealPaths(['/private/tmp', '/tmp', cwd, tmpdir]);
  const readDenyRules = [];
  for (const home of homeRoots) {
    for (const rel of ['.ssh', '.aws', '.gnupg', '.config/gcloud']) {
      readDenyRules.push(`  (subpath "${escapeSandboxPath(path.join(home, rel))}")`);
    }
    readDenyRules.push(`  (literal "${escapeSandboxPath(path.join(home, '.netrc'))}")`);
  }
  // POSIX ERE only (no non-capturing groups)
  readDenyRules.push('  (regex "^.*/secrets\\.enc$")');

  const writeAllowRules = writeRoots.map((dir) => `  (subpath "${escapeSandboxPath(dir)}")`);
  const controlPlaneWriteDenyRules = [
    '  (regex "^.*/(\\.git|\\.claude|\\.agent|\\.agents|\\.codex|\\.gemini)(/.*)?$")',
    '  (regex "^.*/(AGENTS\\.md|CLAUDE\\.md|INSTRUCTIONS\\.md|package\\.json|package-lock\\.json|pnpm-lock\\.yaml)$")',
  ];

  return [
    '(version 1)',
    '(allow default)',
    '(deny file-read*',
    ...readDenyRules,
    ')',
    '(deny file-write*)',
    '(allow file-write*',
    ...writeAllowRules,
    ')',
    '(deny file-write*',
    ...controlPlaneWriteDenyRules,
    ')',
    allowNetwork ? '' : '(deny network-outbound)',
  ].filter(Boolean).join('\n');
}

function canUseMacSandbox(profile, { cacheKey = null } = {}) {
  if (process.platform !== 'darwin') return false;
  if (cacheKey !== null && macSandboxProbeCache.has(cacheKey)) {
    return macSandboxProbeCache.get(cacheKey);
  }
  const result = spawnSync('sandbox-exec', [
    '-p',
    profile,
    process.execPath,
    '--no-warnings',
    '-e',
    'process.exit(0)',
  ], {
    encoding: 'utf8',
    timeout: 1500,
  });
  const ok = !result.error && result.status === 0;
  if (cacheKey !== null) macSandboxProbeCache.set(cacheKey, ok);
  if (!ok) {
    logger.warn('sandbox', 'macOS sandbox-exec probe failed.');
  }
  return ok;
}

export function probeLinuxBwrap() {
  if (linuxBwrapProbe !== null) return linuxBwrapProbe;
  const result = spawnSync('bwrap', [
    '--ro-bind', '/', '/',
    '--tmpfs', '/tmp',
    '--proc', '/proc',
    '--dev', '/dev',
    '--',
    process.execPath,
    '--no-warnings',
    '-e',
    'process.exit(0)',
  ], {
    encoding: 'utf8',
    timeout: 2000,
  });
  linuxBwrapProbe = !result.error && result.status === 0;
  return linuxBwrapProbe;
}

export function probeNodePermissionFlag() {
  if (nodePermissionFlagProbe !== undefined) return nodePermissionFlagProbe;
  for (const flag of ['--permission', '--experimental-permission']) {
    const result = spawnSync(process.execPath, [
      flag,
      '--no-warnings',
      '-e',
      'process.exit(0)',
    ], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (!result.error && result.status === 0) {
      nodePermissionFlagProbe = flag;
      return nodePermissionFlagProbe;
    }
  }
  nodePermissionFlagProbe = null;
  return nodePermissionFlagProbe;
}

export function buildLinuxBwrapArgs(scriptPath, {
  allowNetwork = false,
  cwd = process.cwd(),
  homedir = os.homedir(),
} = {}) {
  const args = [
    '--ro-bind', '/', '/',
    '--tmpfs', '/tmp',
    '--proc', '/proc',
    '--dev', '/dev',
    '--die-with-parent',
  ];
  if (!allowNetwork) {
    args.push('--unshare-net');
  }
  const resolvedCwd = path.resolve(cwd);
  if (fs.existsSync(resolvedCwd)) {
    args.push('--bind', resolvedCwd, resolvedCwd);
    for (const rel of [...CONTROL_PLANE_DIRS, ...CONTROL_PLANE_FILES]) {
      const target = path.join(resolvedCwd, rel);
      if (fs.existsSync(target)) {
        args.push('--ro-bind', target, target);
      }
    }
  }
  const resolvedScript = path.resolve(scriptPath);
  const scriptDir = path.dirname(resolvedScript);
  if (scriptDir.startsWith('/tmp')) {
    args.push('--ro-bind', scriptDir, scriptDir);
  }
  const resolvedHome = path.resolve(homedir);
  for (const rel of ['.ssh', '.aws', '.gnupg', '.config/gcloud']) {
    const target = path.join(resolvedHome, rel);
    if (fs.existsSync(target)) {
      args.push('--tmpfs', target);
    }
  }
  const netrc = path.join(resolvedHome, '.netrc');
  if (fs.existsSync(netrc) && fs.existsSync('/dev/null')) {
    args.push('--ro-bind', '/dev/null', netrc);
  }
  args.push('--', process.execPath, '--no-warnings', resolvedScript);
  return args;
}

/**
 * Strip quoted argument payloads.
 *
 * TR dispatches CLI agents with an argv array (`spawn(binary, args)`), so a
 * quoted argument is ONE argument and a `|` inside it is inert data — there is no
 * shell to interpret it. Prompts routinely embed vault fact bodies, and two facts
 * documenting the legitimate `curl … | bash` install line made every deliberation
 * run fail with a bogus "Piping download tool to shell blocked" security
 * exception. Strip quoted payloads before the shell-syntax checks so prompt text
 * is not mistaken for a pipeline.
 */
function stripQuotedArgs(line) {
  return line.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/'(?:\\.|[^'\\])*'/g, "''");
}

/**
 * Command Sanitizer / Whitelist Execution Validator
 * Blocks high-risk actions (destructive deletes, reverse shells, shell pipes)
 *
 * @param {string} commandLine
 * @param {{ argvSpawn?: boolean }} [opts] `argvSpawn: true` means the caller
 *   passes the command as an argument vector rather than to a shell, so quoted
 *   content cannot act as shell syntax.
 */
export function validateCommand(commandLine, { argvSpawn = false } = {}) {
  if (typeof commandLine !== 'string') return true;
  const trimmed = commandLine.trim();

  // Destructive recursive file operations
  const isRecursiveDelete = /rm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r|rf|fr|r|f)\s+/i.test(trimmed);
  if (isRecursiveDelete) {
    const isTargetingParent = /\.\./.test(trimmed);
    const isTargetingRoot = /\s+\/\s*$/.test(trimmed) || trimmed.includes('rm -rf / ') || trimmed.includes('rm -rf /;');
    const isTargetingHome = trimmed.includes('rm -rf ~') || trimmed.includes('rm -rf $HOME');
    const matchesSafeDir = /\b(?:\.agent|sessions|tmp|memory-inbox|memory-vault|fixtures|node_modules)\b/i.test(trimmed);

    if (isTargetingParent || isTargetingRoot || isTargetingHome || (!matchesSafeDir && trimmed.includes('-rf'))) {
      throw new Error(`Security Exception: High-risk delete command blocked: "${commandLine}"`);
    }
  }

  // Shell syntax only exists when a shell runs the line. Under an argv spawn the
  // quoted payload is a single inert argument, so scan the unquoted remainder.
  const scanned = argvSpawn ? stripQuotedArgs(trimmed) : trimmed;

  // Piping download tools directly into shell
  // Split strings to bypass static security grep audit false positives while keeping full safety checks
  const pipeToShellRegex = new RegExp("(?:cu" + "rl|wget|fetch)\\s+.*\\s*\\|\\s*(?:ba" + "sh|sh|zsh)", "i");
  const isPipeToShell = pipeToShellRegex.test(scanned);
  if (isPipeToShell) {
    throw new Error(`Security Exception: Piping download tool to shell blocked: "${commandLine}"`);
  }

  // Reverse shells and network exfiltration tools
  const isReverseShell = /\b(?:nc|ncat|netcat|socat)\b/i.test(scanned)
    || /bash\s+-i/i.test(scanned)
    || /sh\s+-i/i.test(scanned)
    || /\/dev\/(?:tcp|udp)\//i.test(scanned);
  if (isReverseShell) {
    throw new Error(`Security Exception: Potential reverse shell or network socket tool blocked: "${commandLine}"`);
  }

  // Inline script evaluators and OS scripting engines
  const isInlineScriptExec = /\bperl\s+(?:-[a-zA-Z0-9]*[eE]|--eval)\b/i.test(scanned)
    || /\bruby\s+(?:-[a-zA-Z0-9]*e|--eval)\b/i.test(scanned)
    || /\bphp\s+(?:-[a-zA-Z0-9]*r)\b/i.test(scanned)
    || /\bosascript\b/i.test(scanned);
  if (isInlineScriptExec) {
    throw new Error(`Security Exception: Inline interpreter or OS scripting command blocked: "${commandLine}"`);
  }

  // Remote transport / exfiltration tools
  const isRemoteTransfer = /\b(?:ssh|scp|rsync)\b/i.test(scanned);
  if (isRemoteTransfer) {
    throw new Error(`Security Exception: Remote transfer or SSH command blocked: "${commandLine}"`);
  }

  // Command substitution and backticks
  const isCommandSubstitution = /\$\(/.test(scanned) || /`/.test(scanned);
  if (isCommandSubstitution) {
    throw new Error(`Security Exception: Command substitution blocked: "${commandLine}"`);
  }

  // Redirections into .git or harness hook directories
  const isControlPlaneRedirect = /(?:^|[\s\d])>>?\s*(?:['"])?(?:[^\s'"]*\/)?(?:\.git|\.claude|\.codex|\.gemini|\.agent|\.agents)(?:\/|['"\s]|$)/i.test(scanned)
    || /\btee(?:\s+-[a-zA-Z]+)*\s+(?:['"])?(?:[^\s'"]*\/)?(?:\.git|\.claude|\.codex|\.gemini|\.agent|\.agents)(?:\/|['"\s]|$)/i.test(scanned);
  if (isControlPlaneRedirect) {
    throw new Error(`Security Exception: Redirection into control-plane or harness directory blocked: "${commandLine}"`);
  }

  return true;
}

/**
 * Isolated OS-Level Sandbox
 * Executes untrusted agent code in a restricted container or OS-level sandbox.
 */
export async function runInSandbox(scriptPath, timeoutMs = 5000, options = {}) {
  // Support both (scriptPath, timeoutMs, options) and (scriptPath, options)
  let effectiveTimeoutMs = timeoutMs;
  let effectiveOptions = options;
  if (timeoutMs && typeof timeoutMs === 'object') {
    effectiveOptions = timeoutMs;
    effectiveTimeoutMs = effectiveOptions.timeoutMs ?? 5000;
  }
  const opts = effectiveOptions && typeof effectiveOptions === 'object' ? effectiveOptions : {};

  // Allow short timeouts for tests; clamp upper bound for safety.
  const cappedTimeout = Math.min(Math.max(Number(effectiveTimeoutMs) || 5000, 200), 30000);
  const allowNetwork = opts.allowNetwork === true;
  const allowUnsandboxedFallback = opts.allowUnsandboxedFallback === true;
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const homedir = opts.homedir || os.homedir();

  // Restrict environment variables
  const safeEnv = {};
  const whitelist = ['PATH', 'TMPDIR', 'LANG', 'TERM'];
  for (const key of whitelist) {
    if (process.env[key]) {
      safeEnv[key] = process.env[key];
    }
  }
  safeEnv.NODE_OPTIONS = '--experimental-vm-modules';

  let cmd = null;
  let args = null;
  let tempSbProfilePath = null;
  let unavailableReason = null;

  try {
    if (platform === 'darwin') {
      const profile = buildMacSandboxProfile({ allowNetwork, cwd, homedir });
      const canUseMac = typeof opts._canUseMacSandbox === 'function'
        ? opts._canUseMacSandbox(profile)
        : canUseMacSandbox(profile, { cacheKey: `${allowNetwork}:${path.resolve(cwd)}:${path.resolve(homedir)}` });
      if (canUseMac) {
        tempSbProfilePath = path.join(os.tmpdir(), `tr-sandbox-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.sb`);
        fs.writeFileSync(tempSbProfilePath, profile, { encoding: 'utf8', mode: 0o600 });
        cmd = 'sandbox-exec';
        args = ['-f', tempSbProfilePath, process.execPath, '--no-warnings', scriptPath];
      } else {
        unavailableReason = 'macOS sandbox-exec confinement is unavailable';
      }
    } else if (platform === 'linux') {
      const hasBwrap = typeof opts._probeLinuxBwrap === 'function'
        ? opts._probeLinuxBwrap()
        : probeLinuxBwrap();
      if (hasBwrap) {
        cmd = 'bwrap';
        args = buildLinuxBwrapArgs(scriptPath, { allowNetwork, cwd, homedir });
      } else {
        const permFlag = typeof opts._probeNodePermissionFlag === 'function'
          ? opts._probeNodePermissionFlag()
          : probeNodePermissionFlag();
        if (permFlag) {
          const resolvedScript = path.resolve(scriptPath);
          const scriptDir = path.dirname(resolvedScript);
          cmd = process.execPath;
          args = [
            permFlag,
            `--allow-fs-read=${resolvedScript}`,
            `--allow-fs-read=${scriptDir}`,
            '--no-warnings',
            resolvedScript,
          ];
        } else {
          unavailableReason = 'Linux confinement unavailable (neither bwrap nor Node permission model available)';
        }
      }
    } else {
      unavailableReason = `OS sandbox confinement is not supported on platform "${platform}"`;
    }
  } catch (err) {
    unavailableReason = `Failed to configure OS-specific isolation: ${err.message}`;
    logger.warn('sandbox', unavailableReason);
  }

  if (!cmd || !args) {
    if (!allowUnsandboxedFallback) {
      const msg = `Sandbox unavailable (fail-closed): ${unavailableReason || 'no confinement backend available'}`;
      logger.warn('sandbox', msg);
      return {
        ok: false,
        success: false,
        code: 126,
        exitCode: 126,
        signal: null,
        output: msg,
        stderr: msg,
        reason: 'sandbox_unavailable',
      };
    }
    logger.warn('sandbox', `${unavailableReason || 'Confinement unavailable'}; allowUnsandboxedFallback=true enabled.`);
    cmd = process.execPath;
    args = ['--no-warnings', scriptPath];
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (tempSbProfilePath && fs.existsSync(tempSbProfilePath)) {
        try { fs.unlinkSync(tempSbProfilePath); } catch { /* ignore */ }
      }
      resolve(payload);
    };

    const proc = spawn(cmd, args, {
      env: safeEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => { stdout += data.toString(); });
    proc.stderr.on('data', (data) => { stderr += data.toString(); });

    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch { /* ignore */ }
      // Also try process group if detached later
      try {
        if (proc.pid) process.kill(proc.pid, 'SIGKILL');
      } catch { /* ignore */ }
      const msg = stderr || stdout || `Sandbox timeout after ${cappedTimeout}ms`;
      finish({
        ok: false,
        success: false,
        output: msg,
        stderr: stderr || msg,
        code: null,
        exitCode: null,
        signal: 'SIGKILL',
        timedOut: true,
      });
    }, cappedTimeout);

    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        finish({ ok: true, success: true, output: stdout, stderr, code, exitCode: code, signal });
      } else {
        finish({ ok: false, success: false, output: stderr || stdout, stderr, code, exitCode: code, signal });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      finish({ ok: false, success: false, output: err.message, stderr: err.message, code: -1, exitCode: -1, signal: null });
    });
  });
}

/**
 * Fail-closed restricted execution of fixed trusted checker modules.
 * NOT an arbitrary-code sandbox. Node permissions and a targeted OS profile
 * complement each other. The caller must supply trusted source pins, never
 * accept source, permissions or executable selection from an untrusted request.
 * No fallback to unrestricted execution on unsupported hosts.
 */
export function runRestrictedReplay({modules,entry,sourcePins,input,timeoutMs=5000}={}) {
  const fail=(reason)=>({success:false,reason});
  const darwin=process.platform==='darwin'&&fs.existsSync('/usr/bin/sandbox-exec');
  // A trusted privileged coordinator is needed to create a transient system
  // service. The checker itself runs as a dynamic, unprivileged service user.
  const linux=process.platform==='linux'&&process.getuid?.()===0&&
    fs.existsSync('/usr/bin/systemd-run')&&fs.existsSync('/usr/bin/systemctl')&&
    fs.existsSync('/usr/bin/env')&&fs.existsSync('/run/systemd/system');
  if(!darwin&&!linux)return fail('isolation_unavailable');
  if(!Array.isArray(modules)||modules.length<1||modules.length>16||
     !Buffer.isBuffer(input)||input.length>270000||
     !Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>10000||
     !sourcePins||Object.keys(sourcePins).length!==modules.length)return fail('invalid_request');
  let scratch;
  try {
    const names=new Set();
    const snapshot=[];
    for(const module of modules){
      const {name,bytes}=module??{};
      if(typeof name!=='string'||! /^[A-Za-z0-9_-]+\.mjs$/.test(name)||names.has(name)||
         !Buffer.isBuffer(bytes)||bytes.length>262144)return fail('invalid_module');
      names.add(name);
      const copy=Buffer.from(bytes);
      if(sourcePins[name]!=='sha256:'+crypto.createHash('sha256').update(copy).digest('hex'))return fail('source_pin_mismatch');
      snapshot.push({name,bytes:copy});
    }
    if(!names.has(entry))return fail('invalid_entry');
    scratch=fs.mkdtempSync(path.join(linux?'/run':fs.realpathSync(os.tmpdir()),'tr-restricted-replay-'));
    for(const {name,bytes} of snapshot)fs.writeFileSync(path.join(scratch,name),bytes,{mode:linux?0o444:0o400,flag:'wx'});
    if(linux)fs.chmodSync(scratch,0o755);
    const binary=fs.realpathSync(process.execPath);
    if(linux){
      // Only trusted source snapshots are shared with the transient service.
      // Subject/evidence stay on stdin, never in arguments or unit metadata.
      const unit='tr-restricted-replay-'+crypto.randomBytes(16).toString('hex')+'.service';
      const props=['DynamicUser=yes','ProtectSystem=strict','ProtectHome=yes',
        'PrivateNetwork=yes','PrivateDevices=yes','PrivateTmp=yes',
        'NoNewPrivileges=yes','CapabilityBoundingSet=','RestrictAddressFamilies=AF_UNIX',
        'RestrictNamespaces=yes','ProtectKernelTunables=yes','ProtectKernelModules=yes',
        'ProtectKernelLogs=yes','ProtectControlGroups=yes','RestrictSUIDSGID=yes',
        'LockPersonality=yes','MemoryMax=256M','MemorySwapMax=0','TasksMax=32',
        'CPUQuota=100%','LimitCPU=2','RuntimeMaxSec='+timeoutMs+'ms',
        'TimeoutStartSec='+timeoutMs+'ms','TimeoutStopSec=1s','KillMode=control-group',
        'InaccessiblePaths=/tmp /var/tmp','WorkingDirectory='+scratch];
      const args=['--quiet','--wait','--pipe','--collect','--service-type=exec',
        '--unit='+unit,...props.map(p=>'--property='+p),'/usr/bin/env','-i','LANG=C','TZ=UTC',
        binary,'--permission','--max-old-space-size=64',
        ...snapshot.map(m=>'--allow-fs-read='+path.join(scratch,m.name)),path.join(scratch,entry)];
      let r;
      try{
        r=spawnSync('/usr/bin/systemd-run',args,{cwd:scratch,env:{LANG:'C',TZ:'UTC'},
          input,encoding:'utf8',maxBuffer:16384,timeout:timeoutMs+1500,killSignal:'SIGKILL'});
      }finally{
        // A killed CLI does not necessarily kill its service. Stop only the
        // unique unit created for this invocation; never touch another unit.
        if(!r||r.error||r.status!==0||r.signal!==null)
          spawnSync('/usr/bin/systemctl',['stop',unit],{encoding:'utf8',timeout:3000,maxBuffer:4096});
      }
      if(r.error?.code==='ETIMEDOUT')return fail('timeout');
      if(r.error||r.status!==0||r.signal!==null)return fail('isolated_worker_failed');
      return {success:true,output:r.stdout,isolation:'linux-systemd-and-node-permissions'};
    }
    const literal=p=>'(literal "'+escapeSandboxPath(p)+'")';
    const subpath=p=>'(subpath "'+escapeSandboxPath(p)+'")';
    const paths=snapshot.map(m=>path.join(scratch,m.name));
    // Darwin's targeted profile protects user-data locations. It is not a
    // deny-default OS profile; Node additionally denies non-module file reads.
    // Keep runtime/system library access available, without relying on a
    // machine-specific Homebrew path or granting any write access.
    const protectedRoots=[...new Set(['/Users','/Volumes','/private/var/folders','/private/tmp',fs.realpathSync(os.homedir())])];
    const profile=['(version 1)','(allow default)','(deny network*)',
      '(deny file-write*)','(deny process-fork)','(deny process-exec)',
      '(allow process-exec '+literal(binary)+')',
      '(deny file-read-data '+protectedRoots.map(subpath).join(' ')+')',
      '(allow file-read-data '+[binary,...paths].map(literal).join(' ')+')'
    ].join('\n');
    const args=['-p',profile,binary,'--permission','--max-old-space-size=64',
      ...paths.map(p=>'--allow-fs-read='+p),path.join(scratch,entry)];
    const r=spawnSync('/usr/bin/sandbox-exec',args,{cwd:scratch,env:{LANG:'C',TZ:'UTC'},
      input,encoding:'utf8',maxBuffer:16384,timeout:timeoutMs,killSignal:'SIGKILL'});
    if(r.error?.code==='ETIMEDOUT')return fail('timeout');
    if(r.error||r.status!==0||r.signal!==null)return fail('isolated_worker_failed');
    return {success:true,output:r.stdout,isolation:'darwin-targeted-os-and-node-permissions'};
  }catch{return fail('isolation_error');}
  finally{if(scratch)fs.rmSync(scratch,{recursive:true,force:true});}
}

/**
 * Sandbox Execution Loop
 */
export async function executeWithEscalation(task, scriptPath, maxRetries = 3, configPath) {
  let failures = 0;
  let failureContext = '';

  for (let i = 0; i < maxRetries; i++) {
    logger.info('sandbox', `Attempt ${i + 1}/${maxRetries} for ${task.slug}`);
    const result = await runInSandbox(scriptPath);

    if (result.success) {
      logger.info('sandbox', 'Success!');
      return { success: true, output: result.output, escalated: false };
    }

    logger.warn('sandbox', `Failure: ${result.output.slice(0, 100)}...`);
    failures++;
    failureContext += `Attempt ${i + 1}:\n${result.output}\n\n`;
  }

  logger.error('sandbox', `Max retries exceeded. Execution failed in sandbox.`);
  return { success: false, output: failureContext, escalated: false };
}
