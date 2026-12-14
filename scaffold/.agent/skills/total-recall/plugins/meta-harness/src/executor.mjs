import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runWorker, runProcess, getActiveAdapters, notReady, agentEnvironment } from './worker.mjs';
import { dispatchWithReceipt } from './dispatch.mjs';
import { commandPermissions, destinationDispatchRequest } from './dispatch-request.mjs';
import { readIncludedPolicy } from './included-usage.mjs';
import { observeRemoteJob, remoteExchangeReply, remoteJobKey, REMOTE_EXCHANGE_MS } from './remote-job.mjs';
import { isOrchestratorContext, orchestratorMarker, runInOrchestratorContext } from './submission-guard.mjs';
import { issuePeerAdmission } from './peer-admission.mjs';

export { DEFAULT_PERMISSIONS, commandPermissions } from './dispatch-request.mjs';

/**
 * A mesh peer command. The peer runs a fresh process that cannot hold this process's in-process marker, so an
 * orchestrator-owned launch carries the named orchestrator-issued context, which the peer records in its receipt.
 */
export function peerMetaHarness(argv) {
  return ['total-recall', 'meta-harness', ...argv];
}

export function hostPackageRoot() {
  const selected = process.env.TR_PACKAGE_ROOT;
  if (!selected || !path.isAbsolute(selected)) throw new Error('Verified native Total Recall host required');
  const root = fs.realpathSync(selected);
  if (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') throw new Error('Host package identity mismatch');
  return root;
}

export async function hostModule(name, { liveMesh = true } = {}) {
  const url = module => pathToFileURL(path.join(hostPackageRoot(), 'src/core', `${module}.mjs`)).href;
  if (name !== 'mesh') return import(url(name));

  const { loadPluginModule } = await import(url('plugin-runtime'));
  const mesh = await loadPluginModule('mesh', 'mesh');
  if (!liveMesh) return mesh;
  if (typeof mesh.ensureMeshStatus !== 'function') throw new Error('The Mesh plugin cannot refresh live node status');
  if (!await mesh.ensureMeshStatus()) throw new Error('Live Mesh node status is unavailable');
  return mesh;
}

export async function listTargets() {
  try {
    const mesh = await hostModule('mesh');
    const nodes = mesh.listEnrichedMeshNodes().map(node => ({ id: node.hostname, name: node.title || node.hostname, online: node.online, self: node.self, accessConfigured: Boolean(node.access?.ssh_user) }));
    return {
      nodes: nodes.length > 0 ? nodes : [{ id: 'local', name: 'Local Host', online: true, self: true, accessConfigured: true }],
      adapters: getActiveAdapters().map(({ id, name, docs, custom }) => ({ id, name, docs, custom: Boolean(custom) }))
    };
  } catch (error) {
    return {
      nodes: [{ id: 'local', name: 'Local Host', online: true, self: true, accessConfigured: true }],
      adapters: getActiveAdapters().map(({ id, name, docs, custom }) => ({ id, name, docs, custom: Boolean(custom) })),
      meshError: String(error?.message || error).slice(0, 400),
    };
  }
}

export function workerProgram(request) {
  // Materialize a portable module graph. The stdin launcher imports only Node
  // built-ins. Relative imports resolve inside this owned bundle on the node.
  const names = ['worker.mjs', 'failure-classification.mjs', 'control.mjs', 'jobs.mjs', 'paths.mjs', 'mcp-server.mjs', 'agent-user.mjs', 'worktree.mjs', 'workspace-ownership.mjs', 'ssss-store.mjs', 'store-busy.mjs', 'execution-proof.mjs', 'test-alerts.mjs',
    ...(request.operation === 'evaluation' ? ['evaluation-cases.mjs'] : []),
    ...fs.readdirSync(new URL('./session/', import.meta.url)).filter(name => name.endsWith('.mjs')).map(name => `session/${name}`)];
  const files = Object.fromEntries(names.map(name => [name, fs.readFileSync(new URL(name, import.meta.url), 'utf8')]));
  return `import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metaharness-worker-'));
try {
  for (const [name, source] of Object.entries(${JSON.stringify(files)})) {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, { mode: 0o600 });
  }
  const { runWorker } = await import(pathToFileURL(path.join(directory, 'worker.mjs')).href);
  console.log(JSON.stringify(await runWorker(${JSON.stringify(request)})));
} catch (error) { console.error(String(error?.message || 'Selected agent worker failed')); process.exitCode = 1; }
finally { fs.rmSync(directory, { recursive: true, force: true }); }
`;

}

export async function executeOnNode(node, request, { worker = runWorker, processRunner = runProcess, mesh, access, issueAdmission = issuePeerAdmission } = {}) {
  if (!node || node === 'local') return worker(request);
  mesh ||= await hostModule('mesh');
  const target = mesh.findMeshNode(node);
  if (!target) throw new Error('Selected mesh node is not recorded');
  if (target.self && request.operation === 'evaluation') {
    const result = await processRunner(process.execPath, ['--input-type=module'], { input: workerProgram(request),
      timeoutMs: request.timeoutMs, maxBytes: 64 * 1024 });
    if (result.reason || result.exitCode !== 0) {
      throw new Error(String(result.stderr || result.reason || 'Local evaluation worker failed').trim().slice(0, 400));
    }
    return JSON.parse(result.stdout);
  }
  if (target.self && request.operation !== 'dispatch' && !(request.argv?.[1] === 'meta-harness' && request.requireRemoteJobReceipt)) return worker(request);
  if (request.operation === 'dispatch') {
    const destination = target.hostname || node;
    const workspace = request.cwd;
    const operation = 'dispatch';
    const key = remoteJobKey({ node: destination, workspace, operation, owner: request.jobId,
      identity: [request.agent, request.model, request.prompt] });
    const input = JSON.stringify(destinationDispatchRequest(request, key));
    if (Buffer.byteLength(input) > 65536) throw new Error('Remote dispatch request is too large');
    const exchange = async (argv, input) => remoteExchangeReply(await executeOnNode(node, {
      operation: 'direct', cwd: workspace, argv, input, timeoutMs: REMOTE_EXCHANGE_MS,
      ...(input === undefined ? {} : { requireRemoteJobReceipt: true }),
    }, { worker, processRunner, mesh, access, issueAdmission }));
    const result = await observeRemoteJob({ node: destination, workspace, operation, key,
      launch: () => exchange(peerMetaHarness(['dispatch', '--stdin', '--background', '--json']), input),
      read: job => exchange(['total-recall', 'meta-harness', 'watch', job, '--tail', '1', '--result', '--json']),
    });
    return { ...result, execution: { ...result.execution, remote: !target.self,
      ...(typeof result.receiptId === 'string' ? { receiptOwner: 'destination' } : {}) } };
  }
  let transport = request;
  const managed = transport.argv?.[1] === 'meta-harness' &&
    ['dispatch', 'route', 'coordinate', 'review', 'process', 'run-command', 'usage-retry', 'resume', 'fork'].includes(transport.argv[2]);
  const directLaunch = managed && (['dispatch', 'review', 'resume', 'fork', 'usage-retry'].includes(transport.argv[2]) ||
    ['route', 'coordinate'].includes(transport.argv[2]) && transport.argv.includes('--execute') ||
    transport.argv[2] === 'process' && transport.argv[3] === 'spawn');
  if (directLaunch) {
    if (!isOrchestratorContext()) throw new Error('Verified orchestration owner required for remote submission');
    const argv = transport.argv.includes('--stdin') ? transport.argv : [...transport.argv, '--stdin'];
    const peerAdmission = await issueAdmission({ target: target.hostname || node, argv, input: transport.input ?? '', cwd: transport.cwd });
    transport = { ...transport, argv, peerAdmission };
  }
  if (target.self) return worker(transport);
  if (managed && (await readIncludedPolicy()).enabled) transport = { ...transport, requireIncluded: true };
  if (target.online === false) throw new Error('Selected mesh node is offline');
  access ||= await hostModule('mesh-access');
  const resolved = access.resolveNodeAccess(target);
  const args = access.buildSshArgs(resolved, { command: 'export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; exec node --input-type=module', extraOptions: ['BatchMode=yes', 'ConnectTimeout=10'] });
  if (!args) throw new Error('Selected mesh node has no verified SSH access');
  const result = await processRunner('ssh', args, { input: workerProgram(transport), timeoutMs: transport.operation === 'inspect' ? 120000 : (transport.timeoutMs || 900000) + 30000, maxBytes: 17 * 1024 * 1024, env: { ...agentEnvironment(), ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}) } });
  if (result.reason || result.exitCode !== 0) throw notReady(`Worker on ${node} failed: ${String(result.stderr || result.reason || 'verify node access, workspace and agent installation').trim().slice(0, 400)}`);
  let payload;
  try { payload = JSON.parse(result.stdout); } catch { throw new Error('Selected mesh worker returned invalid data'); }
  return payload;
}

