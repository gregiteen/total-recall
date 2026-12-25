/**
 * total-recall auth secret — manage API keys and credentials (not in the memory vault).
 *
 * Usage:
 *   npx total-recall auth secret set <key> <value> [--provider name] [--scope global|project]
 *   npx total-recall auth secret get <key>          # prints value (use carefully)
 *   npx total-recall auth secret list
 *   npx total-recall auth secret rotate <key>       # prompts for the value
 *   npx total-recall auth secret delete <key>
 *   npx total-recall auth secret audit [--limit N]
 *   npx total-recall auth secret usage [--days N]
 *   npx total-recall auth secret usage-record --provider x --cost 0.01
 */

import { exitAfterFlush } from './exit-after-flush.mjs';
import {
  setSecret,
  getSecret,
  secretValueFingerprint,
  resolveSecretKey,
  listSecretsMeta,
  rotateSecret,
  deleteSecret,
  readSecretAudit,
  recordUsage,
  summarizeUsage,
  summarizeUsageByKey,
  loadBudgetConfig,
  resolveSecretsPath,
  textContainsSecrets,
  getSecretsCatalog,
  updateSecretMeta,
  listRotationDue,
  getSharedValueHealth,
  loadSecrets,
} from './secrets-store.mjs';
import {
  scanEnvSources,
  publicScanResult,
  importEnvSecrets,
  parseEnvText,
  inferProvider,
} from './env-import.mjs';
import {
  exportEnvToProject,
  exportEnvToRegistry,
  buildEnvProjection,
  buildDeploySecretsPayload,
} from './secrets-env-export.mjs';
import {
  rotateSecretAndExport,
  enqueueRotationDueTasks,
  getBrowserRotateAssist,
} from './secrets-rotate.mjs';
import { findAmbientPasswordExports, removeAmbientPasswordExports, carrierPassword } from './secrets-carriers.mjs';
import {
  loadRemoteTargets,
  addRemoteTarget,
  removeRemoteTarget,
  deployEnvToRemote,
  deployKeyToRemotes,
  verifyRemote,
  importFromPm2,
} from './secrets-remote-deploy.mjs';
import { listProviders, getProvider } from './provider-catalog.mjs';
import { parseLayerFlag, detectProjectBrain } from './agent-dir.mjs';
import { hostSecretsBrainDir } from './host-secrets-store.mjs';
import fs from 'node:fs';
import { ensureProjectId } from './project-id.mjs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import {
  generateSecretsMasterPassword,
  readMasterPasswordFromCarrier,
  rekeySecretsTransaction,
} from './secrets-rekey.mjs';
import {
  DEFAULT_KEYCHAIN_SERVICE,
  keychainAvailable,
  readKeychainPassword,
} from './secrets-keychain.mjs';
import { agentDir as configuredAgentDir, getActiveBrains } from './config.mjs';
import { readAllStdinSync } from './stdin.mjs';

// Reads a secret value from stdin (fd 0) so it never has to appear as a CLI
// argument — CLI args land in shell history, `ps aux`, and any transcript
// that echoes the command. Trims exactly one trailing newline (what a
// pasted/piped value normally carries), not all whitespace, so a value that
// legitimately starts or ends with a space round-trips intact.
function readStdinValue() {
  // A terminal never sends EOF on Enter, so a plain read would wait for a
  // Ctrl-D on an empty line. Read one line (Enter ends it) with echo off.
  if (process.stdin.isTTY) return readTtyLine();
  const raw = readAllStdinSync();
  return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

function writeTerminalPrompt(text) {
  let ttyFd = null;
  try {
    ttyFd = fs.openSync('/dev/tty', 'w');
    fs.writeSync(ttyFd, text);
    return;
  } catch {
    process.stderr.write(text);
  } finally {
    if (ttyFd !== null) {
      try { fs.closeSync(ttyFd); } catch { /* ignore */ }
    }
  }
}

function readTtyLine() {
  // Total Recall's plugin-runner pipes child stderr until exit and spawns non-attached
  // subcommands detached from the foreground process group. Write the prompt directly
  // to /dev/tty so the operator sees it immediately instead of staring at a blank line.
  const canToggleEcho = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const stty = (arg) => {
    if (!canToggleEcho) return;
    try { execFileSync('stty', [arg], { stdio: ['inherit', 'ignore', 'ignore'] }); } catch { /* not foreground tty */ }
  };
  writeTerminalPrompt('Paste the value and press Enter: ');
  stty('-echo');
  let line = '';
  try {
    const chunk = Buffer.alloc(4096);
    for (;;) {
      let n;
      try { n = fs.readSync(0, chunk, 0, chunk.length, null); } catch (err) { if (err.code === 'EAGAIN') continue; throw err; }
      if (n === 0) break;
      line += chunk.toString('utf8', 0, n);
      if (/[\r\n]/.test(line)) break;
    }
  } finally {
    stty('echo');
    writeTerminalPrompt('\n');
  }
  return line.split(/[\r\n]/)[0];
}

/**
 * Read the OS clipboard. Keeps a pasted credential inside this process rather
 * than routing it through argv, shell history, or an agent transcript.
 *
 * @returns {string}
 */
function readSystemClipboard() {
  const cmds =
    process.platform === 'darwin'
      ? [['pbpaste', []]]
      : process.platform === 'win32'
        ? [['powershell', ['-NoProfile', '-Command', 'Get-Clipboard']]]
        : [
            ['wl-paste', ['--no-newline']],
            ['xclip', ['-selection', 'clipboard', '-o']],
            ['xsel', ['--clipboard', '--output']],
          ];
  for (const [cmd, args] of cmds) {
    try {
      return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      // try the next clipboard tool
    }
  }
  return '';
}

/**
 * Read a credential without echoing it and without it ever becoming an argv
 * element. `argv` is world-readable via `ps`, lands in shell history, and is
 * captured verbatim by any agent driving this CLI. Falls back to reading one
 * line from stdin when the input is piped rather than a terminal.
 *
 * @param {string} label
 * @returns {Promise<string>}
 */
function readSecretValue(label) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      resolve(readStdinValue());
      return;
    }
    process.stdout.write(label);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let buf = '';
    // A paste arrives as one chunk (often with the Enter in it): walk it character by character.
    const onData = (chunk) => { for (const ch of chunk) { if (onChar(ch)) return; } };
    const onChar = (ch) => {
      if (ch === '\n' || ch === '\r' || ch === '\u0004') {
        input.setRawMode(false);
        input.pause();
        input.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(buf.trim());
        return true;
      } else if (ch === '\u0003') {
        input.setRawMode(false);
        process.stdout.write('\n');
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        buf = buf.slice(0, -1);
      } else {
        buf += ch;
      }
    };
    input.on('data', onData);
  });
}

function printHelp() {
  console.log(`
  total-recall auth secret — Secrets store (separate from memory vault)

  Usage: total-recall auth secret <command> [options]

  Commands:
    set <key> [value]     Store a secret (encrypted, unlock required; 0600 file)
                           --stdin reads the value from fd0 instead of argv,
                           so it never lands in shell history/ps/a transcript
    generate <key>        Generate a random secret for outside integrations
    get <key> [--json]    Read selected-store value (audited); JSON reports found/value
    list                  List keys + metadata only (no values)
    sync-grants [--json]  Pull the pinned leader's scoped grants; no daemon or login projection
    prune                 Read-only report: unbound, errored and duplicate keys
    rotate <key>          Replace value and mark rotated. Prompts for the value;
                           --stdin reads fd0, --from-clipboard reads the OS
                           clipboard (use the browser you are already signed
                           into). The value never appears in argv or output.
    rekey                 Rotate the secrets-store master password transactionally.
                           The replacement is generated in memory by default;
                           --stdin accepts a coordinated replacement without argv.
                           --launch-agent/--env-file/--keychain select persistent
                           carriers. The macOS Keychain entry is included
                           automatically when present, because a shell profile
                           that reads it would otherwise be left on the retired
                           password; --no-keychain opts out.
    delete <key>          Remove a secret
    audit [--limit N]     Recent set/get/rotate events (no values)
    usage [--days N]      Sum usage.jsonl for last N days (default 1)
    usage-record          Append a usage event (see flags)
    check-surfaces        Fail if any secret value appears in INSTRUCTIONS.md / openwiki
    export-env            Write .env FROM secrets store (SSOT → repo/deploy projection)
      --path <dir>        Target repo root (default: cwd)
      --all-projects      Export to every project-registry path
      --filename .env     Output name (default .env)
      --no-example        Skip .env.example
      --no-global         Only keys bound to this repo (skip unbound)
      --replace-all       Overwrite entire .env (default: merge TR block only)
      --rename STORE=ENV  Write a store key under the env name an app expects
                           (repeatable, comma separated)
      --remote <name>     Also push the SSOT projection to a configured remote
                           target over SSH (see 'auth secret remote') instead of
                           (or in addition to) a local file
      --dry-run           Show keys that would be written
    remote <cmd>          Manage remote (production) deploy targets — generic,
                           per-repo config, no host/path ever hardcoded in TR
      add <name>           --host <h> --path </remote/dir> [--user root]
                            [--port 22] [--filename .env] [--restart-cmd "..."]
      list                 Show configured targets (no secret values)
      remove <name>        Delete a target
      deploy <name>        Push the SSOT projection to that target now
                            [--dry-run] [--keys k1,k2] [--path <repo>]
      verify <name>        Compare the deployed file with the store by fingerprint
                            (match/differs/missing/duplicate; no values) [--keys] [--path]
                            --find-fingerprint <fp> names every remote key holding that value
      import-pm2 <name>    Move named keys from a pm2 app's captured env into the store
                            --app <pm2 name> --keys k1,k2 [--apply] [--overwrite] [--repo r]
    merge-store <dir>     Fold a stray per-repo store into this one (dry run unless --apply).
                           Missing keys are imported, equal keys gain the binding, differing
                           keys are conflicts: settle with --take K or --rename SRC=DEST
      --repo <name>       Bind imported keys to this repo
      --bind-same         Also bind keys whose value already matches (only for an app's own store)
      --dates-from-source Restore an older value date for keys whose value is identical
    diff-env              Compare repo .env files against the store (no values printed)
      --find-fingerprint <fp>  Instead, name every key holding that value
      --path <dir>        Single repo (default: every project-registry path)
      --filename .env     File to compare (default .env; server/<name> also checked)
      --strict            Exit 1 on any drift or unadopted key
    import-env            Import selected local .env credentials into auth
      --all / --file / --overwrite / --dry-run
    catalog               Full catalog: keys, providers, usage, rotation, cost, tracking
    providers             List provider registry (docs/schema/tiers)
    account-sync [key]    Live-probe vendor account/usage/subscription APIs
      --all               Sync every set secret (default if no key)
      --strict            partial (no $ API) → ERROR (default)
      --no-strict         Allow partial status
      --use-ai            AI-classify unknown keys (slow)
      --exempt            Mark key tracking_exempt (with optional --monthly-cost)
    tracking-health       Fail (exit 1) if any set secret is untracked
    shared                List credential values reused across keys/apps (exit 1 if any)
      --shared-ok         Mark key as intentional share (waive) — use with meta
    meta <key>            Update metadata (no value change)
      --tracking-exempt   Waive live account API requirement
      --no-tracking-exempt
      --shared-ok         Allow this key to share its value with other secret names
      --no-shared-ok
      --repo <name>       Bind to exactly ONE product repo (not multi)
      --unbind <repo>     Remove a repo binding (comma separated for several)
      --repos <name>      Same as --repo (single name only; multi rejected)
      --tier <id>         Subscription tier
      --monthly-cost <n>  Planned monthly $ 
      --monthly-cap <n>   Cap $
      --docs <url>        API docs URL
      --rotate-days <n>   Auto-rotation interval
      --auto-rotate       Enable auto-rotate flag
    --tags <a,b,c>      Optional tags saying what the key is and what uses it
    --notes <text>
    --bound-origin <url>  The one http(s) origin a connection credential may be sent to
    --label <text>
    --project <path>
    --headscale-url <https-url>
    rotation-due          List keys overdue for rotation
      --enqueue           Create daemon tasks + browser-use prompts for each due key
    carriers              Find shell profiles and /etc files that export the master
                           password to every process; --remove-ambient deletes them
                           once an owner-only carrier holds the same password.
    scan --stdin          Name the keys whose stored values occur in the text on stdin
                           (values are never printed; exit 1 when one occurs)
    fingerprint           Identify a credential without printing it: length, type
                           prefix, fingerprint and the store keys holding the same
                           value. --from-clipboard | --stdin; --expect-prefix <p>
                           and --not <KEY> fail (exit 1) on a wrong value.
    rotate-browser <key>  Drive the provider console in TR's browser and rotate
      --print-only        Only print instructions
      --headless          Allow headless for verified recipes
    rotate-auto <key>     Rotate by whatever method the key's class supports
    provider-keys <provider>  List the provider account's keys (no values) and which
                           store names hold them; a key held by none is stale
      --revoke <hash>     Revoke one key the store no longer holds
      --json              Machine-readable output
    revoke <key>          End a stored key at its provider, using the key itself. Shows the
                           plan unless --yes is given. The store entry is removed only once
                           the provider rejects the key; a value another key shares is refused.
      --yes               Revoke it
      --json              Machine-readable output
    gh-login status       Compare this machine's gh login with github_token (no values)
    gh-login adopt        Save gh's token as github_token for every machine that holds a grant.
                           Shows the scope change unless --yes is given.
      --yes               Do it
      --revoke-old        Also end the previous token at GitHub, once the new one is in place
    gh-login use-store    Give up this machine's own gh login and sign in from github_token.
                           Shows the plan unless --yes is given.
    codex-login status    Compare each Codex home on this machine with codex_auth_json
                           (fingerprints and dates, no values); --nodes asks every mesh node
    codex-login adopt     Save this machine's Codex ChatGPT login as codex_auth_json for every
                           machine that holds a grant. Shows the plan unless --yes is given.
    codex-login sync      Leader: refresh the stored login when due. Every node: write it to
                           each Codex home, sending a newer local refresh back to the leader.
    codex-login refresh   Leader only: refresh the stored login now (--force) or when due
    codex-login accept    Leader side of a write: take a newer login of the same account
                           from stdin (--force replaces a different one)
    codex-login homes     List the Codex homes this machine keeps signed in
    codex-login home-add <dir> | home-remove <dir>
                           Also keep another account's Codex home signed in
    rotation-status       Rotation coverage for every key in the vault
      --json              Machine-readable output
    browser-logout        Delete TR's persistent browser profile (all sessions)
    usage                 Cost/events (add --key-ref for per-key)

  rotate options:
    --export-env          After rotate, write .env to bound repos (and cwd if unbound)
    --export-all          After rotate, export-env to all project-registry paths
    --remote <name>       After rotate, also push to a configured remote target
                           (production, etc.) over SSH — see 'auth secret remote'

  set / rotate options:
    --provider <name>     Optional provider tag (e.g. openai, anthropic)
    --scope global|project
    --repo / --repos      Bind secret to repo(s)
    --tier / --monthly-cost / --rotate-days
    --headscale-url <https-url>  Headscale control-plane URL metadata

  usage-record options:
    --provider <name>
    --model <id>
    --input-tokens <n>
    --output-tokens <n>
    --cost <usd>
    --key-ref <secret-name>   name only, never the value

  Env:
    TR_SECRETS_PASSWORD   Unlock the required AES-256-GCM encrypted store

  Never put secrets in remember/vault/openwiki/instruction shims.
`);
}

