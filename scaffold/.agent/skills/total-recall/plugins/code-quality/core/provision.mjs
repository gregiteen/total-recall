/**
 * Runs when Total Recall creates or ensures a project brain (`init --project`,
 * `brain ensure`, `plugin create`), so a new repository has gates from the start.
 * Declared as `runtime.modules["project-provision"]` in plugin.json.
 */
import { ensureGates } from './ensure.mjs';

const VERB = { created: 'gates set up', imported: 'gate list recorded', rebuilt: 'gate list rebuilt', none: 'gates already configured', 'would-create': 'would set up gates', 'would-import': 'would record gate list', 'would-rebuild': 'would rebuild gate list' };
const PREVIEW_ACTIONS = { missing: 'would-create', unrecorded: 'would-import', unprojected: 'would-rebuild' };

export async function provisionProject({ projectRoot, dryRun = false } = {}) {
  const result = await ensureGates(projectRoot, { dryRun });
  const hasGates = Array.isArray(result.gates) && result.gates.length > 0 &&
    result.gates.every(id => typeof id === 'string' && id.trim());
  const ready = result.state === 'configured';
  const preview = dryRun && Object.hasOwn(PREVIEW_ACTIONS, result.state) &&
    PREVIEW_ACTIONS[result.state] === result.action;
  const ok = hasGates && (ready || preview);
  return {
    ok,
    state: result.state,
    action: result.action,
    summary: ok
      ? `${VERB[result.action] || result.state}${result.gates.length ? ` (${result.gates.join(', ')})` : ''}`
      : (result.error || (!hasGates ? 'No valid gates configured or proposed' : result.state)),
  };
}
