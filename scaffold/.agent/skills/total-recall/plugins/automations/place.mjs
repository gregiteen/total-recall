/**
 * Place a plugin's selected-node scheduled tasks on one mesh node.
 *
 * The placement is `task_nodes[<task command>]` in the plugin's own record, which the scheduler
 * reads (scheduler.mjs: a selected-node task runs only on the node named there). Core's plugin
 * store owns the record; this module validates the request and writes only that one field.
 */
import { coreModule } from './adapters.mjs';

export const DEFAULT_AUTOMATIONS_NODE = 'cloud';

export async function placeTasks(root, { plugin: pluginId, task = null, node = null, off = false }, { load = name => coreModule(root, name), cwd = process.cwd() } = {}) {
  const [loader, store, mesh] = await Promise.all([load('plugin-loader'), load('plugin-store'), load('mesh')]);
  const plugin = loader.getPlugin(pluginId, cwd);
  if (!plugin?.valid) throw new Error(`Plugin ${pluginId} is not installed or not valid here`);
  const selected = (plugin.manifest?.tasks || []).filter(entry => entry.placement === 'selected-node');
  if (!selected.length) throw new Error(`Plugin ${pluginId} declares no selected-node task`);
  const targets = task ? selected.filter(entry => entry.command === task) : selected;
  if (!targets.length) throw new Error(`Plugin ${pluginId} has no selected-node task "${task}"; it has: ${selected.map(entry => entry.command).join(', ')}`);

  let hostname = null;
  if (!off) {
    const targetNode = node || DEFAULT_AUTOMATIONS_NODE;
    const found = targetNode === 'self' ? mesh.getMeshSelf?.() : mesh.findMeshNode(targetNode);
    if (!found?.hostname) throw new Error(targetNode === 'self' ? 'This machine has no mesh hostname; name the node with --node <hostname>' : `Node ${targetNode} is not recorded in the mesh`);
    hostname = found.hostname;
  }

  const record = store.readPluginRecord(plugin) || await store.ensurePluginRecord(plugin);
  const before = { ...(record?.task_nodes || {}) };
  const after = { ...before };
  for (const entry of targets) {
    if (off) delete after[entry.command];
    else after[entry.command] = hostname;
  }
  const changed = targets.map(entry => entry.command).filter(command => before[command] !== after[command]);
  if (changed.length) await store.patchPluginRecord(plugin, { task_nodes: after });
  return {
    ok: true, plugin: pluginId, node: hostname, off,
    tasks: targets.map(entry => ({ command: entry.command, schedule: entry.schedule, before: before[entry.command] || null, after: after[entry.command] || null })),
    changed,
  };
}
