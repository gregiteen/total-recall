import os from 'node:os';
import { hostModule, readPeerMetaHarness } from './executor.mjs';
import { documentationStatus, ensureDocumentation, maintainDocumentation, readDocumentation, refreshDocumentation, searchDocumentation } from './documentation.mjs';
import { runProcess } from './worker.mjs';

const localCommands = {
  'docs-status': documentationStatus,
  'docs-ensure': ensureDocumentation,
  'docs-refresh': refreshDocumentation,
  'docs-search': searchDocumentation,
  'docs-read': readDocumentation,
  maintenance: maintainDocumentation,
};

async function localMeshIdentity(load) {
  // A peer's SSH session on the documentation owner does not have the owner's
  // interactive Keychain. Public-cache reads only need the local mesh identity.
  const { loadPluginModule } = await load('plugin-runtime');
  const { resolveTailscaleBinary, STATUS_TIMEOUT_MS } = await loadPluginModule('mesh', 'tailscale-cli', { projectRoot: os.homedir() });
  const result = await runProcess(resolveTailscaleBinary(), ['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
  if (result.exitCode !== 0) return null;
  const own = JSON.parse(result.stdout)?.Self;
  return own ? { hostname: String(own.DNSName || own.HostName || '').replace(/\.$/, ''), ips: own.TailscaleIPs || [] } : null;
}

async function documentationAuthority(load, localIdentity, authorityOnly) {
  if (!process.env.TR_PACKAGE_ROOT) return null;
  const [{ getPlugin }, { readPluginRecord }] = await Promise.all([load('plugin-loader'), load('plugin-store')]);
  const plugin = getPlugin('meta-harness', os.homedir()) || getPlugin('cli-agents', os.homedir());
  const record = plugin?.valid ? readPluginRecord(plugin) : null;
  const selected = (record?.task_nodes ?? record?.frontmatter?.task_nodes)?.maintenance;
  if (!selected) return null;
  const self = await localIdentity(load);
  if (self?.hostname === selected || self?.ips?.includes(selected)) return { node: { ...self, self: true } };
  if (authorityOnly) throw new Error(`This node cannot verify itself as the documentation authority ${selected}`);
  const mesh = await load('mesh');
  const node = mesh.findMeshNode(selected);
  if (!node) throw new Error(`The configured documentation authority ${selected} is not recorded in the mesh`);
  return { mesh, node };
}

export async function runDocumentationCommand(operation, options = {}, { load = hostModule, localIdentity = localMeshIdentity, peer = readPeerMetaHarness, commands = localCommands, authorityOnly = process.env.TR_METAHARNESS_DOCS_AUTHORITY_ONLY === '1' } = {}) {
  const authority = await documentationAuthority(load, localIdentity, authorityOnly);
  if (!authority) {
    if (authorityOnly) throw new Error('The destination has no configured documentation authority');
    return commands[operation](options);
  }
  const { node, mesh } = authority;
  const sourceNode = node.hostname || node.ip;
  if (node.self) return { ...await commands[operation](options), sourceNode };
  const command = operation === 'maintenance' ? 'docs-ensure' : operation;
  const args = [command];
  for (const key of ['agent', 'url', 'query']) if (options[key] !== undefined) args.push(`--${key}`, options[key]);
  const refreshing = command === 'docs-refresh' || command === 'docs-ensure';
  const output = await peer(node, args, { mesh, timeoutMs: refreshing ? 90_000 : 30_000, env: ['TR_METAHARNESS_DOCS_AUTHORITY_ONLY=1'] });
  return { ...output, sourceNode, remote: true };
}