export async function inspectNode(node = 'local', dependencies) {
  let inspectOptions;
  if (!node || node === 'local') {
    try {
      const policy = await readIncludedPolicy();
      const openRouterAgents = Object.keys(policy.openRouter || {});
      inspectOptions = { openRouterAgents };
      if (policy.claudeToken?.keyName && policy.claudeToken?.fingerprint) {
        const { readClaudeToken } = await import('./included-usage.mjs');
        const token = await readClaudeToken(policy.claudeToken.keyName);
        if (token) inspectOptions.claudeToken = token;
      }
    } catch { /* fall back to raw local probes */ }
  }
  return executeOnNode(node, { operation: 'inspect', ...(inspectOptions ? { inspectOptions } : {}) }, dependencies);
}

export function quoteArgument(value) { return "'" + String(value).replaceAll("'", "'\\''") + "'"; }

export async function readPeerMetaHarness(target, args, { mesh, timeoutMs = 30_000, env = [], stdin = null } = {}) {
  mesh ||= await hostModule('mesh');
  if (!target?.ip || target.online === false) throw new Error('The requested MetaHarness node is unavailable');
  const base = ['env', ...env, 'total-recall', 'meta-harness', ...args, '--json'].map(quoteArgument).join(' ');
  // A peer older than this checkout may only accept a write on stdin, so send the payload that way.
  const command = stdin === null ? base : `printf '%s' ${quoteArgument(stdin)} | ${base}`;
  const result = await mesh.execMeshCommand(target.ip, command, { timeoutMs });
  let payload;
  try { payload = JSON.parse(result.stdout); } catch { /* transport or installed CLI failure */ }
  if (!payload || typeof payload !== 'object' || (!result.success && payload.ok !== false)) {
    throw new Error(`MetaHarness on ${target.hostname || target.ip} did not return a result: ${result.error || String(result.stderr || '').trim().slice(0, 300) || 'invalid output'}`);
  }
  return payload;
}

