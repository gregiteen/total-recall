/**
 * total-recall mesh — control-server (headscale) mesh administration.
 *
 * Node and pre-auth-key management already existed over REST; this adds the
 * missing piece, the ACL policy, which is what turns the mesh from "a network"
 * into "a network that also authorises SSH". Without a policy, headscale routes
 * packets but every host still falls back to its own sshd and per-machine
 * authorized_keys — which defeats most of the point of running a control server.
 *
 * Policy management requires the control server to run with
 * `policy.mode: database`. In `file` mode the policy lives on the server's disk
 * and the API cannot manage it; the commands below say so explicitly rather
 * than failing obscurely.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveBrainDir, parseLayerFlag } from './agent-dir.mjs';
import {
  describeHeadscaleAvailability,
  headscaleFetch,
  createHeadscalePreAuthKey,
  getHeadscalePolicy,
  setHeadscalePolicy,
  buildMeshSshPolicy,
} from '../core/headscale-client.mjs';
import {
  ensureMeshStatus,
  isSelfNode,
  listEnrichedMeshNodes,
  meshVaultRoot,
  resolveMeshNode,
  setMeshNodeAccess,
} from '../core/mesh.mjs';
import {
  buildSshArgs,
  formatAccessTarget,
  proposeAccessFromSshConfig,
  readSshConfig,
  resolveNodeAccess,
} from '../core/mesh-access.mjs';

// The host runner stops `exec` at its declared 600 s (plugin.json); the command's
// own budget stays below that, so its timer fails first and says why.
const MAX_EXEC_TIMEOUT_SECONDS = 590;
// `job --wait` polls inside the same 600 s runner budget.
const MAX_JOB_WAIT_SECONDS = 570;
// Commands that read live peers or this machine's own identity.
const LIVE_STATUS_COMMANDS = new Set(['doctor', 'diagnostics', 'nodes', 'ssh', 'exec', 'job', 'access', 'leader', 'ping', 'latency']);

/**
 * The command line the node's shell runs for `exec`. One argument is already a shell
 * command line (`exec box 'make && make test'`) and goes as written. Several arguments
 * are words: a shell operator given as its own word (`&&`, `|`, `;`, `>`, `2>&1`) stays
 * an operator, and every other word is quoted, so `exec box sh -lc 'a; b'` runs `a; b`.
 * Joining them unquoted, as ssh does, let the node's shell split them again: that ran
 * only `a`'s first word, and a word such as `it's` broke the line.
 */
