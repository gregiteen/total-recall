#!/usr/bin/env node
/**
 * Auth CLI Handler
 * Executed via: npx total-recall auth <subcommand>
 * Subcommands: status, passkey, google, probe, session
 * Exit codes: 0 ok, 1 usage/error, 2 not configured
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hostSecretsBrainDir } from './src/host-secrets-store.mjs';
import { HOST_RUNTIME_REQUIRED, importHostModule } from './src/host-runtime.mjs';

function resolveTrPath() {
  const localTr = path.join(process.cwd(), 'bin', 'total-recall.mjs');
  if (fs.existsSync(localTr)) return localTr;
  const parentTr = path.join(process.cwd(), '..', 'total-recall', 'bin', 'total-recall.mjs');
  if (fs.existsSync(parentTr)) return parentTr;
  return null;
}

async function resolveSecret(key) {
  const { getSecret } = await import('./src/secrets-store.mjs');
  const result = await getSecret(hostSecretsBrainDir(), key, { actor: 'auth-cli', action: 'use' });
  return result.found ? result.value : null;
}

function resolveBrainDir() {
  return hostSecretsBrainDir();
}

async function listStoredPasskeys() {
  const { listPasskeys } = await import('./src/webauthn-store.mjs');
  return listPasskeys(resolveBrainDir());
}

async function handleStatus(subArgs, json) {
  if (Array.isArray(subArgs) && (subArgs.includes('--help') || subArgs.includes('-h') || subArgs[0] === 'help')) {
    console.log('Usage: total-recall auth status [--json]');
    return;
  }
  const passkeys = await listStoredPasskeys();
  const { createGoogleOAuth } = await import('./src/google-oauth.mjs');
  const { loadSecretsSync } = await import('./src/secrets-gateway.mjs');
  const brainDir = resolveBrainDir();
  const secrets = loadSecretsSync(brainDir);
  const google = createGoogleOAuth({ brainDir, load: () => secrets });
  let googleClientId = null;
  try { googleClientId = google.config().clientId; } catch { /* incomplete settings do not enable Google sign-in */ }
  const googleReady = Boolean(googleClientId);

  const status = {
    passkey: {
      enabled: true,
      registered_count: passkeys.length,
      credentials: passkeys.map((p) => ({
        id: p.id,
        label: p.label || 'Passkey',
        created_at: p.created_at || null,
        backed_up: Boolean(p.backedUp),
      })),
    },
    google_oauth2: {
      configured: googleReady,
      client_id: googleClientId ? `${googleClientId.slice(0, 12)}…` : null,
      has_secret: typeof secrets.GOOGLE_CLIENT_SECRET === 'string' && Boolean(secrets.GOOGLE_CLIENT_SECRET.trim()),
    },
    system: {
      status: 'local-configuration-read',
      providerVerified: false,
      brain_dir: resolveBrainDir(),
    },
  };

  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log('Total Recall Auth Engine');
  console.log('───────────────────────────────────────────────────────');
  console.log(`Passkey WebAuthn : Enabled (${passkeys.length} credential${passkeys.length === 1 ? '' : 's'})`);
  if (passkeys.length > 0) {
    for (const p of passkeys) {
      console.log(`  • [${p.label || 'Passkey'}] ID: ${p.id.slice(0, 16)}… (${p.created_at || 'unknown date'})`);
    }
  } else {
    console.log('  • No passkeys registered in the vault');
  }

  console.log(`Google OAuth2    : ${googleReady ? 'Configured' : 'Not Configured'}`);
  if (googleClientId) {
    console.log(`  • Client ID    : ${googleClientId.slice(0, 16)}…`);
  } else {
    console.log('  • Configure the client credentials, callback URI and email allowlist through auth');
  }
}

