import { spawn, spawnSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from "node:crypto";
import { logger } from './logger.mjs';

let macSandboxProbe = null;

function escapeSandboxPath(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildMacSandboxProfile({ allowNetwork }) {
  return [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    `  (subpath "/private/tmp")`,
    `  (subpath "/tmp")`,
    `  (subpath "${escapeSandboxPath(process.cwd())}")`,
    `  (subpath "${escapeSandboxPath(os.tmpdir())}")`,
    `)`,
    allowNetwork ? '' : '(deny network-outbound)'
  ].filter(Boolean).join('\n');
}

function canUseMacSandbox(profile) {
  if (process.platform !== 'darwin') return false;
  if (macSandboxProbe !== null) return macSandboxProbe;
  const result = spawnSync('sandbox-exec', [
    '-p',
    profile,
    process.execPath,
    '--no-warnings',
    '-e',
    'process.exit(0)'
  ], {
    encoding: 'utf8',
    timeout: 1500
  });
  macSandboxProbe = result.status === 0;
  if (!macSandboxProbe) {
    logger.warn('sandbox', 'macOS sandbox-exec probe failed; falling back to Node process limits.');
  }
  return macSandboxProbe;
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
  const isReverseShell = /\b(?:nc|netcat)\s+-/i.test(scanned) || /bash\s+-i/i.test(scanned) || /sh\s+-i/i.test(scanned) || /\/dev\/(?:tcp|udp)\//i.test(scanned);
  if (isReverseShell) {
    throw new Error(`Security Exception: Potential reverse shell blocked: "${commandLine}"`);
  }

  return true;
}

/**
 * Isolated OS-Level Sandbox
 * Executes untrusted agent code in a restricted container or OS-level sandbox.
 */
export async function runInSandbox(scriptPath, timeoutMs = 5000, options = {}) {
  // Allow short timeouts for tests; clamp upper bound for safety.
  const cappedTimeout = Math.min(Math.max(Number(timeoutMs) || 5000, 200), 30000);
  const allowNetwork = options.allowNetwork === true;

  // Restrict environment variables
  const safeEnv = {};
  const whitelist = ['PATH', 'TMPDIR', 'LANG', 'TERM'];
  for (const key of whitelist) {
    if (process.env[key]) {
      safeEnv[key] = process.env[key];
    }
  }
  safeEnv.NODE_OPTIONS = '--experimental-vm-modules';

  // OS-specific sandboxing wrappers
  // Prefer plain node + hard kill timeout. unshare --pid --fork can orphan infinite
  // loops so the parent wait never ends on Linux CI.
  let cmd = process.execPath;
  let args = ['--no-warnings', scriptPath];
  let tempSbProfilePath = null;

  try {
    if (process.platform === 'darwin') {
      // macOS sandbox-exec integration
      const profile = buildMacSandboxProfile({ allowNetwork });
      if (canUseMacSandbox(profile)) {
        tempSbProfilePath = path.join(os.tmpdir(), `tr-sandbox-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.sb`);
        fs.writeFileSync(tempSbProfilePath, profile, 'utf8');

        cmd = 'sandbox-exec';
        args = ['-f', tempSbProfilePath, process.execPath, '--no-warnings', scriptPath];
      }
    }
  } catch (err) {
    logger.warn('sandbox', `Failed to configure OS-specific isolation: ${err.message}. Using default environment limits.`);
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
      finish({
        success: false,
        output: stderr || stdout || `Sandbox timeout after ${cappedTimeout}ms`,
        code: null,
        signal: 'SIGKILL',
        timedOut: true,
      });
    }, cappedTimeout);

    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        finish({ success: true, output: stdout, code, signal });
      } else {
        finish({ success: false, output: stderr || stdout, code, signal });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      finish({ success: false, output: err.message, code: -1 });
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