const SHELL_OPERATOR = /^(?:&&|\|\||\||;|&|[0-9]*>>?|<|[0-9]*>&[0-9]+|&>>?)$/;
export function remoteCommandLine(words) {
  if (words.length === 1) return words[0];
  return words.map((word) => (SHELL_OPERATOR.test(word) || /^~?[A-Za-z0-9_@%+=:,./-]*$/.test(word) && word !== ''
    ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(' ');
}

function printHelp() {
  console.log(`
  total-recall mesh — control-server (headscale) administration

  Usage: total-recall mesh <command> [options]

    status                 Control-server reachability and credential state
    view <screen>          Read Machines, Flows, Placement, Boundary or Join sources (--json)
    doctor                 Probe reachability & compute capabilities across all nodes
    nodes                  List mesh nodes and how to reach each one
    token-status           Read whether Auth has a saved mesh credential (--json)
    token status           Show credential presence and its Auth binding
    ssh <node> [cmd…]      Open a session using the node's recorded access
    exec <node> [--timeout <s>] <cmd…>
                           Execute a command on a node non-interactively (--json;
                           --timeout 1-${MAX_EXEC_TIMEOUT_SECONDS} s, default 60)
                           One argument runs as a shell line; several run as those exact words
    exec <node> --detach <cmd…>
                           Start a job that outlives the session; prints its id
    job <node> <id> [--wait <s>] [--tail <n>] [--remove] [--json]
                           Read a job: state, exit code and log tail (--wait up to ${MAX_JOB_WAIT_SECONDS} s)
    leader [--json]        Show the elected leader and its server port
    leader-pin <ip> [--port <n>] [--json]
                           Pin the leader node and the port its server answers on
    access <node>          Show resolved access for a node
    access <node> --user <u> [--port <n>] [--host <h>] [--identity <path>]
                           Record how to reach a node
    access import          Propose access from ~/.ssh/config (--apply to save)
    access sync            Learn login accounts from every peer already reachable
    access verify [--all-pairs] [--json]
                           Prove execution from each configured machine to every other
    file put <node> <source> <destination> [--mode 600]
                           Atomically transfer a file and verify its SHA-256
    access discover [node] Find a working login with this machine's keys and record it
    ping [node]            Measure round-trip latency to a node (or all nodes) (--json)
    leader                 Show cluster leader election status and current leader (--json)
    enroll [options]       Enroll this node on the mesh control server
                             --status   show current enrollment state
                             --server   control-server URL
                             --force    re-enroll even if already connected
    preauthkey             Mint an enrollment key in an interactive terminal
                             --reusable   usable by more than one node
                             --ephemeral  node is removed when it goes offline
    policy get             Show the current ACL policy
    policy set --file <p>  Replace the policy from a file ("-" reads stdin)
    policy init-ssh        Write a policy enabling Tailscale SSH across the mesh
                             --allow-root  also permit SSH as root (discouraged)
                             --dry-run     print the policy without applying it
    server init --host <h> --domain <d> [--user <u>] [--port <n>] [--email <e>]
                           Install your own control server on a Debian/Ubuntu host over SSH
    server update [--check] [--if-provisioned]
                           Staged, tested, rolled-back update of the server and its console
    server console [--local-port <n>]
                           Open the admin console through an SSH tunnel (login key to clipboard)
    server status          Show the recorded control server
    grants list            Show which machines may read which secrets
    grants add (--node <n> | --tag <t> | --user <u>) KEY [KEY…]
                           Let a machine read these secrets (patterns ending in * allowed)
    grants remove (--node <n> | --tag <t> | --user <u>) [KEY…]
                           Revoke keys, or the whole grant when no key is named

  Notes:
    Policy commands need the control server running with policy.mode: database.
    Mesh membership is the trust boundary — every node admitted to the tailnet
    inherits whatever the policy grants. Audit 'mesh nodes' before widening it.

    A node is only as reachable as its login account is known. The control
    server cannot supply that, so 'access' records it on the node entity where
    every machine and agent resolves it the same way.

  Examples:
    npx total-recall mesh nodes
    npx total-recall mesh access import
    npx total-recall mesh ssh build-box
    npx total-recall mesh ssh build-box 'uptime'
    npx total-recall mesh policy init-ssh
`);
}

function fail(message, hint, json = false) {
  if (json) console.log(JSON.stringify({ ok: false, error: message, ...(hint ? { hint } : {}) }));
  else {
    console.error(`❌ ${message}`);
    if (hint) console.error(`   ${hint}`);
  }
  process.exitCode = 1;
}

function describeDiscoveryFailure(result, node) {
  const name = String(node.hostname).split('.')[0];
  switch (result.reason) {
    case 'host-key':
      return `host key not trusted yet — run 'total-recall mesh ssh ${name}' once to confirm it`;
    case 'unreachable':
      return 'not answering on ssh (asleep, offline, or no ssh server)';
    case 'no-address':
      return 'no address known';
    case 'no-candidate-user':
      return `no account to try — 'total-recall mesh access ${name} --user <login>'`;
    default:
      return `none of ${result.attempts} account/key pairs was accepted — authorise this machine's key on ${name}`;
  }
}

// Say what actually blocks a node, so an untrusted host key or a machine with
// no ssh server is not reported the same way as a missing account.
function explainUnreachable(result) {
  const name = String(result.hostname).split('.')[0];
  const text = String(result.error || '');
  if (!result.sshConfigured) {
    return `no login recorded — try 'total-recall mesh access sync' or 'total-recall mesh access discover ${name}'`;
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) {
    return `host key not trusted yet — run 'total-recall mesh ssh ${name}' once to confirm it`;
  }
  if (/Permission denied/i.test(text)) {
    return `${result.sshTarget} refused this machine's key — authorise it on ${name}`;
  }
  if (/timed out|No route to host|Connection refused/i.test(text)) {
    return 'not answering on ssh (asleep, offline, or no ssh server)';
  }
  return text.split('\n')[0] || 'probe failed';
}

// A file-mode control server cannot accept an API-written policy. That is a
// server configuration problem, not a user error, so say what to change.
function reportPolicyModeError(err) {
  if (err.code === 'POLICY_MODE_FILE') {
    fail(
      'Control server is in file policy mode.',
      'Set `policy.mode: database` in the control server config and restart it.',
    );
    return true;
  }
  return false;
}

export default async function meshCli(argv = []) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    printHelp();
    return;
  }

  // parseLayerFlag returns { layer, remainingArgs }. Passing the object on
  // meant `--global`/`--project` were silently ignored and left in the args.
  const { layer, remainingArgs } = parseLayerFlag(argv);
  const args = [...remainingArgs];
  const brainDir = resolveBrainDir(layer);
  // How to reach a machine is a fact about the machine, so node entities live
  // in its global brain by default (see meshVaultRoot); an explicit layer flag
  // still selects a brain for anyone who wants per-project records.
  const vaultRoot = layer === 'auto' ? meshVaultRoot() : path.join(brainDir, 'memory-vault');
  const command = args.shift();

  // `--help` after a subcommand must never EXECUTE that subcommand. Only the
  // bare `mesh --help` was handled, so `mesh preauthkey --help` fell straight
  // into the preauthkey branch and MINTED A LIVE ENROLLMENT KEY for someone who
  // had asked for usage text — a credential issued by a help flag.
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    return;
  }

  try {
    // Each command runs in a fresh process, where nothing has been read from the
    // mesh client yet. Without this, every node looked offline and this machine
    // looked like a stranger to itself.
    if (LIVE_STATUS_COMMANDS.has(command)) await ensureMeshStatus();

    if (command === 'status') {
      const info = await describeHeadscaleAvailability(brainDir);
      console.log(JSON.stringify(info, null, 2));
      return;
    }

    if (command === 'doctor' || command === 'diagnostics') {
      const enriched = listEnrichedMeshNodes(vaultRoot);
      const isJson = args.includes('--json');
      if (!isJson) console.log('\n🩺 Total Recall — Mesh Diagnostics & Compute Capability Audit\n');

      const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
      const pad = (s, l) => String(s || '') + ' '.repeat(Math.max(0, l - stripAnsi(s).length));
      const probeNodes = enriched.filter(n => n.ip);

      const probe = async (node) => {
        const resolved = resolveNodeAccess(node);
        const nodeInfo = {
          hostname: node.hostname,
          ip: node.ip,
          self: !!node.self,
          online: !!node.online,
          sshConfigured: resolved.complete,
          sshTarget: resolved.target,
          runtimes: [],
          harnesses: [],
          reachable: false,
          error: null
        };
        nodeInfo.tested_runtimes = ['ollama', 'docker', 'node', 'git'];
        nodeInfo.tested_harnesses = ['agy', 'claude', 'codex'];

        if (node.self) {
          try {
            const { detectHarnesses } = await import('../core/meta-harness.mjs');
            const detected = detectHarnesses();
            nodeInfo.harnesses = detected.filter(h => h.available).map(h => h.id);
            nodeInfo.tested_harnesses = detected.map(h => h.id);
          } catch { nodeInfo.tested_harnesses = []; }
          nodeInfo.runtimes = nodeInfo.tested_runtimes.filter(tool => spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'mesh-probe', tool], { encoding: 'utf8', timeout: 3000 }).status === 0);
          nodeInfo.reachable = true;
        } else if (resolved.complete) {
          try {
            const probeCmd = 'echo "agy=$(which agy 2>/dev/null) claude=$(which claude 2>/dev/null) codex=$(which codex 2>/dev/null) ollama=$(which ollama 2>/dev/null) docker=$(which docker 2>/dev/null) node=$(which node 2>/dev/null) git=$(which git 2>/dev/null)"';
            const { execMeshCommand } = await import('../core/mesh.mjs');
            // Cloud peers routinely need several seconds; a 4 s budget reported
            // reachable machines as down.
            const res = await execMeshCommand(node.hostname, probeCmd, { vaultRoot, timeoutMs: 15000 });
            nodeInfo.reachable = res.success;
            if (res.success) {
              const parts = res.stdout.split(/\s+/);
              for (const part of parts) {
                const [k, v] = part.split('=');
                if (v && v.trim()) {
                  if (nodeInfo.tested_harnesses.includes(k)) {
                    nodeInfo.harnesses.push(k);
                  } else {
                    nodeInfo.runtimes.push(k);
                  }
                }
              }
            } else {
              nodeInfo.error = res.stderr || 'Probe failed';
            }
          } catch (err) {
            nodeInfo.reachable = false;
            nodeInfo.error = err.message;
          }
        } else {
          nodeInfo.reachable = false;
          nodeInfo.error = 'No recorded SSH login';
        }

        return nodeInfo;
      };
      // Probed one after another, each peer's 15 s budget added to the next, so
      // two slow peers outlasted the runner's limit for the whole command.
      const results = await Promise.all(probeNodes.map(probe));

      if (isJson) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }

      console.log('┌──────────────────────────────────────────┬────────────────┬──────────────────┬──────────────────┬──────────────────────────────────────┬──────────────────────────┐');
      console.log(`│ ${pad('Node', 40)} │ ${pad('Mesh IP', 14)} │ ${pad('Role', 16)} │ ${pad('Mesh SSH', 16)} │ ${pad('Harnesses', 36)} │ ${pad('Runtimes', 24)} │`);
      console.log('├──────────────────────────────────────────┼────────────────┼──────────────────┼──────────────────┼──────────────────────────────────────┼──────────────────────────┤');

      for (const r of results) {
        const roleStr = r.self ? '\x1b[36mLocal (Self)\x1b[0m' : (r.online ? '\x1b[32mOnline Peer\x1b[0m' : '\x1b[90mOffline\x1b[0m');
        const sshStr = r.self ? '—' : (r.reachable ? '\x1b[32mReachable ✅\x1b[0m' : '\x1b[31mUnreachable ❌\x1b[0m');
        const hStr = r.harnesses.length ? r.harnesses.join(', ') : '—';
        const runStr = r.runtimes.length ? r.runtimes.join(', ') : '—';
        console.log(`│ ${pad(r.hostname, 40)} │ ${pad(r.ip, 14)} │ ${pad(roleStr, 16)} │ ${pad(sshStr, 16)} │ ${pad(hStr, 36)} │ ${pad(runStr, 24)} │`);
      }
      console.log('└──────────────────────────────────────────┴────────────────┴──────────────────┴──────────────────┴──────────────────────────────────────┴──────────────────────────┘\n');
      for (const r of results.filter((x) => !x.self && !x.reachable)) {
        console.log(`  ${String(r.hostname).split('.')[0].padEnd(20)} ${explainUnreachable(r)}`);
      }
      if (results.some((x) => !x.self && !x.reachable)) console.log('');
      return;
    }

    if (command === 'nodes') {
      // The control server is the authoritative registry, but local discovery
      // plus the vault can already answer "what is on my mesh and how do I
      // reach it". Requiring a credential for that turns a routine listing
      // into a dead end whenever the secrets store is locked.
      let registry = null;
      try {
        const data = await headscaleFetch(
          '/api/v1/node',
          {},
          brainDir,
        );
        registry = data?.nodes || [];
      } catch (err) {
        console.error(`⚠️  Control server unavailable: ${err.message}`);
        console.error('   Falling back to local discovery.\n');
      }

      // Access lives in the vault, not the control server, so the listing is
      // joined against local entities by address.
      const enriched = listEnrichedMeshNodes(vaultRoot);
      const byIp = new Map();
      for (const node of enriched) {
        if (node.ip) byIp.set(String(node.ip), node);
      }

      const rows = registry
        ? registry.map((node) => {
            const addresses = node.ipAddresses || [];
            return {
              id: node.id,
              name: node.name || node.givenName || '-',
              address: addresses[0] || null,
              entity: addresses.map((ip) => byIp.get(String(ip))).find(Boolean) || null,
            };
          })
        : enriched.map((node) => ({
            id: '-',
            name: node.hostname || '-',
            address: node.ip || null,
            entity: node,
          }));

      if (!rows.length) {
        console.log('No nodes found.');
        return;
      }

      let missing = 0;
      for (const row of rows) {
        const resolved = resolveNodeAccess(row.entity || { ip: row.address });
        if (!resolved.complete) missing += 1;
        console.log(
          `  ${String(row.id).padEnd(4)} ` +
            `${String(row.name).padEnd(38)} ` +
            `${String(row.address || '-').padEnd(16)} ` +
            `${formatAccessTarget(resolved)}`,
        );
      }

      if (missing) {
        console.log('');
        console.log(
          `${missing} node(s) have no recorded login account — connecting to one will fail`,
        );
        console.log("as though it were unreachable. Run 'total-recall mesh access import'.");
      }
      return;
    }

    // Connecting should not require the operator to remember, or rediscover,
    // which account a given machine uses.
    if (command === 'ssh') {
      const target = args.shift();
      if (!target) {
        fail('`ssh` requires a node name or address.', 'Run `total-recall mesh nodes`.');
        return;
      }

      let node;
      try {
        node = await resolveMeshNode(target, { vaultRoot, brainDir });
      } catch (err) {
        fail(err.message, 'Run `total-recall mesh nodes` to list them.');
        return;
      }

      if (isSelfNode(node)) {
        fail(
          `"${node.hostname}" is this machine — the mesh never tunnels a node into itself.`,
          'Run the command locally; `mesh ssh`/`mesh exec` address peers.',
        );
        return;
      }

      const resolved = resolveNodeAccess(node);
      if (!resolved.complete) {
        fail(
          `No login account recorded for ${node.hostname}.`,
          `Set one with: total-recall mesh access ${target} --user <login>`,
        );
        return;
      }

      // Run from a terminal, total-recall attaches this command to it (manifest
      // `interactive`), so ssh reads and writes the person's terminal directly.
      const sshArgs = buildSshArgs(resolved, {
        command: args.length ? args.join(' ') : null,
        terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
      });
      const res = spawnSync('ssh', sshArgs, { stdio: 'inherit' });
      process.exitCode = res.status ?? 1;
      return;
    }

    if (command === 'exec') {
      const target = args.shift();
      // Read only where they lead the command: the remote command may take flags
      // of its own with the same names, which must reach it untouched.
      let timeoutMs;
      let detach = false;
      while (args[0] === '--timeout' || args[0] === '--detach') {
        if (args[0] === '--detach') {
          detach = true;
          args.shift();
          continue;
        }
        const seconds = Number(args[1]);
        if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_EXEC_TIMEOUT_SECONDS) {
          fail(`\`--timeout\` takes whole seconds from 1 to ${MAX_EXEC_TIMEOUT_SECONDS}.`, 'Example: total-recall mesh exec build-box --timeout 300 make');
          return;
        }
        timeoutMs = seconds * 1000;
        args.splice(0, 2);
      }
      if (!target || !args.length) {
        fail('`exec` requires a node name and a command.', 'Example: total-recall mesh exec build-box uptime');
        return;
      }
      if (detach && timeoutMs) {
        fail('`--timeout` bounds a command that runs to completion; a `--detach` job runs until it ends.', `Follow it with: total-recall mesh job ${target} <id> --wait <seconds>`);
        return;
      }
      const jsonMode = args.includes('--json');
      const filteredArgs = args.filter((a) => a !== '--json');
      const cmd = remoteCommandLine(filteredArgs);

      if (detach) {
        try {
          const { startMeshJob } = await import('../core/mesh.mjs');
          const job = await startMeshJob(target, cmd, { vaultRoot, brainDir });
          if (jsonMode) {
            console.log(JSON.stringify(job, null, 2));
          } else {
            console.log(job.job);
            console.error(`Started on ${job.hostname}; output goes to ${job.log}.`);
            console.error(`Follow it with: total-recall mesh job ${target} ${job.job} --wait 300`);
          }
        } catch (err) {
          fail(`Could not start the job: ${err.message}`);
        }
        return;
      }

      try {
        const { execMeshCommand } = await import('../core/mesh.mjs');
        const res = await execMeshCommand(target, cmd, { vaultRoot, brainDir, ...(timeoutMs ? { timeoutMs } : {}) });
        if (jsonMode) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          if (res.stdout) console.log(res.stdout);
          if (res.stderr) console.error(res.stderr);
        }
        process.exitCode = res.exitCode;
      } catch (err) {
        fail(`Execution failed: ${err.message}`);
      }
      return;
    }


    // A job started with `exec --detach`. Exits with the job's own code once it
    // is done, and 75 (EX_TEMPFAIL) while it still runs.
    if (command === 'job') {
      const [target, id] = args;
      if (!target || !id || target.startsWith('-') || id.startsWith('-')) {
        fail('`job` requires a node and a job id.', 'Example: total-recall mesh job build-box 20261129174500-1a2b3c4d --wait 300');
        return;
      }
      const readNumber = (flag, max) => {
        const at = args.indexOf(flag);
        if (at === -1) return undefined;
        const value = Number(args[at + 1]);
        if (!Number.isInteger(value) || value < 1 || value > max) {
          fail(`\`${flag}\` takes a whole number from 1 to ${max}.`);
          return null;
        }
        return value;
      };
      const waitSeconds = readNumber('--wait', MAX_JOB_WAIT_SECONDS);
      const tail = readNumber('--tail', 2000);
      if (waitSeconds === null || tail === null) return;
      try {
        const { readMeshJob } = await import('../core/mesh.mjs');
        const job = await readMeshJob(target, id, { vaultRoot, brainDir, waitSeconds, tail, remove: args.includes('--remove') });
        if (args.includes('--json')) {
          console.log(JSON.stringify(job, null, 2));
        } else {
          console.log(job.state === 'done' ? `${job.job}: done, exit ${job.exit_code}` : `${job.job}: running`);
          if (job.log_tail) console.log(job.log_tail);
        }
        process.exitCode = job.state === 'done' ? job.exit_code : 75;
      } catch (err) {
        fail(err.message);
      }
      return;
    }

    if (command === 'access') {
      const target = args.shift();
      if(target==='verify'){
        const {verifyMeshAccess}=await import('../core/mesh-access-verify.mjs');
        const report=await verifyMeshAccess({allPairs:args.includes('--all-pairs')});
        console.log(JSON.stringify(report,null,2));if(!report.ok)process.exitCode=1;return;
      }
      if (!target) {
        fail('`access` requires a node name, or `import`.');
        return;
      }

      if (target === 'discover') {
        const { discoverNodeAccess } = await import('../core/mesh-discover.mjs');
        const wanted = args.find((a) => !a.startsWith('-'));
        let targets;
        if (wanted) {
          try {
            targets = [await resolveMeshNode(wanted, { vaultRoot, brainDir })];
          } catch (err) {
            fail(err.message, 'Run `total-recall mesh nodes` to list them.');
            return;
          }
        } else {
          targets = listEnrichedMeshNodes(vaultRoot).filter(
            (n) => !n.self && n.ip && n.online !== false && !n.access?.verified_at,
          );
        }
        if (!targets.length) {
          console.log('Every online node already has a verified login.');
          return;
        }
        let missing = 0;
        for (const node of targets) {
          const result = await discoverNodeAccess(node, { vaultRoot });
          const name = String(node.hostname).padEnd(38);
          if (result.found) {
            const key = result.access.identity_file ? ` (key ${result.access.identity_file})` : '';
            console.log(`  ✅ ${name} ${result.access.ssh_user}${key}`);
          } else {
            missing += 1;
            console.log(`  ❌ ${name} ${describeDiscoveryFailure(result, node)}`);
          }
        }
        if (missing) process.exitCode = 1;
        return;
      }

      if (target === 'sync') {
        const { syncAccessFromPeers } = await import('../core/mesh-access-sync.mjs');
        const { peers, learned } = await syncAccessFromPeers({ vaultRoot });
        for (const peer of peers) {
          const state = peer.read ? `read ${peer.documents} node record(s)` : `skipped: ${peer.reason}`;
          console.log(`  ${String(peer.hostname).padEnd(38)} ${state}`);
        }
        console.log('');
        if (!learned.length) {
          console.log('Nothing new: every login a reachable peer knows is already recorded here.');
          return;
        }
        for (const item of learned) {
          console.log(
            `  ${item.written ? '✅' : '⚠️ '} ${String(item.hostname).padEnd(38)} ${item.access.ssh_user}` +
              `   (from ${String(item.from).split('.')[0]})`,
          );
        }
        if (learned.some((item) => !item.written)) process.exitCode = 1;
        return;
      }

      if (target === 'import') {
        const nodes = listEnrichedMeshNodes(vaultRoot);
        const proposals = proposeAccessFromSshConfig(nodes, readSshConfig());
        if (!proposals.length) {
          console.log('No new access could be inferred from ~/.ssh/config.');
          return;
        }

        const apply = args.includes('--apply');
        let saved = 0;
        let failed = 0;
        for (const proposal of proposals) {
          console.log(
            `  ${String(proposal.hostname).padEnd(24)} ${proposal.access.ssh_user}` +
              `   (from Host ${proposal.matched_host})`,
          );
          if (apply) {
            const result = await setMeshNodeAccess(proposal.hostname, proposal.access, { vaultRoot });
            if (result.written) {
              saved += 1;
            } else {
              failed += 1;
              console.error(`   ⚠️  could not save: ${result.reason || 'write failed'}`);
            }
          }
        }

        console.log('');
        if (!apply) {
          console.log('Re-run with --apply to record these on the node entities.');
          return;
        }
        // Reporting a flat total here regardless of outcome is how a failed
        // write got announced as a success.
        console.log(`Recorded access for ${saved} of ${proposals.length} node(s).`);
        if (failed) {
          fail(`${failed} node(s) could not be saved.`);
        }
        return;
      }

      const readOption = (flag) => {
        const index = args.indexOf(flag);
        return index === -1 ? null : args[index + 1] || null;
      };
      const user = readOption('--user');
      const port = readOption('--port');
      const host = readOption('--host');
      const identity = readOption('--identity');

      if (!user && !port && !host && !identity) {
        let node;
        try {
          node = await resolveMeshNode(target, { vaultRoot, brainDir });
        } catch (err) {
          fail(err.message, 'Run `total-recall mesh nodes` to list them.');
          return;
        }
        console.log(JSON.stringify(resolveNodeAccess(node), null, 2));
        return;
      }

      const patch = { source: 'manual' };
      if (user) patch.ssh_user = user;
      if (port) patch.ssh_port = Number.parseInt(port, 10);
      if (host) patch.ssh_host = host;
      if (identity) patch.identity_file = identity;

      const result = await setMeshNodeAccess(target, patch, { vaultRoot, brainDir });
      if (!result.written) {
        const unresolved = result.reason === 'node-not-found' || result.reason === 'node-ambiguous';
        fail(
          unresolved ? result.error : `Could not record access for "${target}".`,
          unresolved ? 'Run `total-recall mesh nodes` to see known nodes.' : 'The vault write was rejected.',
        );
        return;
      }
      console.log(`✅ Access recorded for ${target} (${result.path}).`);
      return;
    }

    // Enrolling a node otherwise means an interactive browser login against the
    // control server. A pre-auth key makes `tailscale up` a single
    // copy-pasteable command, which matters most on a machine you are standing
    // in front of precisely because you cannot reach it yet.
    if (command === 'preauthkey') {
      if (args.includes('--json') || !process.stdout.isTTY) {
        fail('Enrollment keys can only be issued to an interactive terminal.', undefined, args.includes('--json'));
        return;
      }
      const reusable = args.includes('--reusable');
      const ephemeral = args.includes('--ephemeral');
      const { key, expiration } = await createHeadscalePreAuthKey(
        { reusable, ephemeral },
        brainDir,
      );
      console.log(key);
      console.error(`(expires ${expiration}${reusable ? ', reusable' : ', single-use'})`);
      return;
    }

    if (command === 'leader-pin') {
      const json = args.includes('--json');
      const [ip, flag, port, ...extra] = args.filter(arg => arg !== '--json');
      if (!ip || ip.startsWith('-') || (flag !== undefined && (flag !== '--port' || !port)) || extra.length) {
        fail('Usage: total-recall mesh leader-pin <mesh-ip> [--port <leader server port>]', undefined, json);
        return;
      }
      const { setLeaderPin } = await import('../core/leader-election.mjs');
      try {
        const pinned = setLeaderPin({ ip, port });
        if (json) console.log(JSON.stringify({ ok: true, leaderIp: pinned.leaderIp, leaderPort: pinned.leaderPort ?? null }));
        else console.log(`Leader pinned to ${pinned.leaderIp}${pinned.leaderPort ? `:${pinned.leaderPort}` : ''} in ${pinned.file}`);
      } catch (error) {
        fail(error.message, undefined, json);
      }
      return;
    }

    if (command === 'leader') {
      if (args.some(arg => arg !== '--json')) {
        fail('Leader status accepts only --json. To change the pin, use mesh leader-pin.', undefined, args.includes('--json'));
        return;
      }
      const { getLeaderInfo, isLeader } = await import('../core/leader-election.mjs');
      const leaderInfo = await getLeaderInfo();
      const thisIsLeader = await isLeader();
      if (args.includes('--json')) {
        console.log(JSON.stringify({ leader: leaderInfo, is_current_node_leader: thisIsLeader }, null, 2));
        return;
      }
      if (!leaderInfo) {
        console.log('No leader elected (no mesh nodes online).');
        return;
      }
      console.log(`👑 Current Cluster Leader: ${leaderInfo.hostname} (${leaderInfo.ip}${leaderInfo.port ? `:${leaderInfo.port}` : ''})`);
      console.log(`   Strategy: ${leaderInfo.strategy}`);
      console.log(`   Local node: ${thisIsLeader ? 'LEADER (this node runs cluster workloads)' : 'FOLLOWER'}`);
      return;
    }

    if (command === 'ping' || command === 'latency') {
      const target = args.find((a) => !a.startsWith('-'));
      const isJson = args.includes('--json');
      const { getMeshPeers } = await import('../core/mesh.mjs');
      const { throttledFetch } = await import('../core/throttled-fetch.mjs');

      const port = Number(process.env.TR_SERVER_PORT || process.env.PORT || 3000);

      if (target) {
        let node;
        try {
          node = await resolveMeshNode(target, { vaultRoot, brainDir });
        } catch (err) {
          fail(err.message, 'Run `total-recall mesh nodes` to list them.');
          return;
        }
        if (isSelfNode(node)) {
          if (isJson) {
            console.log(JSON.stringify({ node: node.hostname, ip: node.ip, latency_ms: 0, self: true, reachable: true }, null, 2));
          } else {
            console.log(`📍 ${node.hostname} (${node.ip}) is this local node (0 ms).`);
          }
          return;
        }
        if (!node.ip || !node.online) {
          if (isJson) {
            console.log(JSON.stringify({ node: node.hostname, ip: node.ip, latency_ms: null, reachable: false, status: 'offline' }, null, 2));
          } else {
            console.log(`⚠️  ${node.hostname} (${node.ip || 'no IP'}) is offline.`);
          }
          return;
        }

        const start = Date.now();
        try {
          const res = await throttledFetch(`http://${node.ip}:${port}/health`, {}, 5000);
          const ms = Date.now() - start;
          const ok = res.ok || res.status === 200;
          if (isJson) {
            console.log(JSON.stringify({ node: node.hostname, ip: node.ip, latency_ms: ok ? ms : null, reachable: ok, status: res.status }, null, 2));
          } else {
            console.log(`✅ ${node.hostname} (${node.ip}): ${ms} ms (status: ${res.status})`);
          }
        } catch (err) {
          const { spawnSync } = await import('node:child_process');
          const pingResult = spawnSync('ping', ['-c', '1', '-W', '2', node.ip], { encoding: 'utf8', timeout: 3000 });
          const ms = Date.now() - start;
          if (pingResult.status === 0) {
            if (isJson) {
              console.log(JSON.stringify({ node: node.hostname, ip: node.ip, latency_ms: ms, reachable: true, method: 'icmp' }, null, 2));
            } else {
              console.log(`✅ ${node.hostname} (${node.ip}): ${ms} ms (ICMP)`);
            }
          } else {
            if (isJson) {
              console.log(JSON.stringify({ node: node.hostname, ip: node.ip, latency_ms: null, reachable: false, error: err.message }, null, 2));
            } else {
              console.log(`❌ ${node.hostname} (${node.ip}): unreachable (${err.message})`);
            }
          }
        }
        return;
      }

      const peers = getMeshPeers({ includeSelf: true });
      const results = [];
      for (const peer of peers) {
        if (peer.self) {
          results.push({ hostname: peer.hostname, ip: peer.ip, latency_ms: 0, status: 'self' });
          continue;
        }
        if (!peer.ip || !peer.online) {
          results.push({ hostname: peer.hostname, ip: peer.ip, latency_ms: null, status: 'offline' });
          continue;
        }
        const start = Date.now();
        try {
          const res = await throttledFetch(`http://${peer.ip}:${port}/health`, {}, 4000);
          const ms = Date.now() - start;
          const ok = res.ok || res.status === 200;
          results.push({ hostname: peer.hostname, ip: peer.ip, latency_ms: ok ? ms : null, status: ok ? 'online' : 'error' });
        } catch {
          const { spawnSync } = await import('node:child_process');
          const pingResult = spawnSync('ping', ['-c', '1', '-W', '2', peer.ip], { encoding: 'utf8', timeout: 2000 });
          const ms = Date.now() - start;
          results.push({ hostname: peer.hostname, ip: peer.ip, latency_ms: pingResult.status === 0 ? ms : null, status: pingResult.status === 0 ? 'icmp' : 'unreachable' });
        }
      }

      if (isJson) {
        console.log(JSON.stringify(results, null, 2));
        return;
      }

      console.log('┌──────────────────────────────────────────┬────────────────┬──────────────┬──────────────┐');
      console.log('│ Node                                     │ Mesh IP        │ Latency      │ Status       │');
      console.log('├──────────────────────────────────────────┼────────────────┼──────────────┼──────────────┤');
      for (const r of results) {
        const lat = r.latency_ms != null ? `${r.latency_ms} ms` : '—';
        console.log(`│ ${String(r.hostname || '').padEnd(40)} │ ${String(r.ip || '-').padEnd(14)} │ ${lat.padEnd(12)} │ ${r.status.padEnd(12)} │`);
      }
      console.log('└──────────────────────────────────────────┴────────────────┴──────────────┴──────────────┘');
      return;
    }

    if (command === 'enroll') {
      const { getEnrollmentStatus, enrollThisNode } = await import('../core/mesh-enroll.mjs');
      if (args.includes('--status')) {
        const status = await getEnrollmentStatus({ brainDir });
        console.log(JSON.stringify(status, null, 2));
        return;
      }

      const readOption = (flag) => {
        const index = args.indexOf(flag);
        return index === -1 ? null : args[index + 1] || null;
      };
      const server = readOption('--server');
      const user = readOption('--user');
      const force = args.includes('--force');

      console.log('Initiating mesh enrollment...');
      const result = await enrollThisNode({
        brainDir,
        loginServer: server,
        user,
        force,
      });

      if (args.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      if (result.ok) {
        if (result.reason === 'already-enrolled') {
          console.log(`✅ Already enrolled on mesh (${result.state}). Use --force to re-enroll.`);
        } else {
          console.log(`✅ Successfully enrolled on mesh (${result.state}).`);
        }
      } else if (result.interactiveUrl) {
        console.log(`⚠️  Interactive authorization required.`);
        console.log(`   Open this URL in your browser to approve:`);
        console.log(`   ${result.interactiveUrl}`);
      } else {
        fail(result.reason || 'Enrollment failed', result.hint);
      }
      return;
    }

    if (command !== 'policy') {
      fail(`Unknown mesh command: ${command}`, 'Run `total-recall mesh --help`.');
      return;
    }

    const sub = args.shift();

    if (sub === 'get') {
      let current;
      try {
        current = await getHeadscalePolicy(brainDir);
      } catch (err) {
        if (reportPolicyModeError(err)) return;
        throw err;
      }
      if (args.includes('--json')) {
        console.log(JSON.stringify({ configured: current.configured, policy: current.policy, updatedAt: current.updatedAt || null }));
        return;
      }
      if (!current.configured) {
        console.log('No policy is set on the control server.');
        console.log('Run `total-recall mesh policy init-ssh` to enable Tailscale SSH.');
        return;
      }
      console.log(current.policy);
      return;
    }

    if (sub === 'set') {
      const fileIndex = args.indexOf('--file');
      if (fileIndex === -1 || !args[fileIndex + 1]) {
        fail('`policy set` requires --file <path> (or --file - for stdin).');
        return;
      }
      const source = args[fileIndex + 1];
      const body =
        source === '-'
          ? fs.readFileSync(0, 'utf8')
          : fs.readFileSync(source, 'utf8');
      if (!body.trim()) {
        fail('Refusing to write an empty policy.');
        return;
      }
      try {
        await setHeadscalePolicy(body, brainDir);
      } catch (err) {
        if (reportPolicyModeError(err)) return;
        throw err;
      }
      console.log('✅ Policy updated.');
      return;
    }

    if (sub === 'init-ssh') {
      const allowRoot = args.includes('--allow-root');
      const policy = buildMeshSshPolicy({ allowRoot });

      if (args.includes('--dry-run')) {
        console.log(JSON.stringify(policy, null, 2));
        return;
      }

      // Never silently clobber a policy someone deliberately wrote.
      let existing;
      try {
        existing = await getHeadscalePolicy(brainDir);
      } catch (err) {
        if (reportPolicyModeError(err)) return;
        throw err;
      }
      if (existing.configured && !args.includes('--force')) {
        fail(
          'A policy already exists on the control server.',
          'Review it with `mesh policy get`, then re-run with --force to replace it.',
        );
        return;
      }

      try {
        await setHeadscalePolicy(policy, brainDir);
      } catch (err) {
        if (reportPolicyModeError(err)) return;
        throw err;
      }

      console.log('✅ Mesh SSH policy applied.');
      if (allowRoot) console.log('⚠️  root SSH is permitted by this policy.');
      console.log('');
      console.log('Each node must now advertise SSH to accept mesh-authorised sessions:');
      console.log('  tailscale up --ssh   (re-run with the existing flags on that node)');
      return;
    }

    fail(`Unknown policy command: ${sub ?? '(none)'}`, 'Run `total-recall mesh --help`.');
  } catch (err) {
    fail(err.message, err.detail ? String(err.detail).slice(0, 200) : undefined);
  }
}