async function handlePasskey(subArgs, json) {
  const action = subArgs[0] || 'list';

  if (action === 'help' || action === '--help' || action === '-h') {
    console.log('Usage: total-recall auth passkey [list|status|delete <id>] [--json]');
    return;
  }

  const passkeys = await listStoredPasskeys();

  if (action === 'list') {
    if (json) {
      console.log(JSON.stringify({ count: passkeys.length, passkeys }, null, 2));
      return;
    }
    console.log(`Registered Passkeys: ${passkeys.length}`);
    for (const p of passkeys) {
      console.log(`• ${p.label || 'Passkey'} [${p.id}]`);
    }
    return;
  }

  if (action === 'status') {
    const res = { enabled: true, count: passkeys.length };
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Passkey status: ${passkeys.length > 0 ? 'Active' : 'No credentials registered'}`);
    }
    return;
  }

  if (action === 'delete' || action === 'remove' || action === 'rm') {
    const id = subArgs[1];
    if (!id) {
      console.error('Credential ID required: total-recall auth passkey delete <id>');
      process.exitCode = 1;
      return;
    }
    const { deletePasskey } = await import('./src/webauthn-store.mjs');
    const result = deletePasskey(resolveBrainDir(), id);
    if (!result.found) {
      console.error(`Passkey not found: ${id}`);
      process.exitCode = 1;
      return;
    }
    if (json) {
      console.log(JSON.stringify({ success: true, deleted: id }));
    } else {
      console.log(`Passkey removed: ${id}`);
    }
    return;
  }

  console.error(`Unknown passkey action: ${action}`);
  process.exitCode = 1;
}

async function handleGoogle(subArgs, json) {
  const action = subArgs[0] || 'status';
  if (action === 'help' || action === '--help' || action === '-h') {
    console.log('Usage: total-recall auth google [status|connect|accounts|refresh <id>|disconnect <id>] [--json]');
    return;
  }
  const { createGoogleOAuth } = await import('./src/google-oauth.mjs');
  const google = createGoogleOAuth({ brainDir: resolveBrainDir() });
  if (action === 'accounts') {
    const accounts = google.status();
    if (json) {
      console.log(JSON.stringify({ accounts }));
    } else {
      console.log(`Google Connected Accounts: ${accounts.length}`);
      for (const a of accounts) {
        console.log(`  • [${a.status}] ${a.email || a.account_id} (Expires: ${a.expiry || 'never'})`);
      }
    }
    return;
  }
  if (action === 'refresh' || action === 'disconnect') {
    if (!subArgs[1]) {
      console.error(`Google account identifier required: total-recall auth google ${action} <id>`);
      process.exitCode = 1;
      return;
    }
    if (action === 'refresh') {
      await google.access(subArgs[1]);
      const accounts = google.status();
      if (json) console.log(JSON.stringify({ accounts }));
      else console.log(`Account ${subArgs[1]} refreshed.`);
    } else {
      const res = await google.disconnect(subArgs[1]);
      if (json) console.log(JSON.stringify(res));
      else console.log(`Account ${subArgs[1]} disconnected.`);
    }
    return;
  }
  if (!['status', 'connect'].includes(action)) {
    console.error(`Unknown action: ${action}. Use: total-recall auth google [status|connect|accounts|refresh|disconnect]`);
    process.exitCode = 1;
    return;
  }
  let cfg;
  try { cfg = google.config(); } catch {
    console.log(JSON.stringify({ configured: false, error: 'Configure GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and GOOGLE_ALLOWED_EMAILS in auth' }));
    process.exitCode = 2;
    return;
  }
  // Browser initiation sets its own HttpOnly state cookie; never manufacture a state-less consent URL in the CLI.
  const authUrl = new URL('/auth/google', cfg.redirectUri).href;
  const out = { configured: true, client_id: `${cfg.clientId.slice(0, 12)}…`, redirect_uri: cfg.redirectUri, auth_url: authUrl };
  console.log(json ? JSON.stringify(out) : `Open sign-in: ${authUrl}`);
}

async function handleProbe(subArgs, json) {
  if (Array.isArray(subArgs) && (subArgs.includes('--help') || subArgs.includes('-h') || subArgs[0] === 'help')) {
    console.log('Usage: total-recall auth probe [--json]');
    return;
  }
  const host = process.env.TR_HOST || 'http://localhost:3000';
  const endpoints = ['/auth/status', '/auth/providers', '/health'];
  const results = [];

  for (const ep of endpoints) {
    const url = `${host}${ep}`;
    const startTime = Date.now();
    try {
      const res = await fetch(url);
      const latencyMs = Date.now() - startTime;
      results.push({
        endpoint: ep,
        url,
        status: res.status,
        ok: res.ok,
        latency_ms: latencyMs,
      });
    } catch (err) {
      results.push({
        endpoint: ep,
        url,
        status: 0,
        ok: false,
        error: err.message,
        latency_ms: Date.now() - startTime,
      });
    }
  }

  const allOk = results.every((r) => r.ok && r.status === 200);

  if (json) {
    console.log(JSON.stringify({ success: allOk, probes: results }, null, 2));
  } else {
    console.log('Auth Endpoint 200 Probes:');
    for (const r of results) {
      const badge = r.status === 200 ? ' 200 OK' : ` ${r.status || 'CONN_ERR'}`;
      console.log(`  ${badge} ${r.endpoint.padEnd(20)} (${r.latency_ms}ms)`);
    }
  }
  if (!allOk) process.exitCode = 1;
}

async function handleSession(subArgs, json) {
  if (Array.isArray(subArgs) && (subArgs.includes('--help') || subArgs.includes('-h') || subArgs[0] === 'help')) {
    console.log('Usage: total-recall auth session [--json]');
    return;
  }
  const brain = resolveBrainDir();
  const secretExists = Boolean(await resolveSecret('SESSION_SECRET'));

  const payload = {
    session_secret_configured: secretExists,
    mode: 'secure-http-only-cookie',
    ttl_hours: 24,
  };

  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('Session Security Status:');
    console.log(`  Session Secret : ${secretExists ? 'Present' : 'Not generated yet'}`);
    console.log('  Cookie Policy  : HttpOnly, SameSite=Lax');
    console.log('  Token Format   : Signed JWT');
  }
}

async function handleSecret(subArgs, json) {
  const { default: secretCli } = await import('./src/cli-secret.mjs');
  const forwarded = json && !subArgs.includes('--json') ? [...subArgs, '--json'] : subArgs;
  await secretCli(forwarded);
}

async function handleAudit(subArgs, json) {
  if (Array.isArray(subArgs) && (subArgs.includes('--help') || subArgs.includes('-h') || subArgs[0] === 'help')) {
    console.log('Usage: total-recall auth audit [--json]');
    return;
  }
  const brain = resolveBrainDir();
  const findings = [];

  // Check 1: The same canonical passkey state the owner reads and writes.
  try {
    const { resolveWebAuthnPath } = await import('./src/webauthn-store.mjs');
    const { authState } = await import('./src/metadata-state.mjs');
    await listStoredPasskeys();
    const { documentPath } = authState(resolveWebAuthnPath(brain));
    const stats = fs.lstatSync(documentPath, { throwIfNoEntry: false });
    const mode = stats && (stats.mode & 0o777);
    if (stats && mode !== 0o600 && mode !== 0o400) {
      findings.push({
        target: 'webauthn.json',
        severity: 'HIGH',
        message: `Passkey state permissions are ${mode.toString(8)}, expected 0600 or 0400`,
      });
    }
  } catch {
    findings.push({
      target: 'webauthn.json',
      severity: 'HIGH',
      message: 'Could not read or validate the Auth passkey state',
    });
  }

  // Check 2: Session secret entropy
  const sessionSecret = await resolveSecret('SESSION_SECRET');
  if (!sessionSecret) {
    findings.push({
      target: 'SESSION_SECRET',
      severity: 'MEDIUM',
      message: 'SESSION_SECRET not stored in secrets store; session signing unavailable; initialize through auth',
    });
  } else if (sessionSecret.length < 32) {
    findings.push({
      target: 'SESSION_SECRET',
      severity: 'HIGH',
      message: 'SESSION_SECRET length is under 32 characters (insufficient entropy)',
    });
  }

  // Check 3: Google OAuth2 paired credentials
  const gId = await resolveSecret('GOOGLE_CLIENT_ID');
  const gSec = await resolveSecret('GOOGLE_CLIENT_SECRET');
  if (gId && !gSec) {
    findings.push({
      target: 'GOOGLE_CLIENT_SECRET',
      severity: 'CRITICAL',
      message: 'GOOGLE_CLIENT_ID is set but GOOGLE_CLIENT_SECRET is missing',
    });
  }

  const passed = findings.filter((f) => f.severity === 'CRITICAL' || f.severity === 'HIGH').length === 0;
  const report = {
    audit: 'Total Recall Auth Security Baseline',
    passed,
    findings_count: findings.length,
    findings,
    timestamp: new Date().toISOString(),
  };

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('Total Recall Auth Security Audit Report');
    console.log('───────────────────────────────────────────────────────');
    console.log(`Status : ${passed ? ' PASSED' : ' ISSUES DETECTED'} (${findings.length} findings)`);
    if (findings.length === 0) {
      console.log('All auth credentials, WebAuthn stores, and session configurations pass baseline checks.');
    } else {
      for (const f of findings) {
        console.log(`  [${f.severity}] ${f.target}: ${f.message}`);
      }
    }
  }
  if (!passed) process.exitCode = 1;
}

async function handleRotate(subArgs, json) {
  if (Array.isArray(subArgs) && (subArgs.includes('--help') || subArgs.includes('-h') || subArgs[0] === 'help')) {
    console.log('Usage: total-recall auth rotate [--collaboration] [--json]');
    return;
  }
  const { createSessionCredentials } = await import('./src/session-credentials.mjs');
  const purpose = subArgs.includes('--collaboration') ? 'collaboration' : 'dashboard';
  const result = createSessionCredentials({ brainDir: resolveBrainDir() }).rotateSession(purpose);
  console.log(json ? JSON.stringify(result) : 'Auth signing credential rotated; existing sessions are invalidated.');
}

async function handlePassword(args, json) {
  if (!Array.isArray(args) || args.includes('--help') || args.includes('-h') || args[0] === 'help') {
    console.log('Usage: total-recall auth password set --stdin [--force-reset]');
    console.log('       total-recall auth password status [--json]');
    return;
  }
  if (args[0] === 'status') {
    const { createSessionCredentials } = await import('./src/session-credentials.mjs');
    const state = createSessionCredentials({ brainDir: resolveBrainDir() }).dashboardState();
    if (json) {
      console.log(JSON.stringify(state));
    } else {
      console.log(`Dashboard Password: ${state.configured ? 'Configured' : 'Not configured'}`);
      if (state.forcePasswordReset) console.log('  • Password reset is currently enforced');
    }
    return;
  }
  if (args[0] !== 'set' || !args.includes('--stdin') || args.slice(1).some(value => !['--stdin', '--force-reset'].includes(value))) {
    console.error('Use: total-recall auth password set --stdin [--force-reset]');
    process.exitCode = 1;
    return;
  }
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) { size += chunk.length; if (size > 8192) { console.error('Password input exceeds limit'); process.exitCode = 1; return; } chunks.push(chunk); }
  const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  const { createSessionCredentials } = await import('./src/session-credentials.mjs');
  const result = await createSessionCredentials({ brainDir: resolveBrainDir() }).setDashboardPassword(password, { forcePasswordReset: args.includes('--force-reset') });
  console.log(json ? JSON.stringify(result) : 'Dashboard credential saved through auth; existing sessions invalidated.');
}

export async function run(argv = []) {
  let args = Array.isArray(argv) ? [...argv] : [];
  if (args[0] && args[0].endsWith('node')) args = args.slice(1);
  if (args[0] && (args[0].endsWith('cli.mjs') || args[0].endsWith('total-recall') || args[0] === 'auth')) args = args.slice(1);
  if (args[0] === 'auth') args = args.slice(1);

  const isJson = args.includes('--json') || args.includes('-j');
  const filteredArgs = args.filter((a) => a !== '--json' && a !== '-j');
  const command = filteredArgs[0] || 'status';
  const rest = filteredArgs.slice(1);

  switch (command) {
    case 'status':
      await handleStatus(rest, isJson);
      break;
    case 'audit':
      await handleAudit(rest, isJson);
      break;
    case 'rotate':
      await handleRotate(rest, isJson);
      break;
    case 'password':
      await handlePassword(rest, isJson);
      break;
    case 'passkey':
      await handlePasskey(rest, isJson);
      break;
    case 'key': {
      if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
        console.log('Usage: total-recall auth key list [--json]');
        console.log('       total-recall auth key issue <name> --scopes <csv> [--role <role>] [--kind <kind>] [--expires <date>] [--json]');
        console.log('       total-recall auth key revoke <id> [--json]');
        console.log('       total-recall auth key usage [id] [--json]');
        console.log('       total-recall auth key roles [--json]');
        console.log('       total-recall auth key role-set <name> --scopes <csv> [--json]');
        console.log('       total-recall auth key profile-list <verified-profile> [--json]');
        console.log('       total-recall auth key profile-grant <verified-profile> --scope <literal-scope> --expires <date> --yes [--json]');
        console.log('       total-recall auth key profile-revoke <verified-profile> --scope <literal-scope> --yes [--json]');
        break;
      }
      const { createKeyStore } = await import('./src/access-keys.mjs');
      const store = createKeyStore({ brainDir: resolveBrainDir() });
      const [action = 'list', id] = rest;
      const flag = name => { const at = rest.indexOf(name); return at < 0 ? undefined : rest[at + 1]; };
      let result;
      if (action === 'list') {
        const keys = store.loadKeys().map(({ token_hash, ...key }) => key);
        if (isJson) {
          console.log(JSON.stringify(keys));
        } else {
          console.log(`Access Keys: ${keys.length}`);
          for (const k of keys) {
            const status = k.revoked ? '[REVOKED]' : '[ACTIVE]';
            console.log(`  • ${status} ${k.name} (${k.token_prefix}…)`);
            console.log(`    ID: ${k.id}`);
            console.log(`    Scopes: ${(k.scopes || []).join(', ') || 'none'}`);
            if (k.expires_at) console.log(`    Expires: ${k.expires_at}`);
            if (k.last_used_at) console.log(`    Last used: ${k.last_used_at} (${k.hit_count} hits)`);
          }
        }
        break;
      } else if (['profile-list','profile-grant','profile-revoke'].includes(action)) {
        const { createProfileGrants } = await import('./src/profile-grants.mjs');
        const { brainDir } = await importHostModule('src/core/local-config.mjs');
        const grants = createProfileGrants({ brainDir });
        if (action === 'profile-list') result = grants.list(id);
        else {
          if (!rest.includes('--yes')) throw new Error('Explicit --yes required for profile grant changes');
          result = grants.change({ profile: id, scope: flag('--scope'), action: action === 'profile-grant' ? 'grant' : 'revoke', expiresAt: flag('--expires') });
        }
      } else if (action === 'issue') {
        result = store.issueKey(id, { scopes: flag('--scopes')?.split(','), role: flag('--role'), kind: flag('--kind'), expires_at: flag('--expires') });
      } else if (action === 'revoke') {
        result = store.revokeKey(id);
      } else if (action === 'usage') {
        result = store.listKeyUsage(id);
      } else if (action === 'roles') {
        result = store.loadRoles();
      } else if (action === 'role-set') {
        result = store.setRole(id, flag('--scopes')?.split(','));
      } else {
        console.error('Use: total-recall auth key list|issue|revoke|usage|roles|role-set');
        process.exitCode = 1;
        break;
      }
      if (isJson) {
        console.log(JSON.stringify(result));
      } else {
        if (action === 'issue') {
          console.log(`Key issued: ${result.name} (${result.id})`);
          console.log(`Token: ${result.token}`);
          console.log('Store this token now; it will not be displayed again.');
        } else if (action === 'revoke') {
          console.log(`Key revoked: ${id}`);
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      }
      break;
    }
    case 'link-status':
    case 'link-connect':
    case 'link-disconnect': {
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log(`Usage: total-recall auth ${command}\n\nNative Link wallet enrollment and local disconnect.`);
        break;
      }
      const { linkStatus, linkConnect, linkDisconnect } = await import('./src/link-wallet.mjs');
      if (rest.length !== 0) {
        console.log(JSON.stringify({ok:false,error:'invalid_arguments'}));
        process.exitCode=1;break;
      }
      const result=await (command==='link-status'?linkStatus():command==='link-connect'?linkConnect():linkDisconnect());
      console.log(JSON.stringify(result));
      if(!result.ok)process.exitCode=1;
      break;
    }
    case 'agent': {
      // Sign in an agent CLI that authenticates on its own terminal. The pty lives in
      // scripts/agent-login-pty.py because Node has none and this plugin carries no pty library;
      // this routes the plugin's own surface to it.
      if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') {
        console.log('Usage: total-recall auth agent list [--json]');
        console.log('       total-recall auth agent login <agent> [--code <code>] [--code-file <path>] [--url-file <path>] [--json]');
        console.log('       total-recall auth agent codex-login <status [--nodes]|adopt [--yes]|sync|refresh|homes|home-add <dir>|home-remove <dir>> [--json]');
        break;
      }
      // The Codex ChatGPT login is a mesh credential (codex_auth_json); one implementation under both names.
      if (rest[0] === 'codex-login') {
        await handleSecret(rest, isJson);
        break;
      }
      const { loginAgent, AGENT_LOGIN_PROFILES } = await import('./src/agent-login.mjs');
      const [action = 'list', name] = rest;
      const flag = (n) => { const at = rest.indexOf(n); return at < 0 ? undefined : rest[at + 1]; };
      if (action === 'list') {
        const list = Object.keys(AGENT_LOGIN_PROFILES).map((id) => ({ id, ...AGENT_LOGIN_PROFILES[id] }));
        if (isJson) {
          console.log(JSON.stringify(list));
        } else {
          console.log('Supported Agent Profiles:');
          for (const item of list) {
            console.log(`  • ${item.id}: ${item.name || item.id}`);
          }
        }
        break;
      }
      if (action !== 'login') {
        console.error('Use: total-recall auth agent list | total-recall auth agent login <agent>');
        process.exitCode = 1;
        break;
      }
      const result = await loginAgent({
        agent: name,
        code: flag('--code'),
        codeFile: flag('--code-file'),
        urlFile: flag('--url-file'),
        onEvent: (event) => { if (!isJson && event.event === 'url') console.log('\nOpen this URL and approve it:\n' + event.url + '\n'); },
      });
      if (isJson) console.log(JSON.stringify(result));
      else if (result.ok) console.log(result.alreadySignedIn ? `${name} is already signed in.` : `${name} signed in.`);
      else console.log(`${name} is not signed in. ${result.error || result.reason || ''} ${result.hint || ''}`.trim());
      if (!result.ok) process.exitCode = 2;
      break;
    }
    case 'google':
      await handleGoogle(rest, isJson);
      break;
    case 'probe':
      await handleProbe(rest, isJson);
      break;
    case 'session':
      await handleSession(rest, isJson);
      break;
    case 'secret':
    case 'secrets':
      await handleSecret(rest, isJson);
      break;
    case 'help':
    case '--help':
    case '-h':
      console.log('Usage: total-recall auth <command> [--json]');
      console.log('Commands:');
      console.log('  status   Show auth providers and security status');
      console.log('  audit    Audit permissions, session secrets, and credential integrity');
      console.log('  rotate   Generate and securely rotate SESSION_SECRET in store');
      console.log('  passkey  List or verify registered WebAuthn passkeys');
      console.log('  google status|connect|accounts|refresh <id>|disconnect <id>   Encrypted OAuth lifecycle');
      console.log('  probe    Execute HTTP 200 probe across auth endpoints');
      console.log('  session  Inspect session secret and security flags');
      console.log('  key list|issue|revoke|usage|roles|role-set   Scoped tokens and role policies');
      console.log('  secret   Inspect and manage Total Recall secrets store keys');
      console.log('  password set --stdin [--force-reset]   Set encrypted dashboard credential');
      console.log('  link-status | link-connect | link-disconnect   Native Link wallet enrollment and local disconnect');
      console.log('  agent list|login <agent>   Sign in an agent CLI that authenticates on its own terminal');
      console.log('  agent codex-login status|adopt|sync|refresh|homes   Codex ChatGPT login from mesh Auth (same as secret codex-login)');
      break;
    default:
      console.error(`Unknown subcommand: ${command}. Run 'total-recall auth --help' for guidance.`);
      process.exitCode = 1;
  }
}

export default run;

if (process.argv[1]?.endsWith('cli.mjs')) {
  // Other errors stay generic because they can carry credential material; this one is a fixed string.
  run(process.argv).catch((err) => {
    const error = err?.message === HOST_RUNTIME_REQUIRED
      ? 'This CLI needs the Total Recall host. Run it as: total-recall auth <command>'
      : 'Auth operation failed; verify store access and arguments. No success established.';
    console.error(JSON.stringify({ error }));
    process.exitCode = 1;
  });
}