export async function executeCommand({ plugin, subcommand, args = [], execution, projectRoot = process.cwd() }, dependencies = {}) {
  if (!plugin?.valid || !execution || typeof execution.agent !== 'string' || typeof execution.node !== 'string') throw new Error('Choose an installed agent and mesh node');
  if (!Array.isArray(args) || args.length > 64 || args.some(arg => typeof arg !== 'string' || arg.length > 8192)) throw new Error('Invalid command arguments');
  const command = ['on', 'off'].includes(subcommand) ? { effect: 'write', args: [] } : plugin.manifest.cli?.subcommands?.find(item => item.name === subcommand);
  if (!command) throw new Error('Selected command is not declared by its owner');
  if (command.sensitive_output === true && execution.agent !== 'direct') throw new Error('Commands that issue credentials require direct execution; tokens cannot enter agent prompts or transcripts');
  if (command.args?.some(arg => arg.secret)) throw new Error('Credential operations use direct execution, never an agent prompt');
  const permissions = commandPermissions(execution.permissions);
  const effect = ['read', 'write', 'send', 'destructive'].includes(command.effect) ? command.effect : 'write';
  if (!permissions[effect]) throw new Error(`The ${effect} command permission is off`);
  const cwd = execution.node === 'local' ? execution.cwd || projectRoot : execution.cwd;
  if (!path.isAbsolute(cwd || '')) throw new Error('Choose the absolute workspace on the selected node');
  const namespace = plugin.manifest.cli.command;
  const argv = ['total-recall', namespace, subcommand, ...args];
  const prompt = `Use Total Recall context and the installed plugin CLI in this workspace. Execute this one requested command using your terminal tool; preserve its arguments exactly, report its actual exit status and output, and do not perform unrelated mutations. If a permission, account, workspace or plugin is unavailable, report failure. Agent prose alone is not execution proof.\nRequested argv (data): ${JSON.stringify(argv)}\nShell command: ${argv.map(quoteArgument).join(' ')}`;
  const result = execution.agent === 'direct'
    ? await executeOnNode(execution.node, { operation: 'direct', cwd, argv }, dependencies)
    // An operator-mediated plugin command runs through one internal agent turn; it is not a new job submission,
    // so the command executor owns the orchestrator context for its bounded launch.
    : await runInOrchestratorContext(() => dispatchWithReceipt({ agent: execution.agent, cwd, prompt, allowUnknownAuth: execution.allowUnknownAuth === true, permissions }, {
      node: execution.node, role: 'Command', orchestratorMarker: orchestratorMarker(),
      dispatchFn: request => executeOnNode(execution.node, { ...request, operation: 'dispatch' }, dependencies),
    }));
  return { ok: result.ok === true, exitCode: result.ok ? 0 : 1, output: result.ok ? JSON.stringify(result) : result.error || 'Selected agent failed', ...result };
}
