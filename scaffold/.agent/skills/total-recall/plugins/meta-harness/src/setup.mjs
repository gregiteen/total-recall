/** Configure through Total Recall's existing connect, compilation and plugin-record owners. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findBinary, runProcess, agentEnvironment } from './worker.mjs';
import { discoverHarnessProviderManifests } from './harness-providers.mjs';

const DEFAULT_CONNECT_CLIENTS = ['claude-code', 'codex', 'antigravity', 'cursor', 'dsh', 'grok', 'muse', 'pi', 'hermes'];

function discoveredConnectClients(env = process.env) {
  const seen = new Set(DEFAULT_CONNECT_CLIENTS);
  for (const meta of discoverHarnessProviderManifests({ env })) {
    if (meta.capabilities?.connect === false) continue;
    const id = meta.id === 'agy' ? 'antigravity' : meta.id === 'claude' ? 'claude-code' : meta.id;
    seen.add(id);
  }
  return [...seen];
}

export async function setupIntegrations({ node, cwd = process.cwd(), env = process.env, probe = runProcess } = {}) {
  const binary=findBinary('total-recall',env);
  if(!binary)throw new Error('Total Recall CLI is unavailable');
  const connected=[];
  for(const client of discoveredConnectClients(env)) {
    const result=await probe(binary,['connect',client],{cwd,env:agentEnvironment(env),timeoutMs:120000});
    if(result.exitCode!==0 || result.reason) {
      if(/Unknown client/i.test(result.stderr || result.stdout || '')) continue;
      throw new Error(`Total Recall connect ${client} failed`);
    }
    connected.push(client);
  }
  const root=env.TR_PACKAGE_ROOT;
  if(!root || !path.isAbsolute(root) || JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8')).name!=='total-recall-brain')throw new Error('Verified native Total Recall host is required');
  let placement=null;
  if(node) {
    const {getPlugin}=await import(pathToFileURL(path.join(root,'src/core/plugin-loader.mjs')));
    const {patchPluginRecord,ensurePluginRecord}=await import(pathToFileURL(path.join(root,'src/core/plugin-store.mjs')));
    const mesh=await import(pathToFileURL(path.join(root,'src/core/mesh.mjs')));
    const target=mesh.findMeshNode(node);
    if(!target)throw new Error('Maintenance node is not recorded in the mesh');
    const plugin=getPlugin('meta-harness',cwd) || getPlugin('cli-agents',cwd);
    if(!plugin?.valid)throw new Error('Metaharness (cli-agents) is not installed in the selected workspace');
    const record=await ensurePluginRecord(plugin);
    placement=target.hostname;
    const manifest=JSON.parse(fs.readFileSync(new URL('../plugin.json',import.meta.url),'utf8'));
    const taskNodes={...(record?.task_nodes || {})};
    for(const task of manifest.tasks.filter(task=>task.placement==='selected-node'))taskNodes[task.command]=placement;
    await patchPluginRecord(plugin,{task_nodes:taskNodes});
  }
  return {ok:true,connected,universalInstructions:'AGENTS.md; every dispatch also receives a freshly generated bootstrap',maintenanceNode:placement};
}
