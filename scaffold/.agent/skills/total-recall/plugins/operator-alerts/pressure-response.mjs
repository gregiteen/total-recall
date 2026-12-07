import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { nativeHostRoot } from './ssss-store.mjs';

const host = name => import(pathToFileURL(path.join(nativeHostRoot, 'src/core', name + '.mjs')).href);
export const pressureEvent = ({ source, eventId }) => source === 'system-monitor' &&
  typeof eventId === 'string' && /^mesh-pressure-[0-9a-f]{24}$/.test(eventId);

export async function pressureEvidence(eventId, now) {
  const { loadPluginModule } = await host('plugin-runtime');
  const monitor = await loadPluginModule('system-monitor', 'pressure', { activeRequired: true });
  return monitor.readPressureIncident(eventId, { now });
}

export async function replayPressureEvidence(alert, now) {
  if (!pressureEvent(alert)) return null;
  const match = /^Mesh System Monitor observed [0-9.]+ load per core on ([a-zA-Z0-9.-]+) \(([0-9a-fA-F:.]+)\) from (\d{4}-\d\d-\d\dT[0-9:.]+Z) through (\d{4}-\d\d-\d\dT[0-9:.]+Z)\./
    .exec(alert.message);
  if (!match) return null;
  const [, node, address, firstAt, lastAt] = match;
  const { loadPluginModule } = await host('plugin-runtime');
  const [monitor, mesh] = await Promise.all([
    loadPluginModule('system-monitor', 'pressure', { activeRequired: true }),
    loadPluginModule('mesh', 'mesh', { activeRequired: true }),
  ]);
  if (!await mesh.ensureMeshStatus()) return null;
  const self = mesh.listEnrichedMeshNodes().find(candidate => candidate.self);
  return monitor.verifyHistoricalLoad({ eventId: alert.eventId, node, address, firstAt, lastAt }, self, { now });
}

export async function pressureWorkspace(workspace) {
  if (!workspace) return null;
  try {
    const [{ getPlugin }, { isBrainEnabled, readRegisteredProjects }] =
      await Promise.all([host('plugin-loader'), host('brain-registry')]);
    const plugin = getPlugin('system-monitor');
    const root = fs.realpathSync(workspace);
    if (!plugin?.valid || !plugin.linked || fs.realpathSync(plugin.dir) !== root) return null;
    const projects = readRegisteredProjects().filter(project => project.path === root && isBrainEnabled(project.brainDir));
    if (projects.length !== 1) return null;
    const GitRoot = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return fs.realpathSync(GitRoot) === root ? root : null;
  } catch { return null; }
}
