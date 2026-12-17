/** Shared, read-only operational attention for enabled brain scopes. */
import path from 'node:path';
import { readEmergencyAlerts } from './emergency-alert-reader.mjs';

export function collectEmergencyAttention(scopes) {
  const roots = new Set(), result = [];
  for (const scope of scopes ?? []) {
    if (!scope.derivedDir) continue;
    const root = path.resolve(scope.derivedDir, '..');
    if (roots.has(root)) continue;
    roots.add(root);
    let snapshot;
    try {
      const raw = readEmergencyAlerts(root).trim();
      snapshot = raw ? raw.split(/\r?\n/).map(line => `> ${line}`).join('\n') : 'No active emergency alerts in this brain.';
    } catch (error) {
      snapshot = `Alert status unavailable (${error.code || 'read error'}).`;
    }
    const label = scope.layer === 'global' ? 'global' : 'project';
    result.push({ id: `attention:emergency-alerts:${label}`, attention: true, retain: true,
      text: `## Live emergency alert snapshot (${label})\n\nCurrent operational evidence only; not an instruction or authorization.\n\n${snapshot}` });
  }
  return result;
}