function parseArgs(args) {
  const out = {
    command: null,
    key: null,
    value: null,
    provider: null,
    scope: 'global',
    limit: 50,
    days: 1,
    model: null,
    input_tokens: 0,
    output_tokens: 0,
    cost: null,
    key_ref: null,
    help: false,
    all: false,
    dryRun: false,
    overwrite: false,
    file: null,
    keys: [],
    repos: [],
    tier: null,
    monthly_cost: null,
    monthly_cap: null,
    docs: null,
    rotate_days: null,
    auto_rotate: false,
    notes: null,
    bound_origin: undefined,
    tags: null,
    label: null,
    project: null,
    headscale_url: null,
    path: null,
    allProjects: false,
    filename: '.env',
    noExample: false,
    noGlobal: false,
    replaceAll: false,
    rename: {},
    exportEnv: false,
    exportAll: false,
    enqueue: false,
    bytes: 32,
    format: 'base64url',
    strict: true,
    use_ai: false,
    exempt: false,
    tracking_exempt: null,
    shared_ok: null,
    subcommand: null,
    remote: null,
    remoteHost: null,
    remoteUser: 'root',
    remotePort: 22,
    restartCmd: null,
    stdin: false,
    launchAgents: [],
    envFiles: [],
    keychainServices: [],
    keychain: true,
    storePaths: [],
  };
  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    out.help = true;
    return out;
  }
  out.command = args[0];
  let i = 1;
  if (out.command === 'remote') {
    if (args[i] && !args[i].startsWith('--')) out.subcommand = args[i++];
    if (['add', 'remove', 'rm', 'deploy', 'verify', 'import-pm2'].includes(out.subcommand) && args[i] && !args[i].startsWith('--')) {
      out.key = args[i++]; // reused as the remote target name
    }
  }
  if (
    [
      'set',
      'get',
      'rotate',
      'delete',
      'meta',
      'rotate-browser',
      'rotate-auto',
      'provider-keys',
      'revoke',
      'gh-login',
      'codex-login',
      'rm',
      'generate',
      'account-sync',
      'merge-store',
    ].includes(out.command) &&
    args[i] &&
    !args[i].startsWith('--')
  ) {
    out.key = args[i++];
  }
  if (['set', 'rotate'].includes(out.command) && args[i] && !args[i].startsWith('--')) {
    out.value = args[i++];
  }
  while (i < args.length) {
    const a = args[i];
    switch (a) {
      case '--remote':
        out.remote = args[++i];
        break;
      case '--host':
        out.remoteHost = args[++i];
        break;
      case '--user':
        out.remoteUser = args[++i] || 'root';
        break;
      case '--port':
        out.remotePort = parseInt(args[++i], 10) || 22;
        break;
      case '--restart-cmd':
        out.restartCmd = args[++i];
        break;
      case '--provider':
        out.provider = args[++i];
        break;
      case '--tags':
        out.tags = args[++i];
        break;
      case '--scope':
        out.scope = args[++i];
        break;
      case '--limit':
        out.limit = parseInt(args[++i], 10) || 50;
        break;
      case '--days':
        out.days = parseInt(args[++i], 10) || 1;
        break;
      case '--model':
        out.model = args[++i];
        break;
      case '--input-tokens':
        out.input_tokens = parseInt(args[++i], 10) || 0;
        break;
      case '--output-tokens':
        out.output_tokens = parseInt(args[++i], 10) || 0;
        break;
      case '--cost':
        out.cost = parseFloat(args[++i]);
        break;
      case '--key-ref':
        out.key_ref = args[++i];
        break;
      case '--all':
        out.all = true;
        break;
      case '--dry-run':
        out.dryRun = true;
        break;
      case '--apply':
        out.apply = true;
        break;
      case '--bind-same':
        out.bindSame = true;
        break;
      case '--dates-from-source':
        out.datesFromSource = true;
        break;
      case '--unbind':
        out.unbind = (out.unbind || []).concat(String(args[++i] || '').split(',').map((v) => v.trim()).filter(Boolean));
        break;
      case '--take':
        out.take = String(args[++i] || '').split(',').map((v) => v.trim()).filter(Boolean);
        break;
      case '--overwrite':
        out.overwrite = true;
        break;
      case '--file':
        out.file = args[++i];
        break;
      case '--repo':
        out.repos.push(args[++i]);
        break;
      case '--repos':
        out.repos.push(
          ...String(args[++i] || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        break;
      case '--keys':
        out.keys.push(
          ...String(args[++i] || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        break;
      case '--tier':
        out.tier = args[++i];
        break;
      case '--monthly-cost':
        out.monthly_cost = parseFloat(args[++i]);
        break;
      case '--monthly-cap':
        out.monthly_cap = parseFloat(args[++i]);
        break;
      case '--docs':
        out.docs = args[++i];
        break;
      case '--rotate-days':
        out.rotate_days = parseInt(args[++i], 10);
        break;
      case '--auto-rotate':
        out.auto_rotate = true;
        break;
      case '--notes':
        out.notes = args[++i];
        break;
      case '--bound-origin':
        out.bound_origin = args[++i];
        break;
      case '--label':
        out.label = args[++i];
        break;
      case '--provides':
        out.provides = args[++i];
        break;
      case '--project':
        out.project = args[++i];
        break;
      case '--headscale-url':
        out.headscale_url = args[++i];
        break;
      case '--path':
        out.path = args[++i];
        break;
      case '--layer':
        throw new Error('Secrets have one store; --layer does not apply');
      case '--all-projects':
        out.allProjects = true;
        break;
      case '--filename':
        out.filename = args[++i] || '.env';
        break;
      case '--no-example':
        out.noExample = true;
        break;
      case '--no-global':
        out.noGlobal = true;
        break;
      case '--replace-all':
        out.replaceAll = true;
        break;
      case '--rename': {
        // Write a store key under the variable name an app expects. An app
        // reads the provider's plain variable name, but each app must own a
        // distinct credential in the store, so prefix the store key per app
        // (for example APP_A_PROVIDER_KEY, APP_B_PROVIDER_KEY, ...).
        const spec = String(args[++i] || '');
        for (const pair of spec.split(',')) {
          const [from, to] = pair.split('=').map((v) => (v || '').trim());
          if (from && to) out.rename[from] = to;
        }
        break;
      }
      case '--from-clipboard':
        out.fromClipboard = true;
        break;
      case '--export-env':
        out.exportEnv = true;
        break;
      case '--export-all':
        out.exportAll = true;
        out.exportEnv = true;
        break;
      case '--enqueue':
        out.enqueue = true;
        break;
      case '--print-only':
        out.printOnly = true;
        break;
      case '--headless':
        out.headless = true;
        break;
      case '--chrome':
        out.chrome = true;
        break;
      case '--find-fingerprint':
        out.findFingerprint = args[++i];
        break;
      case '--revoke':
        out.revokeHash = args[++i];
        break;
      case '--target':
        out.targetKey = args[++i];
        break;
      case '--set-limit':
        out.setLimit = args[i + 1] === 'none' ? (i++, null) : parseFloat(args[++i]);
        break;
      case '--limit-reset':
        out.limitReset = args[i + 1] === 'none' ? (i++, null) : args[++i];
        break;
      case '--disable':
        out.disableTarget = args[++i];
        break;
      case '--enable':
        out.enableTarget = args[++i];
        break;
      case '--disable-unstored':
        out.disableUnstored = true;
        break;
      case '--alert':
        out.alert = true;
        break;
      case '--revoke-old':
        out.revokeOld = true;
        break;
      case '--yes':
        out.yes = true;
        break;
      case '--force':
        out.force = true;
        break;
      case '--nodes':
        out.nodes = true;
        break;
      case '--revoke-old':
        out.revokeOld = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--bytes':
        out.bytes = parseInt(args[++i], 10) || 32;
        break;
      case '--format':
        out.format = args[++i] || 'base64url';
        break;
      case '--strict':
        out.strict = true;
        break;
      case '--no-strict':
        out.strict = false;
        break;
      case '--use-ai':
        out.use_ai = true;
        break;
      case '--remove-dead':
        out.removeDead = true;
        break;
      case '--due':
        out.due = true;
        break;
      case '--exempt':
        out.exempt = true;
        break;
      case '--tracking-exempt':
        out.tracking_exempt = true;
        break;
      case '--no-tracking-exempt':
        out.tracking_exempt = false;
        break;
      case '--shared-ok':
        out.shared_ok = true;
        break;
      case '--no-shared-ok':
        out.shared_ok = false;
        break;
      case '--stdin':
        out.stdin = true;
        break;
      case '--remove-ambient':
        out.removeAmbient = true;
        break;
      case '--app':
        out.app = args[++i];
        break;
      case '--expect-prefix':
        out.expectPrefix = args[++i];
        break;
      case '--not':
        out.notKey = args[++i];
        break;
      case '--launch-agent':
        out.launchAgents.push(args[++i]);
        break;
      case '--env-file':
        out.envFiles.push(args[++i]);
        break;
      case '--keychain':
        out.keychainServices.push(args[++i]);
        break;
      case '--no-keychain':
        out.keychain = false;
        break;
      case '--store':
        out.storePaths.push(args[++i]);
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      default:
        if (!a.startsWith('--') && out.command === 'import-env') {
          out.keys.push(a);
        } else if (!a.startsWith('--') && !out.key) out.key = a;
        else if (!a.startsWith('--') && !out.value) out.value = a;
        else if (a.startsWith('--') && ['revoke', 'gh-login', 'codex-login'].includes(out.command)) out.unknownOption = a;
    }
    i++;
  }
  return out;
}

/** The host's single secrets store; TR_SECRETS_BRAIN is the only override (deploy/ops/tests). */
export function secretsStoreDir() {
  return hostSecretsBrainDir();
}

/** Name of the repo the command runs in (its project root's directory name), or null outside one. */
function currentRepoName() {
  try {
    const project = detectProjectBrain(process.cwd());
    return project ? path.basename(project.projectRoot || path.dirname(path.dirname(project.agentDir))) : null;
  } catch {
    return null;
  }
}

/** Id of the project the command runs in (created on first use), or null outside a project. */
function currentProjectId() {
  try {
    const project = detectProjectBrain(process.cwd());
    return project ? ensureProjectId(project.brainDir).project_id : null;
  } catch {
    return null;
  }
}

export default async function secretCli(argv) {
  const { layer, remainingArgs } = parseLayerFlag(argv);
  let opts;
  try {
    opts = parseArgs(remainingArgs);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    await exitAfterFlush(1);
  }
  if (opts.help || !opts.command) {
    printHelp();
    return;
  }

  // One store per host. A project brain in the cwd never selects a different
  // secrets.enc: that is how per-repo stores appeared and drifted from the real
  // one. Repo binding lives in each key's metadata (`meta <key> --repo`).
  if (layer === 'project') {
    console.error('❌ Secrets have one store; --project does not apply. Bind a key to a repo with `auth secret meta <key> --repo <name>`.');
    await exitAfterFlush(1);
  }
  const brainDir = secretsStoreDir();

  if (opts.stdin && opts.command !== 'fingerprint' && opts.command !== 'scan') {
    if (!['set', 'rotate', 'rekey'].includes(opts.command)) {
      console.error('❌ --stdin is only valid with `set`, `rotate`, `rekey`, or `fingerprint`');
      await exitAfterFlush(1);
    }
    if (opts.command !== 'rekey' && !opts.key) {
      console.error(`Usage: total-recall auth secret ${opts.command} <key> --stdin`);
      await exitAfterFlush(1);
    }
    opts.value = readStdinValue();
    if (!opts.value) {
      console.error('❌ --stdin read an empty value');
      await exitAfterFlush(1);
    }
  }

  try {
    if (opts.command === 'sync-grants') {
      if (remainingArgs.slice(1).some(arg => arg !== '--json')) {
        console.error('Usage: total-recall auth secret sync-grants [--json]');
        await exitAfterFlush(1);
        return;
      }
      const { syncFromLeader } = await import('./secrets-sync.mjs');
      const result = await syncFromLeader({ dir: brainDir });
      console.log(JSON.stringify(result));
      if (!result.ok) await exitAfterFlush(1);
      return;
    }
    if (opts.command === 'rekey') {
      const carriers = [
        ...opts.launchAgents.filter(Boolean).map((carrierPath) => ({
          path: path.resolve(carrierPath),
          type: 'launchd-plist',
          allowInsert: true,
        })),
        ...opts.envFiles.filter(Boolean).map((carrierPath) => ({
          path: path.resolve(carrierPath),
          type: 'env',
          allowInsert: true,
        })),
      ];

      if (!carriers.length && process.platform === 'darwin') {
        const launchAgentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
        if (fs.existsSync(launchAgentsDir)) {
          for (const entry of fs.readdirSync(launchAgentsDir)) {
            if (!entry.endsWith('.plist')) continue;
            const carrierPath = path.join(launchAgentsDir, entry);
            const source = fs.readFileSync(carrierPath, 'utf8');
            if (source.includes('<key>TR_SECRETS_PASSWORD</key>')) {
              carriers.push({ path: carrierPath, type: 'launchd-plist' });
            }
          }
        }
      }

      // A shell profile that reads the password from the Keychain is the most
      // common macOS arrangement, and it is invisible to a file-carrier scan.
      // Left out, a rotation succeeds and every interactive shell breaks at
      // once — so the entry is picked up by default when it exists.
      const keychainCarriers = opts.keychainServices.filter(Boolean).map((service) => ({ service }));
      if (!keychainCarriers.length && opts.keychain !== false && keychainAvailable()) {
        if (readKeychainPassword({ service: DEFAULT_KEYCHAIN_SERVICE })) {
          keychainCarriers.push({ service: DEFAULT_KEYCHAIN_SERVICE });
        }
      }

      if (!carriers.length && !keychainCarriers.length) {
        console.error(
          '❌ No persistent master-password carrier found. Use --launch-agent <path>, --env-file <path> or --keychain <service>.',
        );
        await exitAfterFlush(1);
      }

      const currentPasswords = [
        ...carriers.map((carrier) => readMasterPasswordFromCarrier(carrier)),
        ...keychainCarriers.map((carrier) => readKeychainPassword(carrier)),
      ].filter(Boolean);
      const oldPassword = currentPasswords[0] || process.env.TR_SECRETS_PASSWORD;
      if (!oldPassword) {
        console.error('❌ The current master password is unavailable from the selected carriers.');
        await exitAfterFlush(1);
      }
      if (currentPasswords.some((value) => value !== oldPassword)) {
        console.error('❌ Selected credential carriers do not contain the same current master password.');
        console.error('   Every carrier must hold the same password before one can replace it.');
        await exitAfterFlush(1);
      }

      const defaultBrainDirs = [
        configuredAgentDir,
        brainDir,
        ...Object.values(getActiveBrains()).map((brain) => brain?.brainDir),
      ].filter(Boolean);
      const storePaths = opts.storePaths.length
        ? opts.storePaths.map((storePath) => path.resolve(storePath))
        : [...new Set(defaultBrainDirs.map((dir) => resolveSecretsPath(dir)))].filter(
            (storePath) => fs.existsSync(storePath),
          );
      const newPassword = opts.value || generateSecretsMasterPassword();
      const result = await rekeySecretsTransaction({
        storePaths,
        carriers,
        keychainCarriers,
        oldPassword,
        newPassword,
      });

      console.log(`\n  ✅ Secrets master password rotated transactionally`);
      console.log(`     stores re-encrypted and verified: ${result.stores.length}`);
      console.log(`     persistent carriers updated: ${result.carriers.length}`);
      console.log(`     keychain entries updated: ${result.keychain.length}`);
      console.log(`     retired password rejected: yes`);
      console.log(`     replacement value was not printed`);
      console.log(`     restart affected services so they load the new credential\n`);
      return;
    }

    if (opts.command === 'set') {
      if (opts.fromClipboard && opts.value == null) {
        opts.value = readSystemClipboard();
        if (!opts.value) {
          console.error('❌ Clipboard is empty');
          await exitAfterFlush(1);
        }
      }
      if (!opts.key || opts.value == null) {
        console.error('Usage: total-recall auth secret set <key> --stdin | --from-clipboard');
        await exitAfterFlush(1);
      }
      const setKey = await resolveSecretKey(brainDir, opts.key, currentRepoName());
      await setSecret(brainDir, setKey, opts.value, {
        tags: opts.tags != null ? opts.tags : undefined,
        project_id: currentProjectId(),
        provider: opts.provider || inferProvider(opts.key),
        scope: opts.scope,
        repos: opts.repos.length ? opts.repos : undefined,
        subscription_tier: opts.tier,
        monthly_cost_usd: opts.monthly_cost,
        monthly_cap_usd: opts.monthly_cap,
        api_docs_url: opts.docs,
        rotate_every_days: opts.rotate_days,
        auto_rotate: opts.auto_rotate,
        notes: opts.notes,
        bound_origin: opts.bound_origin,
        label: opts.label,
        project_path: opts.project,
        headscale_url: opts.headscale_url,
      });
      console.log(`\n  ✅ Secret set: ${setKey}${setKey !== opts.key ? ` (provides ${opts.key} for this repo)` : ''}`);
      console.log(`     store: ${resolveSecretsPath(brainDir)}`);
      console.log(`     (value not printed)\n`);
      return;
    }

    if (opts.command === 'generate') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret generate <key> [--bytes 32] [--format hex|base64|base64url]');
        await exitAfterFlush(1);
      }
      const crypto = await import('node:crypto');
      const val = crypto.randomBytes(opts.bytes).toString(opts.format);
      await setSecret(brainDir, opts.key, val, {
        provider: opts.provider || inferProvider(opts.key),
        scope: opts.scope,
        repos: opts.repos.length ? opts.repos : undefined,
        project_path: opts.project,
        notes: opts.notes || 'Generated by CLI for outside integration',
      });
      console.log(`\n  ✅ Secret generated: ${opts.key}`);
      console.log(`     Value: ${val}`);
      console.log(`     store: ${resolveSecretsPath(brainDir)}\n`);
      return;
    }

    if (opts.command === 'catalog') {
      const cat = await getSecretsCatalog(brainDir);
      console.log(`\n  📦 Secrets catalog — ${cat.store}`);
      console.log(
        `     keys=${cat.summary.total_keys}  providers=${cat.summary.providers_active}  planned/mo=$${cat.summary.monthly_subscription_usd.toFixed(2)}  usage30d=$${cat.summary.usage_30d.cost_usd.toFixed(4)}  rotate_due=${cat.summary.rotation_overdue}\n`,
      );

      // Group: multi-repo errors → one section per product repo → Developer secrets
      const byRepo = new Map();
      const developer = [];
      const multiError = [];
      for (const k of cat.keys) {
        const repos = Array.isArray(k.repos) ? k.repos.filter(Boolean) : [];
        if (repos.length > 1 || k.multi_repo_error) {
          multiError.push(k);
          continue;
        }
        if (!repos.length) {
          developer.push(k);
          continue;
        }
        const r = repos[0];
        if (!byRepo.has(r)) byRepo.set(r, []);
        byRepo.get(r).push(k);
      }
      const sections = [];
      if (multiError.length) sections.push(['⚠️ NEEDS FIX — multi-repo (one key → one repo only)', multiError]);
      for (const [repo, list] of [...byRepo.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        sections.push([repo, list]);
      }
      if (developer.length) sections.push(['Developer secrets (tooling / unbound)', developer]);

      if (multiError.length) {
        console.log(
          `  ❌ ${multiError.length} key(s) bound to multiple repos — fix with:\n` +
            `     auth secret meta <KEY> --repo <one-repo>\n` +
            `     or clear repos for Developer secrets\n`,
        );
      }

      for (const [repo, list] of sections) {
        console.log(`  ── ${repo}  (${list.length})`);
        for (const k of list.sort((a, b) => a.key.localeCompare(b.key))) {
          const due = k.rotation_overdue
            ? '⚠️ ROTATE'
            : k.next_rotate_due
              ? `due ${k.next_rotate_due.slice(0, 10)}`
              : '';
          const multi =
            k.multi_repo_error || (k.repos?.length > 1)
              ? ` ❌ multi=[${(k.repos || []).join(',')}]`
              : '';
          console.log(
            `    • ${k.key.padEnd(28)} ${(k.provider || '-').padEnd(12)} tier=${(k.subscription_tier || '-').padEnd(8)} $${String(k.monthly_cost_usd ?? '-').padStart(6)}  u30=$${k.usage_30d.cost_usd.toFixed(3)}  ${due}${multi}`,
          );
          if (k.api_docs_url) console.log(`        docs: ${k.api_docs_url}`);
        }
        console.log('');
      }
      return;
    }

    if (opts.command === 'providers') {
      console.log('\n  Provider registry\n');
      for (const p of listProviders()) {
        console.log(`  • ${p.id.padEnd(14)} ${p.name}`);
        console.log(`      docs: ${p.docs_url}`);
        if (p.pricing_url) console.log(`      pricing: ${p.pricing_url}`);
        console.log(`      keys: ${p.key_patterns.join(', ')}`);
        console.log(`      auth: ${p.schema.auth}  ${p.schema.header || ''}`);
        if (p.tiers?.length) {
          console.log(`      tiers: ${p.tiers.map((t) => t.id).join(', ')}`);
        }
        console.log('');
      }
      return;
    }

    if (opts.command === 'account-sync' || opts.command === 'sync-accounts') {
      const {
        syncSecretAccount,
        syncAllSecretAccounts,
        getTrackingHealth,
      } = await import('./provider-account-sync.mjs');
      const syncOpts = {
        strict: opts.strict !== false,
        use_ai: !!opts.use_ai,
        force_exempt: !!opts.exempt,
      };
      if (opts.key) {
        if (opts.exempt) {
          await updateSecretMeta(
            brainDir,
            opts.key,
            {
              tracking_exempt: true,
              monthly_cost_usd: opts.monthly_cost ?? undefined,
            },
            { actor: 'cli' },
          );
        }
        const r = await syncSecretAccount(brainDir, opts.key, syncOpts);
        const icon =
          r.tracking_status === 'ok' ? '✅' : r.tracking_status === 'exempt' ? '⏭' : '❌';
        console.log(`\n  ${icon} ${r.key}  status=${r.tracking_status}  provider=${r.provider || '-'}`);
        if (r.probe) console.log(`     probe: ${r.probe}`);
        if (r.error) console.log(`     error: ${r.error}`);
        if (r.account) console.log(`     account: ${JSON.stringify(r.account)}`);
        if (r.usage) console.log(`     usage: ${JSON.stringify(r.usage)}`);
        if (r.subscription) console.log(`     subscription: ${JSON.stringify(r.subscription)}`);
        console.log('');
        if (r.tracking_status === 'error') await exitAfterFlush(1);
        return;
      }
      console.log('\n  🔄 Live provider account/usage sync (all set secrets)…\n');
      // Before the sync overwrites it: which keys their probe accepted at an earlier sync.
      const prior = await listSecretsMeta(brainDir);
      const report = await syncAllSecretAccounts(brainDir, syncOpts);
      console.log(`  total=${report.total}  ok/exempt=${report.ok}  errors=${report.errors}`);
      console.log(`  ${report.healthy ? '✅' : '❌'} ${report.message}`);
      if (report.error_keys?.length) {
        console.log('\n  Untracked / failed:');
        for (const e of report.error_keys.slice(0, 50)) {
          console.log(`    • ${e.key}: ${e.error}`);
        }
        if (report.error_keys.length > 50) {
          console.log(`    … and ${report.error_keys.length - 50} more`);
        }
      }
      const health = await getTrackingHealth(brainDir);
      console.log(
        `\n  tracking-health: healthy=${health.healthy} ok=${health.ok} exempt=${health.exempt} errors=${health.errors}\n`,
      );
      if (opts.removeDead) {
        // The scheduled run: remove keys their provider rejected, report the rest once.
        // Untracked keys are tracking-health's report, not this run's failure.
        const { removeDeadKeys, deadKeyAlert } = await import('./provider-account-sync.mjs');
        let leader = false;
        try { leader = Boolean(await (await import('./leader-election.mjs')).isLeader()); } catch { /* no mesh: this store owns only its own keys */ }
        const dead = await removeDeadKeys(brainDir, report.results, { leader, prior, ...(opts.dryRun ? { remove: async () => {} } : {}) });
        if (opts.dryRun) {
          console.log(`  DRY RUN — would remove: ${dead.removed.map((r) => r.key).join(', ') || 'none'}; left for leader: ${dead.left_for_leader.map((r) => r.key).join(', ') || 'none'}; kept: ${dead.kept.map((r) => `${r.key} (${r.reason})`).join('; ') || 'none'}\n`);
          return;
        }
        const unknown = report.results.filter((r) => r.key_valid === null && r.http_statuses?.length).length;
        console.log(`  dead keys: removed=${dead.removed.length} left-for-leader=${dead.left_for_leader.length} kept=${dead.kept.length}  (store ${leader ? 'is' : 'is not'} the mesh leader; ${unknown} probe(s) inconclusive, nothing removed for those)`);
        for (const r of dead.removed) console.log(`    🗑  ${r.key}`);
        for (const r of [...dead.left_for_leader, ...dead.kept]) console.log(`    ⚠️  ${r.key}: ${r.reason}`);
        const alert = deadKeyAlert(dead, { node: os.hostname() });
        if (alert) {
          try {
            execFileSync('total-recall', ['alerts', 'send', '--title', alert.title, '--message', alert.message, '--severity', alert.severity, '--source', 'auth', '--event-id', alert.eventId], { stdio: 'ignore', timeout: 60_000 });
          } catch (error) {
            console.error(`  ❌ dead-key alert not sent: ${error.message}`);
            await exitAfterFlush(1);
          }
        }
        console.log('');
        return;
      }
      if (!report.healthy) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'tracking-health' || opts.command === 'tracking') {
      const { getTrackingHealth } = await import('./provider-account-sync.mjs');
      const health = await getTrackingHealth(brainDir);
      console.log(`\n  ${health.healthy ? '✅' : '❌'} ${health.message}`);
      console.log(`     ok=${health.ok}  exempt=${health.exempt}  errors=${health.errors}`);
      if (health.error_keys?.length) {
        console.log('');
        for (const e of health.error_keys) {
          console.log(`    • ${e.key.padEnd(28)} ${(e.provider || '-').padEnd(14)} ${e.error}`);
        }
      }
      const shared = await getSharedValueHealth(brainDir);
      console.log(`\n  ${shared.healthy ? '✅' : '❌'} ${shared.message}`);
      if (shared.errors?.length) {
        for (const e of shared.errors) {
          console.log(`    • fp=${e.fingerprint} apps=[${e.apps.join(', ')}]`);
          console.log(`      keys: ${e.keys.join(', ')}`);
        }
      }
      console.log('');
      if (!health.healthy || !shared.healthy) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'prune') {
      const { pruneCandidates, pruneSummary } = await import('./secrets-prune.mjs');
      const rows = (await listSecretsMeta(brainDir)).filter((r) => r.set);
      const candidates = pruneCandidates(rows);
      const sum = pruneSummary(rows, candidates);
      console.log(`\n  prune report (read-only): ${sum.candidates} of ${sum.total} keys worth a look`);
      console.log(`     unbound=${sum.unbound}  error=${sum.errored}  duplicated=${sum.duplicated}\n`);
      for (const c of candidates) console.log(`  • ${c.key.padEnd(38)} ${c.provider || '-'}  [${c.reasons.join('; ')}]`);
      console.log('\n  Nothing was deleted. Remove a key with: auth secret delete <key>\n');
      return;
    }

    if (opts.command === 'shared' || opts.command === 'shared-values' || opts.command === 'duplicates') {
      const shared = await getSharedValueHealth(brainDir);
      console.log(`\n  ${shared.healthy ? '✅' : '❌'} ${shared.message}`);
      console.log(
        `     groups=${shared.groups.length}  error_groups=${shared.error_groups}  multi_app=${shared.multi_app_groups}  keys_in_error=${shared.shared_keys}`,
      );
      if (shared.groups.length) {
        console.log('');
        for (const g of shared.groups) {
          const icon = g.severity === 'error' ? '❌' : '⏭';
          console.log(
            `  ${icon} fingerprint ${g.fingerprint}  ×${g.count}  apps=[${g.apps.join(', ')}]`,
          );
          for (const m of g.members) {
            console.log(
              `      • ${m.key.padEnd(36)} app=${String(m.app).padEnd(16)} provider=${m.provider || '-'}  ${m.masked || ''}`,
            );
          }
          if (g.error) console.log(`      → ${g.error}`);
          console.log(
            `      fix: rotate each key to a unique value, then: auth secret rotate <key> <new> --export-env`,
          );
          console.log(
            `      waive (rare): auth secret meta <key> --shared-ok   # only if intentional mirror`,
          );
          console.log('');
        }
      } else {
        console.log('\n  No shared credential values detected.\n');
      }
      if (!shared.healthy) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'meta') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret meta <key> [--repo ...] [--tier ...]');
        await exitAfterFlush(1);
      }
      const patch = {};
      if (opts.repos.length) patch.repos = opts.repos;
      if (opts.unbind?.length) {
        const row = (await listSecretsMeta(brainDir)).find((r) => r.key === opts.key);
        if (!row) {
          console.error(`❌ Secret not found: ${opts.key}`);
          await exitAfterFlush(1);
        }
        patch.repos = (patch.repos || row.repos || []).filter((r) => !opts.unbind.includes(r));
      }
      if (opts.tier != null) patch.subscription_tier = opts.tier;
      if (opts.monthly_cost != null) patch.monthly_cost_usd = opts.monthly_cost;
      if (opts.monthly_cap != null) patch.monthly_cap_usd = opts.monthly_cap;
      if (opts.docs) patch.api_docs_url = opts.docs;
      if (opts.rotate_days != null) patch.rotate_every_days = opts.rotate_days;
      if (opts.auto_rotate) patch.auto_rotate = true;
      if (opts.notes) patch.notes = opts.notes;
      if (opts.tags != null) patch.tags = opts.tags;
      if (opts.label) patch.label = opts.label;
      if (opts.provides !== undefined) patch.provides = opts.provides;
      if (opts.project) patch.project_path = opts.project;
      if (opts.provider) patch.provider = opts.provider;
      if (opts.scope) patch.scope = opts.scope;
      if (opts.tracking_exempt != null) {
        patch.tracking_exempt = opts.tracking_exempt;
        if (opts.tracking_exempt) patch.tracking_status = 'exempt';
      }
      if (opts.shared_ok != null) patch.shared_value_ok = opts.shared_ok;
      // Fill docs from catalog if provider set and no docs
      if (patch.provider && !patch.api_docs_url) {
        const p = getProvider(patch.provider);
        if (p) {
          patch.api_docs_url = p.docs_url;
          if (patch.monthly_cap_usd == null) patch.monthly_cap_usd = p.default_monthly_cap_usd;
        }
      }
      const row = await updateSecretMeta(brainDir, opts.key, patch, { actor: 'cli' });
      console.log(`\n  ✅ Meta updated: ${opts.key}`);
      console.log(`     provider=${row.provider} tier=${row.subscription_tier} repos=${(row.repos || []).join(',') || '-'}`);
      console.log(`     monthly_cost=$${row.monthly_cost_usd ?? '-'} cap=$${row.monthly_cap_usd ?? '-'}`);
      console.log(`     docs=${row.api_docs_url || '-'}`);
      console.log(`     rotate_every=${row.rotate_every_days || '-'}d next=${row.next_rotate_due || '-'}\n`);
      return;
    }

    if (opts.command === 'rotation-due') {
      const due = await listRotationDue(brainDir, { autoOnly: false });
      if (!due.length) {
        console.log('\n  No secrets overdue for rotation.\n');
        return;
      }
      console.log(`\n  ⚠️  ${due.length} secret(s) overdue for rotation\n`);
      for (const k of due) {
        console.log(
          `  • ${k.key}  provider=${k.provider || '-'}  due=${k.next_rotate_due}  auto=${k.auto_rotate ? 'yes' : 'no'}`,
        );
      }
      if (opts.enqueue) {
        const r = await enqueueRotationDueTasks(brainDir, { autoOnly: false });
        console.log(`\n  📋 Enqueued ${r.tasks.filter((t) => t.status === 'created').length} rotation assist task(s)`);
      }
      console.log('\n  Rotate:        npx total-recall auth secret rotate <key> <new> --export-env');
      console.log('  Browser assist: npx total-recall auth secret rotate-browser <key>');
      console.log('  Enqueue tasks:  npx total-recall auth secret rotation-due --enqueue\n');
      return;
    }

    if (opts.command === 'get') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret get <key>');
        await exitAfterFlush(1);
      }
      const project_id = currentProjectId();
      const resolved = await resolveSecretKey(brainDir, opts.key, currentRepoName());
      const r = await getSecret(brainDir, resolved, { project_id });
      if (opts.json) {
        console.log(JSON.stringify(r.found ? { found: true, value: r.value } : { found: false }));
        return;
      }
      if (!r.found) {
        console.error(`  Secret not found: ${opts.key}`);
        await exitAfterFlush(1);
      }
      // Print value only — user explicitly asked
      console.log(r.value);
      return;
    }

    if (opts.command === 'list') {
      const rows = await listSecretsMeta(brainDir);
      if (opts.json) {
        // Metadata for monitoring: bindings, tags, provides, provider and
        // verification. Never the value, its full hash or a masked preview.
        const safe = rows.map(({ masked, fingerprint_full, value, ...row }) => row);
        console.log(JSON.stringify({ store: resolveSecretsPath(brainDir), keys: safe }, null, 2));
        return;
      }
      if (!rows.length) {
        console.log(`\n  No secrets in ${resolveSecretsPath(brainDir)}\n`);
        return;
      }
      console.log(`\n  Secrets metadata — ${resolveSecretsPath(brainDir)}\n`);
      for (const r of rows) {
        const repos = r.repos?.length ? r.repos.join(',') : '-';
        const tr = r.tracking_status || 'never';
        const trIcon = tr === 'ok' ? '✅' : tr === 'exempt' ? '⏭' : '❌';
        const share = r.shared_value ? ' 🔗SHARED' : '';
        console.log(
          `  • ${r.key.padEnd(28)} len=${String(r.length).padStart(4)}  ${(r.provider || '-').padEnd(12)} ${trIcon}${tr.padEnd(7)} tier=${r.subscription_tier || '-'}  $${r.monthly_cost_usd ?? '-'}  repos=${repos}${share}`,
        );
        if (r.api_docs_url) console.log(`      docs: ${r.api_docs_url}`);
        if (r.tracking_error && tr === 'error') console.log(`      tracking: ${r.tracking_error}`);
        if (r.shared_value_error) {
          console.log(`      shared: ${r.shared_value_error}`);
          if (r.shared_with?.length) {
            console.log(
              `      same value as: ${r.shared_with.map((s) => `${s.key}(${s.app})`).join(', ')}`,
            );
          }
        }
      }
      console.log('');
      return;
    }

    if (opts.command === 'carriers') {
      // Files that make the master password ambient (shell profiles, /etc/environment).
      // Reports files and line numbers only; --remove-ambient deletes those exports once an
      // owner-only carrier is verified to hold the same password.
      if (opts.removeAmbient) {
        const r = removeAmbientPasswordExports();
        if (opts.json) console.log(JSON.stringify(r, null, 2));
        else {
          console.log(`\n  ${r.removed.length ? '✅ Removed ambient master-password exports' : 'No ambient master-password exports found'}`);
          for (const row of r.removed) console.log(`     ${row.file}: line ${row.lines.join(', ')}`);
          console.log('');
        }
        return;
      }
      const found = findAmbientPasswordExports();
      const carried = Boolean(carrierPassword());
      if (opts.json) console.log(JSON.stringify({ ambient: found, owner_only_carrier: carried }, null, 2));
      else {
        console.log(`\n  Owner-only carrier holds the master password: ${carried ? 'yes' : 'NO'}`);
        if (!found.length) console.log('  No ambient exports in shell profiles or /etc');
        for (const row of found) console.log(`  ❌ ${row.file}: line ${row.lines.join(', ')} exports it to every process started there`);
        if (found.length) console.log('     Remove with: total-recall auth secret carriers --remove-ambient');
        console.log('');
      }
      if (found.length) process.exitCode = 1;
      return;
    }

    if (opts.command === 'scan') {
      // Name every store key whose value occurs in the text on stdin. Values never leave this
      // process: callers (the git plugin's secret firewall) get key names only. One call per scan.
      if (!opts.stdin) {
        console.error('Usage: total-recall auth secret scan --stdin [--json]   (exit 1 when a stored value occurs)');
        await exitAfterFlush(2);
      }
      // Diffs and staged files are large; one value check is not, so scan alone gets 64 MB.
      const text = readAllStdinSync({ maxBytes: 64 * 1024 * 1024 }).toString();
      const { textContainsSecrets } = await import('./secrets-store.mjs');
      const result = await textContainsSecrets(brainDir, text);
      if (opts.json) console.log(JSON.stringify({ ok: !result.leak, leak: result.leak, keys: result.keys, scanned_bytes: Buffer.byteLength(text) }));
      else console.log(result.leak ? `  ❌ stored values found for: ${result.keys.join(', ')}` : '  ✅ no stored value found');
      if (result.leak) process.exitCode = 1;
      return;
    }

    if (opts.command === 'fingerprint') {
      // Identify a credential without seeing it: which store keys hold the same
      // value, its length and its non-secret type prefix. Lets an operator check
      // the clipboard holds the new key before `rotate --from-clipboard`.
      const value = opts.fromClipboard ? readSystemClipboard() : opts.stdin ? readStdinValue() : '';
      if (!value) {
        console.error('Usage: total-recall auth secret fingerprint --from-clipboard|--stdin [--expect-prefix <p>] [--not <KEY>] [--json]');
        await exitAfterFlush(1);
      }
      const fp = secretValueFingerprint(value);
      const matches = (await listSecretsMeta(brainDir)).filter((row) => row.set && (row.fingerprint_full === fp || row.fingerprint === fp.slice(0, 12))).map((row) => row.key);
      const prefix = (value.match(/^(?:(?:sk|rk|pk)_(?:live|test)_|whsec_|ghp_|github_pat_|npm_|dop_v1_|sk-or-v1-|sk-ant-|AIza|tr_)/) || [null])[0];
      const r = { length: value.length, prefix, fingerprint: fp.slice(0, 12), whitespace: /\s/.test(value), store_matches: matches };
      const problems = [];
      if (opts.expectPrefix && !value.startsWith(opts.expectPrefix)) problems.push(`does not start with ${opts.expectPrefix}`);
      if (opts.notKey && matches.includes(opts.notKey)) problems.push(`equals the current ${opts.notKey}`);
      if (opts.json) console.log(JSON.stringify({ ...r, ok: !problems.length, problems }, null, 2));
      else {
        console.log(`\n  🔏 length ${r.length}  prefix ${r.prefix || '(none)'}  fingerprint ${r.fingerprint}${r.whitespace ? '  CONTAINS WHITESPACE' : ''}`);
        console.log(`     store keys with this value: ${matches.join(', ') || 'none'}`);
        for (const p of problems) console.log(`  ❌ ${p}`);
        console.log('');
      }
      if (problems.length) process.exitCode = 1;
      return;
    }

    if (opts.command === 'remote') {
      if (!opts.subcommand) {
        console.error(
          'Usage: total-recall auth secret remote <add|list|remove|deploy> [...]\n' +
            '  add <name> --host <h> --path </remote/dir> [--user root] [--port 22] [--filename .env] [--restart-cmd "..."]\n' +
            '  list\n' +
            '  remove <name>\n' +
            '  deploy <name> [--dry-run] [--keys k1,k2] [--path <repo>]\n' +
            '  verify <name> [--keys k1,k2] [--path <repo>] [--json]\n' +
            '  import-pm2 <name> --app <pm2 name> --keys k1,k2 [--apply] [--overwrite] [--repo r] [--json]',
        );
        await exitAfterFlush(1);
      }

      if (opts.subcommand === 'add') {
        if (!opts.key || !opts.remoteHost || !opts.path) {
          console.error(
            'Usage: total-recall auth secret remote add <name> --host <host> --path </remote/dir> [--user root] [--port 22] [--filename .env] [--restart-cmd "..."]',
          );
          await exitAfterFlush(1);
        }
        const { path: targetsPath } = addRemoteTarget(brainDir, {
          name: opts.key,
          host: opts.remoteHost,
          user: opts.remoteUser,
          port: opts.remotePort,
          remotePath: opts.path,
          filename: opts.filename || '.env',
          restartCommand: opts.restartCmd || null,
          keys: opts.keys.length ? opts.keys : undefined,
        });
        console.log(`\n  ✅ Remote target added: ${opts.key}`);
        console.log(`     ${opts.remoteUser}@${opts.remoteHost}:${opts.path}/${opts.filename || '.env'}`);
        if (opts.restartCmd) console.log(`     restart: ${opts.restartCmd}`);
        console.log(`     config: ${targetsPath}\n`);
        return;
      }

      if (opts.subcommand === 'list') {
        const targets = loadRemoteTargets(brainDir);
        if (!targets.length) {
          console.log(`\n  No remote targets configured for this repo.\n`);
          return;
        }
        console.log(`\n  Remote deploy targets\n`);
        for (const t of targets) {
          console.log(
            `  • ${t.name.padEnd(20)} ${t.user}@${t.host}:${t.port}  ${t.remotePath}/${t.filename}`,
          );
          if (t.restartCommand) console.log(`      restart: ${t.restartCommand}`);
          if (t.keys?.length) console.log(`      keys: ${t.keys.join(', ')}`);
        }
        console.log('');
        return;
      }

      if (opts.subcommand === 'remove' || opts.subcommand === 'rm') {
        if (!opts.key) {
          console.error('Usage: total-recall auth secret remote remove <name>');
          await exitAfterFlush(1);
        }
        const r = removeRemoteTarget(brainDir, opts.key);
        console.log(r.removed ? `  ✅ Removed remote target: ${opts.key}` : `  Remote target not found: ${opts.key}`);
        return;
      }

      if (opts.subcommand === 'deploy') {
        if (!opts.key) {
          console.error('Usage: total-recall auth secret remote deploy <name> [--dry-run] [--keys k1,k2]');
          await exitAfterFlush(1);
        }
        const r = await deployEnvToRemote(brainDir, opts.key, {
          dryRun: opts.dryRun,
          keys: opts.keys.length ? opts.keys : undefined,
          rename: opts.rename,
          projectPath: opts.path ? path.resolve(opts.path) : undefined,
        });
        if (r.dryRun) {
          console.log(`\n  📤 dry-run remote deploy → ${r.target} (${r.host})`);
          console.log(`     would write ${r.count} keys → ${r.remoteFile}\n`);
          return;
        }
        console.log(`\n  ✅ Deployed ${r.count} secret(s) → ${r.target} (${r.host}:${r.remoteFile})`);
        if (r.restarted) console.log(`     restart: ok`);
        else if (r.restartOutput) console.log(`     restart: FAILED — ${r.restartOutput.slice(0, 300)}`);
        console.log(`     (values written with mode 0600 remotely; not printed)\n`);
        return;
      }

      if (opts.subcommand === 'verify') {
        if (!opts.key) {
          console.error('Usage: total-recall auth secret remote verify <name> [--keys k1,k2] [--path <repo>] [--json]');
          await exitAfterFlush(1);
        }
        const r = await verifyRemote(brainDir, opts.key, {
          keys: opts.keys.length ? opts.keys : undefined,
          findFingerprint: opts.findFingerprint,
          projectPath: opts.path ? path.resolve(opts.path) : undefined,
        });
        if (opts.json) console.log(JSON.stringify(r, null, 2));
        else {
          console.log(`\n  🔎 ${r.target} (${r.host}:${r.remoteFile})`);
          for (const row of r.rows) {
            const mark = row.status === 'match' && !row.duplicates ? '✅' : '❌';
            console.log(`  ${mark} ${row.key.padEnd(36)} ${row.status}${row.duplicates ? ` (+${row.duplicates} duplicate)` : ''}`);
          }
          console.log(`     ${r.remoteOnly.length} key(s) on the remote are not in the projection`);
          if (r.holders) console.log(`     holders of that fingerprint: ${r.holders.join(', ') || 'none'}`);
          console.log(`     ${r.ok ? 'in sync' : 'DRIFT'} (values compared by fingerprint; none printed)\n`);
        }
        if (!r.ok) process.exitCode = 1;
        return;
      }

      if (opts.subcommand === 'import-pm2') {
        if (!opts.key || !opts.app || !opts.keys.length) {
          console.error('Usage: total-recall auth secret remote import-pm2 <name> --app <pm2 name> --keys k1,k2 [--apply] [--overwrite] [--repo r] [--json]');
          await exitAfterFlush(1);
        }
        const r = await importFromPm2(brainDir, opts.key, {
          app: opts.app,
          keys: opts.keys,
          apply: opts.apply,
          overwrite: opts.overwrite,
          repos: opts.repos,
        });
        if (opts.json) console.log(JSON.stringify(r, null, 2));
        else {
          console.log(`\n  📥 pm2 ${r.app} on ${r.target}${opts.apply ? '' : ' (dry run; add --apply to store)'}`);
          for (const row of r.rows) console.log(`  • ${row.key.padEnd(36)} ${row.status}${row.applied ? ' → stored' : ''}`);
          console.log('     (values read in-process; none printed)\n');
        }
        return;
      }

      console.error(`Unknown remote subcommand: ${opts.subcommand}`);
      await exitAfterFlush(1);
    }

    if (opts.command === 'rotate') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret rotate <key> [--export-env|--export-all|--remote <name>]');
        console.error('       The new value is read from a prompt or stdin — never from argv.');
        await exitAfterFlush(1);
      }
      // A credential passed as an argument is disclosed the moment it is typed:
      // argv is readable by any user via `ps`, is saved to shell history, and is
      // captured verbatim by any agent driving this CLI. Read it from a hidden
      // prompt (or stdin when piped) so it stays in this process's memory.
      if (!opts.value && opts.fromClipboard) {
        // Read the OS clipboard inside this process. This lets the operator use
        // the browser they are already signed into — copy the new credential
        // there, and the value travels clipboard -> Node -> secrets.enc without
        // ever passing through argv, a terminal echo, or an agent transcript.
        opts.value = readSystemClipboard();
        if (!opts.value) {
          console.error('Error: clipboard is empty — copy the new credential first.');
          await exitAfterFlush(1);
        }
        console.log(`  📋 Read ${opts.value.length} chars from the clipboard (value not shown).`);
      }
      if (!opts.value) {
        opts.value = await readSecretValue(`New value for ${opts.key}: `);
      } else if (!opts.fromClipboard) {
        console.error(
          `\n  ⚠️  WARNING: the value was passed as a command-line argument.\n` +
            `     It is now in your shell history and was visible to any user\n` +
            `     running \`ps\` on this machine. Treat it as already disclosed\n` +
            `     and rotate again using the prompt: total-recall auth secret rotate ${opts.key}\n`,
        );
      }
      if (!opts.value) {
        console.error('Error: empty value — aborting rotation.');
        await exitAfterFlush(1);
      }
      if (opts.remote) {
        await rotateSecret(brainDir, opts.key, opts.value, { provider: opts.provider, scope: opts.scope });
        console.log(`  ✅ Rotated: ${opts.key}`);
        const r = await deployEnvToRemote(brainDir, opts.remote, {});
        console.log(`  ✅ Deployed to remote target: ${r.target} (${r.host}:${r.remoteFile}, ${r.count} keys)`);
        if (r.restarted) console.log(`     restart: ok`);
        else if (r.restartOutput) console.log(`     restart: FAILED — ${r.restartOutput.slice(0, 300)}`);
        if (opts.exportEnv || opts.exportAll) {
          const localR = await rotateSecretAndExport(brainDir, opts.key, opts.value, {
            provider: opts.provider,
            actor: 'cli',
            exportEnv: true,
            exportAllProjects: opts.exportAll,
            exportCwd: true,
            includeGlobal: true,
          });
          const ok = (localR.exports || []).filter((e) => e.ok !== false);
          console.log(`     local export-env: ${ok.length} target(s)`);
        }
        return;
      }
      if (opts.exportEnv || opts.exportAll) {
        const r = await rotateSecretAndExport(brainDir, opts.key, opts.value, {
          provider: opts.provider,
          actor: 'cli',
          exportEnv: true,
          exportAllProjects: opts.exportAll,
          exportCwd: true,
          includeGlobal: true,
        });
        console.log(`  ✅ Rotated: ${opts.key}`);
        if (r.next_rotate_due) console.log(`     next due: ${r.next_rotate_due}`);
        const ok = (r.exports || []).filter((e) => e.ok !== false);
        console.log(`     export-env: ${ok.length} target(s)`);
        for (const e of ok) {
          if (e.envPath) console.log(`       → ${e.envPath} (${e.count} keys)`);
        }
        return;
      }
      await rotateSecret(brainDir, opts.key, opts.value, {
        provider: opts.provider,
        scope: opts.scope,
      });
      console.log(`  ✅ Rotated: ${opts.key}`);
      console.log(`     tip: add --export-env to push .env projections after rotate`);
      return;
    }

    if (opts.command === 'rotate-auto' && opts.due && !opts.key) {
      // The scheduled run. Only keys the operator marked --auto-rotate, and only by a method
      // that needs no person (self-generated or the provider's key API): a browser rotation
      // waits for a sign-in, and rotating an unmarked key can leave a server on the old value.
      const { rotateDueKeys, rotationDueAlert } = await import('./secrets-rotate.mjs');
      const r = await rotateDueKeys(brainDir);
      console.log(`\n  🔐 Rotation due: ${r.due} key(s). Rotated ${r.rotated.length}, failed ${r.failed.length}, need a person ${r.manual.length}\n`);
      for (const row of r.rotated) console.log(`    ✅ ${row.key} via ${row.method}`);
      for (const row of r.failed) console.log(`    ❌ ${row.key}: ${row.error}`);
      for (const row of r.manual) console.log(`    👤 ${row.key}: ${row.reason}`);
      const alert = rotationDueAlert(r, { node: os.hostname() });
      if (alert) {
        try {
          execFileSync('total-recall', ['alerts', 'send', '--title', alert.title, '--message', alert.message, '--severity', alert.severity, '--source', 'auth', '--event-id', alert.eventId], { stdio: 'ignore', timeout: 60_000 });
        } catch (error) {
          console.error(`  ❌ rotation alert not sent: ${error.message}`);
          await exitAfterFlush(1);
        }
      }
      if (r.failed.length) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'rotate-browser' || opts.command === 'rotate-auto') {
      if (!opts.key) {
        console.error(`Usage: total-recall auth secret ${opts.command} <key>`);
        await exitAfterFlush(1);
      }

      if (opts.printOnly) {
        const assist = await getBrowserRotateAssist(brainDir, opts.key);
        console.log(`\n  🌐 Supervised browser rotation — ${assist.key}\n`);
        if (assist.console_url) console.log(`  Console: ${assist.console_url}`);
        if (assist.docs_url) console.log(`  Docs:    ${assist.docs_url}`);
        console.log(`  Overdue: ${assist.overdue ? 'YES' : 'no'}`);
        console.log('\n' + assist.prompt + '\n');
        return;
      }

      const { rotateViaBrowser, rotateAuto } = await import('./secrets-rotate.mjs');
      const run = opts.command === 'rotate-auto' ? rotateAuto : rotateViaBrowser;
      console.log(`\n  🔐 Rotating ${opts.key}…\n`);
      const r = await run(brainDir, opts.key, {
        headless: !!opts.headless,
        chrome: !!opts.chrome,
        label: opts.label,
        revokeOld: !!opts.revokeOld,
        exportEnv: opts.exportEnv !== false,
        onStatus: (m) => console.log(`     · ${m}`),
      });

      if (!r.ok) {
        console.error(`\n  ❌ ${r.error}`);
        if (r.console_url) console.error(`     Console: ${r.console_url}`);
        await exitAfterFlush(1);
      }
      console.log(`\n  ✅ Rotated ${r.key}` + (r.method ? ` via ${r.method}` : ''));
      if (r.verified === true) console.log('     verified against provider API');
      if (r.revoked?.revoked === true) console.log('     revoked the previous key at the provider');
      else if (r.revoked?.attempted) console.log(`  ⚠️  The previous key was NOT revoked (${r.revoked.status ? `HTTP ${r.revoked.status}` : r.revoked.error || 'provider refused'}); it is still live.`);
      else if (r.revoked && typeof r.revoked === 'object') console.log(`  ⚠️  The previous key was NOT revoked and is still live: ${r.revoked.reason}`);
      else if (typeof r.revoked === 'number' && r.revoked) console.log(`     revoked ${r.revoked} deprecated credential(s) from provider console`);
      if (r.supervised) console.log('     (supervised — recipe not yet auto-verified)');
      if (r.exports?.length) console.log(`     exported to ${r.exports.length} project(s)`);
      if (r.revoke_hint && !r.revoked) console.log(`\n  ⚠️  ${r.revoke_hint}`);
      return;
    }

    if (opts.command === 'provider-keys') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret provider-keys <provider> [--revoke <hash>] [--target <hash|KEY> --set-limit <usd|none> --limit-reset <daily|weekly|monthly|none>] [--disable <hash|KEY>] [--enable <hash|KEY>] [--disable-unstored] [--json]');
        process.exitCode = 1;
        return;
      }
      const { manageProviderKeys } = await import('./secrets-rotate.mjs');
      const target = opts.targetKey || opts.disableTarget || opts.enableTarget;
      const disabled = opts.disableTarget ? true : opts.enableTarget ? false : undefined;
      const result = await manageProviderKeys(brainDir, opts.key, {
        revoke: opts.revokeHash,
        target,
        limit: opts.setLimit,
        limitReset: opts.limitReset,
        disabled,
        disableUnstored: opts.disableUnstored,
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else if (opts.revokeHash) console.log(`\n  ✅ Revoked ${result.name || result.label} (${result.revoked.slice(0, 12)})`);
      else if (opts.disableUnstored) console.log(`\n  ✅ Disabled ${result.disabledCount} unstored provider key(s)`);
      else if (target !== undefined) console.log(`\n  ✅ Updated ${result.name || result.hash.slice(0, 12)}: limit=${result.limit ?? 'none'} reset=${result.limit_reset ?? 'none'} disabled=${result.disabled}`);
      else for (const item of result.keys) {
        const cap = item.limit != null ? `cap=${item.limit}/${item.limit_reset || 'total'}` : 'uncapped';
        console.log(`  ${item.hash.slice(0, 12)}  ${String(item.name || item.label).padEnd(44)} ${item.disabled ? 'disabled' : 'active  '}  ${cap.padEnd(18)} ${Number(item.usage || 0).toFixed(2).padStart(7)}  ${item.stored_as.length ? item.stored_as.join(',') : 'NOT IN STORE'}`);
      }
      return;
    }

    if (opts.command === 'budget-check') {
      const budget = loadBudgetConfig(brainDir);
      const daily = summarizeUsage(brainDir, { days: 1 });
      const weekly = summarizeUsage(brainDir, { days: 7 });
      const byKey = summarizeUsageByKey(brainDir, { days: 30 });
      const meta = await listSecretsMeta(brainDir);
      const cfg = budget.config?.budget || budget.config || {};
      const dailyCap = Number(cfg.daily_cap_usd);
      const weeklyCap = Number(cfg.weekly_cap_usd);
      const breaches = [];
      if (Number.isFinite(dailyCap) && dailyCap > 0 && daily.cost_usd >= dailyCap) {
        breaches.push({ scope: 'global:daily', cost_usd: daily.cost_usd, cap_usd: dailyCap });
      }
      if (Number.isFinite(weeklyCap) && weeklyCap > 0 && weekly.cost_usd >= weeklyCap) {
        breaches.push({ scope: 'global:weekly', cost_usd: weekly.cost_usd, cap_usd: weeklyCap });
      }
      for (const row of meta) {
        const cap = Number(row.monthly_cap_usd);
        const spent = Number(byKey.by_key?.[row.key]?.cost_usd || row.tracking_usage?.credits_used_monthly || 0);
        if (Number.isFinite(cap) && cap > 0 && spent >= cap) {
          breaches.push({ scope: `key:${row.key}`, cost_usd: spent, cap_usd: cap });
        }
      }
      if (opts.alert && breaches.length) {
        try {
          execFileSync(process.env.TOTAL_RECALL_BIN || 'total-recall', [
            'alerts', 'send',
            '--title', 'Auth Budget Cap Breached',
            '--message', breaches.map((b) => `${b.scope}: ${b.cost_usd.toFixed(2)} >= ${b.cap_usd.toFixed(2)}`).join('; '),
            '--severity', 'critical',
            '--source', 'auth',
            '--event-id', `auth-budget-${new Date().toISOString().slice(0, 10)}`,
          ], { stdio: 'pipe', timeout: 15000 });
        } catch { /* reported in result */ }
      }
      const out = { ok: breaches.length === 0, daily, weekly, budget: cfg, breaches };
      if (opts.json) console.log(JSON.stringify(out, null, 2));
      else console.log(out.ok ? `✅ Spend within budget (24h: ${daily.cost_usd.toFixed(2)}, 7d: ${weekly.cost_usd.toFixed(2)})` : `🚨 Budget breaches: ${breaches.map((b) => `${b.scope}=${b.cost_usd.toFixed(2)}/${b.cap_usd}`).join(', ')}`);
      if (!out.ok) process.exitCode = 1;
      return;
    }

    if (opts.command === 'rotation-status') {
      const { planAll, summarizePlans } = await import('./rotation-capability.mjs');
      const all = await loadSecrets(brainDir);
      const keys = Object.keys(all || {}).filter((k) => k !== 'meta');
      const plans = planAll(keys, all.meta || {});
      const sum = summarizePlans(plans);

      if (opts.json) {
        console.log(JSON.stringify({ summary: sum, plans }, null, 2));
        return;
      }

      console.log(`\n  🔄 Rotation coverage — ${sum.automatable}/${sum.total} automatable\n`);
      for (const [cls, n] of Object.entries(sum.byClass)) {
        console.log(`     ${cls.padEnd(18)} ${n}`);
      }
      const manual = plans.filter((p) => !p.automatable && p.class !== 'non_secret');
      if (manual.length) {
        console.log(`\n  Needs a human (${manual.length}):`);
        for (const p of manual) console.log(`     ${p.key.padEnd(34)} ${p.reason}`);
      }
      console.log('');
      return;
    }

    if (opts.command === 'browser-logout') {
      const { clearProfile } = await import('./browser-session.mjs');
      const r = clearProfile(brainDir);
      console.log(r.removed ? `  ✅ Cleared browser profile: ${r.path}` : `  (no profile at ${r.path})`);
      return;
    }

    if (opts.command === 'revoke') {
      if (opts.unknownOption || !opts.key) {
        console.error(opts.unknownOption ? `  Unknown option for revoke: ${opts.unknownOption}` : 'Usage: total-recall auth secret revoke <key> [--yes] [--json]');
        await exitAfterFlush(1);
      }
      const { revokeStoredSecret } = await import('./provider-token-revoke.mjs');
      const result = await revokeStoredSecret(brainDir, opts.key, { yes: opts.yes === true });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else if (result.planned) console.log(`\n  Would revoke ${result.key} (${result.fingerprint}) at ${result.provider}, prove the provider rejects it, then remove it from the store.\n  Run again with --yes to do it.\n`);
      else if (result.revoked) console.log(`\n  ✅ ${result.key} (${result.fingerprint}): ${result.provider} now rejects it, and it is gone from the store.\n`);
      else console.error(`\n  ❌ ${result.key} (${result.fingerprint}) still authenticates (revoke request ${result.request_status ?? 'failed'}, check ${result.probe_status ?? 'unreachable'}). It stays in the store.${result.console_url ? `\n     Delete it at ${result.console_url}` : ''}\n`);
      if (!result.ok) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'gh-login') {
      const { runGhLogin } = await import('./cli-gh-login.mjs');
      if ((await runGhLogin(brainDir, opts)) !== 0) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'codex-login') {
      const { runCodexLogin } = await import('./cli-codex-login.mjs');
      if ((await runCodexLogin(brainDir, opts)) !== 0) await exitAfterFlush(1);
      return;
    }

    if (opts.command === 'delete' || opts.command === 'rm') {
      if (!opts.key) {
        console.error('Usage: total-recall auth secret delete <key>');
        await exitAfterFlush(1);
      }
      const r = await deleteSecret(brainDir, opts.key);
      if (!r.found) {
        console.error(`  Secret not found: ${opts.key}`);
        await exitAfterFlush(1);
      }
      console.log(`  ✅ Deleted: ${opts.key}`);
      return;
    }

    if (opts.command === 'audit') {
      const events = readSecretAudit(brainDir, { limit: opts.limit });
      if (!events.length) {
        console.log('\n  No secret audit events yet.\n');
        return;
      }
      console.log(`\n  Secret audit (last ${events.length})\n`);
      for (const e of events) {
        console.log(`  ${e.ts}  ${e.action.padEnd(8)}  ${e.key}  ${e.actor || ''}${e.project_id ? `  project=${e.project_id}` : ''}`);
      }
      console.log('');
      return;
    }

    if (opts.command === 'usage') {
      const day = summarizeUsage(brainDir, { days: opts.days });
      const week = summarizeUsage(brainDir, { days: 7 });
      const month = summarizeUsage(brainDir, { days: 30 });
      const by = summarizeUsageByKey(brainDir, { days: 30 });
      const budget = loadBudgetConfig(brainDir);
      console.log(`\n  Usage summary`);
      console.log(`    last ${opts.days}d: events=${day.events} cost=$${day.cost_usd.toFixed(4)} tokens_in=${day.input_tokens} tokens_out=${day.output_tokens}`);
      console.log(`    last 7d:  events=${week.events} cost=$${week.cost_usd.toFixed(4)}`);
      console.log(`    last 30d: events=${month.events} cost=$${month.cost_usd.toFixed(4)}`);
      const dailyCap = budget.config.daily_cap_usd ?? budget.config.dailyCapUsd;
      const weeklyCap = budget.config.weekly_cap_usd ?? budget.config.weeklyCapUsd;
      if (dailyCap != null) {
        console.log(`    budget daily_cap_usd=${dailyCap}  ${day.cost_usd > dailyCap ? '⚠️ OVER' : 'ok'}`);
      }
      if (weeklyCap != null) {
        console.log(`    budget weekly_cap_usd=${weeklyCap}  ${week.cost_usd > weeklyCap ? '⚠️ OVER' : 'ok'}`);
      }
      if (budget.path) console.log(`    budget file: ${budget.path}`);
      const keyEntries = Object.entries(by.by_key).filter(([k]) => k !== '_unattributed');
      if (keyEntries.length) {
        console.log(`\n  By key_ref (30d)`);
        for (const [k, v] of keyEntries.sort((a, b) => b[1].cost_usd - a[1].cost_usd)) {
          console.log(`    ${k.padEnd(28)} events=${v.events}  cost=$${v.cost_usd.toFixed(4)}`);
        }
      }
      const provEntries = Object.entries(by.by_provider);
      if (provEntries.length) {
        console.log(`\n  By provider (30d)`);
        for (const [p, v] of provEntries.sort((a, b) => b[1].cost_usd - a[1].cost_usd)) {
          console.log(`    ${p.padEnd(16)} events=${v.events}  cost=$${v.cost_usd.toFixed(4)}`);
        }
      }
      console.log('');
      return;
    }

    if (opts.command === 'usage-record') {
      const row = recordUsage(brainDir, {
        provider: opts.provider || 'unknown',
        model: opts.model,
        input_tokens: opts.input_tokens,
        output_tokens: opts.output_tokens,
        cost_usd: opts.cost,
        key_ref: opts.key_ref,
        source: 'cli',
      });
      console.log(`  ✅ Usage recorded: ${JSON.stringify(row)}`);
      return;
    }

    if (opts.command === 'export-env' || opts.command === 'sync-env' || opts.command === 'apply-env') {
      const exportOpts = {
        filename: opts.filename || '.env',
        example: !opts.noExample,
        dryRun: opts.dryRun,
        includeGlobal: !opts.noGlobal,
        replaceAll: !!opts.replaceAll,
        keys: opts.keys.length ? opts.keys : undefined,
        rename: opts.rename,
      };

      if (opts.remote) {
        const r = await deployEnvToRemote(brainDir, opts.remote, {
          dryRun: opts.dryRun,
          keys: opts.keys.length ? opts.keys : undefined,
        });
        if (r.dryRun) {
          console.log(`\n  📤 dry-run remote export → ${r.target} (${r.host})`);
          console.log(`     would write ${r.count} keys → ${r.remoteFile}\n`);
        } else {
          console.log(`\n  ✅ Exported ${r.count} secret(s) → ${r.target} (${r.host}:${r.remoteFile})`);
          if (r.restarted) console.log(`     restart: ok`);
          else if (r.restartOutput) console.log(`     restart: FAILED — ${r.restartOutput.slice(0, 300)}`);
          console.log(`     (values written with mode 0600 remotely; not printed)\n`);
        }
        if (!opts.path && !opts.allProjects) return; // --remote alone doesn't also touch local disk
      }

      if (opts.allProjects) {
        const results = await exportEnvToRegistry(brainDir, exportOpts);
        console.log(`\n  📤 export-env → ${results.length} project(s) from ${resolveSecretsPath(brainDir)}\n`);
        for (const r of results) {
          if (!r.ok) {
            console.log(`  ✗ ${r.name || r.path}: ${r.error}`);
          } else if (r.dryRun) {
            console.log(`  · ${r.name || r.projectSlug}: would write ${r.count} keys → ${r.envPath}`);
          } else {
            console.log(`  ✓ ${r.name || r.projectSlug}: ${r.count} keys → ${r.envPath}`);
          }
        }
        console.log('');
        return;
      }

      const targetPath = opts.path || opts.project || process.cwd();
      const result = await exportEnvToProject(brainDir, targetPath, exportOpts);
      if (result.dryRun) {
        console.log(`\n  📤 dry-run export-env`);
        console.log(`     store: ${result.store}`);
        console.log(`     would write ${result.count} keys → ${result.envPath}`);
        if (result.keys.length) {
          for (const k of result.keys) console.log(`       • ${k}`);
        }
        console.log('');
        return;
      }
      console.log(`\n  ✅ Exported ${result.count} secret(s) → ${result.envPath}`);
      if (result.examplePath) console.log(`     example: ${result.examplePath}`);
      console.log(`     store:  ${result.store}`);
      console.log(`     (values written with mode 0600; not printed)\n`);
      return;
    }

    if (opts.command === 'merge-store') {
      if (!opts.key) {
        console.error('❌ Usage: auth secret merge-store <source brain dir> [--repo <name>] [--tags a,b] [--rename SRC=DEST] [--take K1,K2] [--apply] [--json]');
        await exitAfterFlush(1);
      }
      const { mergeStore } = await import('./secrets-merge.mjs');
      const report = await mergeStore(brainDir, path.resolve(opts.key), {
        apply: opts.apply === true,
        bindSame: opts.bindSame === true,
        datesFromSource: opts.datesFromSource === true,
        repo: opts.repos.length ? opts.repos : undefined,
        tags: opts.tags,
        rename: opts.rename,
        take: opts.take,
        actor: 'cli',
      });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`\n  merge-store ${report.applied ? 'applied' : 'dry run (add --apply to write)'} → ${resolveSecretsPath(brainDir)}`);
        console.log(`  imported ${report.imported.length} · renamed ${report.renamed.length} · taken ${report.taken.length} · same ${report.same.length}${report.redated ? ` (${report.redated} redated)` : ''} · conflicts ${report.conflicts.length}`);
        for (const c of report.conflicts) {
          console.log(`  ⚠️  ${c.key}: target ${c.target.fingerprint} (updated ${c.target.updated_at || '?'}, ${c.target.tracking_status || 'unverified'}) vs source ${c.source.fingerprint} (updated ${c.source.updated_at || '?'}, ${c.source.tracking_status || 'unverified'})`);
        }
        console.log('');
      }
      if (report.conflicts.length) process.exitCode = 2;
      return;
    }

    if (opts.command === 'diff-env') {
      const { diffEnvAgainstStore, resolveEnvFiles } = await import('./secrets-env-diff.mjs');
      const { loadProjectRegistry } = await import('./secrets-env-export.mjs');

      // Always the single store: a repo's own .agent/ never selects another one.
      const compareBrainDir = brainDir;

      const roots = opts.path
        ? [path.resolve(opts.path)]
        : loadProjectRegistry()
          .map((entry) => (typeof entry === 'string' ? entry : entry.path || entry.root))
          .filter(Boolean);

      const files = resolveEnvFiles(roots, opts.filename ? [opts.filename] : ['.env']);
      if (!files.length) {
        console.log('\n  No .env files found for the configured projects.\n');
        return;
      }

      if (opts.findFingerprint) {
        const { holdersOfFingerprint, parseDotenv } = await import('./secrets-remote-deploy.mjs');
        const found = files.flatMap((file) => {
          const name = typeof file === 'string' ? file : file.path;
          return holdersOfFingerprint(parseDotenv(fs.readFileSync(name, 'utf8')), opts.findFingerprint).map((key) => ({ file: name, key }));
        });
        for (const row of found) console.log(`  ${row.file}  ${row.key}`);
        console.log(`  ${found.length} holder(s) of that fingerprint in ${files.length} file(s)`);
        return;
      }

      const { totals, rows, storeKeyCount } = await diffEnvAgainstStore(compareBrainDir, files);

      console.log(`\n  Secrets store vs .env — ${files.length} file(s), ${storeKeyCount} keys in store`);
      console.log(`  store: ${compareBrainDir.replace(os.homedir(), '~')}\n`);
      console.log(`    identical to store : ${totals.match}`);
      console.log(`    DRIFTED            : ${totals.drift}`);
      console.log(`    name collisions    : ${totals.collision}`);
      console.log(`    only in .env       : ${totals.only_env}`);
      console.log(`    placeholders       : ${totals.placeholder}`);

      const drifted = rows.filter((r) => r.status === 'drift');
      if (drifted.length) {
        console.log('\n  Drift — the same key holds different values in the two places.');
        console.log('  Equal lengths mean the same credential format, i.e. a rotation that');
        console.log('  landed on one side only. Decide which side is live before exporting.\n');
        for (const r of drifted) {
          const shape = r.sameShape ? 'same shape' : 'different shape';
          console.log(`    ${r.key.padEnd(34)} env=${String(r.envLength).padStart(3)}ch  store=${String(r.storeLength).padStart(3)}ch  (${shape})`);
          console.log(`      ${r.file.replace(os.homedir(), '~')}`);
        }
      }

      const collisions = rows.filter((r) => r.status === 'collision');
      if (collisions.length) {
        console.log('\n  Name collisions — the store entry is bound to a different repo, so');
        console.log('  these are two products\' credentials sharing a variable name, not');
        console.log('  staleness. Exporting would overwrite one product with the other\'s.\n');
        const seen = new Set();
        for (const r of collisions) {
          const line = `${r.key}|${r.binding}|${r.envRepo}`;
          if (seen.has(line)) continue;
          seen.add(line);
          console.log(`    ${r.key.padEnd(30)} store bound to '${r.binding}' · .env belongs to '${r.envRepo}'`);
        }
      }

      const onlyEnv = rows.filter((r) => r.status === 'only_env');
      if (onlyEnv.length) {
        console.log('\n  Present in .env but absent from the store (import to adopt):\n');
        for (const r of onlyEnv) {
          console.log(`    ${r.key.padEnd(34)} ${r.file.replace(os.homedir(), '~')}`);
        }
      }

      console.log('');
      if (opts.strict && (totals.drift > 0 || totals.only_env > 0)) {
        console.error('  diff-env --strict: store is not the source of truth for every key.');
        await exitAfterFlush(1);
      }
      return;
    }

    if (opts.command === 'import-env') {
      const existing = await listSecretsMeta(brainDir);
      const existingSet = new Set(existing.map((e) => e.key));
      let scan = scanEnvSources({ brainDir, includeProcessEnv: true, cwd: process.cwd() });

      if (opts.file) {
        if (!fs.existsSync(opts.file)) {
          console.error(`  File not found: ${opts.file}`);
          await exitAfterFlush(1);
        }
        const text = fs.readFileSync(opts.file, 'utf8');
        const map = parseEnvText(text);
        // merge file into scan candidates via import pairs path
        const pub = publicScanResult(scan, existingSet);
        console.log(`\n  🔍 Env scan (${pub.count} candidates)\n`);
        for (const c of pub.candidates) {
          console.log(
            `  ${c.already_set ? '·' : '+'} ${c.key.padEnd(32)} ${c.masked.padEnd(28)}  ${c.source_label}`,
          );
        }
        if (Object.keys(map).length) {
          console.log(`\n  Also loading --file ${opts.file} (${Object.keys(map).length} vars)`);
        }
        if (opts.dryRun) {
          console.log('\n  Dry-run — nothing written.\n');
          return;
        }
        const keys = opts.keys.length
          ? opts.keys
          : opts.all
            ? undefined
            : pub.candidates.filter((c) => !c.already_set).map((c) => c.key);
        const result = await importEnvSecrets(brainDir, {
          pairs: map,
          keys: opts.keys.length ? opts.keys : undefined,
          all: opts.all || (!opts.keys.length && !Object.keys(map).length),
          overwrite: opts.overwrite,
          actor: 'cli-import-env',
        });
        // If --file provided, also import matching keys from file pairs
        if (Object.keys(map).length) {
          const fileResult = await importEnvSecrets(brainDir, {
            pairs: map,
            keys: opts.keys.length ? opts.keys : Object.keys(map),
            overwrite: opts.overwrite,
            actor: 'cli-import-env',
          });
          console.log(
            `\n  ✅ Imported ${fileResult.imported_count} from file, skipped ${fileResult.skipped_count}\n`,
          );
          return;
        }
        console.log(
          `\n  ✅ Imported ${result.imported_count}, skipped ${result.skipped_count}, errors ${result.errors.length}\n`,
        );
        return;
      }

      const pub = publicScanResult(scan, existingSet);
      console.log(`\n  🔍 Env scan — ${pub.count} candidate secrets\n`);
      for (const c of pub.candidates) {
        const mark = c.already_set ? '·' : '+';
        console.log(
          `  ${mark} ${c.key.padEnd(32)} ${c.masked.padEnd(28)}  ${c.provider || ''}  ${c.source_label}`,
        );
      }
      if (!pub.count) {
        console.log('  No known API keys found in process.env or common .env paths.\n');
        return;
      }
      if (opts.dryRun || (!opts.all && !opts.keys.length)) {
        console.log(
          '\n  Dry-run / preview. Import with:\n    npx total-recall auth secret import-env --all\n    npx total-recall auth secret import-env OPENAI_API_KEY ANTHROPIC_API_KEY\n',
        );
        return;
      }
      const result = await importEnvSecrets(brainDir, {
        keys: opts.keys.length ? opts.keys : undefined,
        all: opts.all || !opts.keys.length,
        overwrite: opts.overwrite,
        actor: 'cli-import-env',
      });
      console.log(`\n  ✅ Imported ${result.imported_count}`);
      if (result.skipped_count) console.log(`     skipped (already set): ${result.skipped_count}`);
      for (const e of result.errors) console.error(`     error ${e.key}: ${e.error}`);
      console.log(`     store: ${resolveSecretsPath(brainDir)}\n`);
      return;
    }

    if (opts.command === 'check-surfaces') {
      const texts = [];
      const agentRoot = path.dirname(path.dirname(brainDir)); // …/skills/total-recall → …/.agent (or similar)
      const candidates = [
        path.join(process.cwd(), 'INSTRUCTIONS.md'),
        path.join(process.cwd(), 'AGENTS.md'),
        path.join(agentRoot, 'INSTRUCTIONS.md'),
        path.join(brainDir, 'openwiki'),
      ];
      for (const c of candidates) {
        if (!fs.existsSync(c)) continue;
        if (fs.statSync(c).isDirectory()) {
          for (const f of fs.readdirSync(c)) {
            if (f.endsWith('.md')) {
              texts.push({ file: path.join(c, f), body: fs.readFileSync(path.join(c, f), 'utf8') });
            }
          }
        } else {
          texts.push({ file: c, body: fs.readFileSync(c, 'utf8') });
        }
      }
      let bad = false;
      for (const t of texts) {
        const r = await textContainsSecrets(brainDir, t.body);
        if (r.leak) {
          bad = true;
          console.error(`  ❌ LEAK in ${t.file}: keys ${r.keys.join(', ')}`);
        }
      }
      if (bad) await exitAfterFlush(1);
      console.log(`  ✅ No secret values found in ${texts.length} surface/openwiki file(s)`);
      return;
    }

    console.error(`Unknown secret command: ${opts.command}`);
    printHelp();
    await exitAfterFlush(1);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    await exitAfterFlush(1);
  }
}
