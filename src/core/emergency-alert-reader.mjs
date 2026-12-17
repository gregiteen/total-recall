/** Read selected-brain operational evidence without loading Auth or runtime configuration. */
import fs from 'node:fs';
import path from 'node:path';

export function readEmergencyAlerts(root) {
  try { return fs.readFileSync(path.join(root, 'alerts', 'emergency.md'), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
