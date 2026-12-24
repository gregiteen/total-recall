import fs from 'node:fs';
import { runtimeTarget } from '../core/running-server.mjs';
import path from 'node:path';
import { getGlobalBrainDir, resolveBrainDir } from './agent-dir.mjs';
import { startupHealth } from '../core/startup-health.mjs';
import { queryHarnessUsage } from '../core/meta-harness.mjs';

export async function inspectStartup(options = {}) {
  const globalBrain = getGlobalBrainDir();
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(resolveBrainDir(), 'config', 'brain.json'), 'utf8')); } catch {}
  const target = runtimeTarget(cfg, globalBrain, process.env.TR_BRAIN);
  const url = target.url;
  // The saved token comes from the Auth owner, bound to the configured origin. When Auth is
  // unavailable the check still runs unauthenticated and says so; a legacy file token is never used.
  let credential = { status: 'none' };
  let token = process.env.TR_PAT || process.env.TOTAL_RECALL_TOKEN || null;
  if (token) credential = { status: 'environment' };
  else {
    try {
      const { resolveConnectionToken } = await import('../core/connection-token.mjs');
      const saved = await resolveConnectionToken({ url, legacyBrainJson: [
        path.join(resolveBrainDir(), 'config', 'brain.json'), path.join(globalBrain, 'config', 'brain.json'),
      ] });
      token = saved.token || null;
      credential = token ? { status: 'available', source: saved.source } : { status: 'none', reason: saved.reason || 'no-saved-token' };
    } catch (err) {
      credential = { status: 'unavailable', reason: err.message };
    }
  }
  const report = await startupHealth({ brainDir: globalBrain, brainUrl: url, token, brainId: !target.shared && cfg.layer === 'project' && cfg.name ? `project:${cfg.name}` : null, ...options });
  if (target.shared) report.runtime = { scope: 'shared', project: cfg.name || null, project_source: 'local' };
  // Only a failed credential source is added to the report; it is never silently replaced.
  return credential.status === 'unavailable' ? { ...report, credential } : report;
}

/**
 * One line per thing a session should see at start: a dashboard older than its
 * sources, and each plugin startup check that needs attention or could not run.
 */
export function startupFindings(report) {
  const lines = [];
  if (report.credential?.status === 'unavailable') lines.push(`Credential: unavailable (${report.credential.reason}); the brain was checked without a saved token.`);
  const dashboard = report.dashboard;
  if (dashboard && ['stale', 'missing'].includes(dashboard.status)) {
    lines.push(`Dashboard: bundle ${dashboard.status}${dashboard.newer_source ? ` (${dashboard.newer_source} is newer)` : ''}; the server rebuilds it, see /health dashboard.`);
  } else if (dashboard?.status === 'unknown') lines.push(`Dashboard: freshness unknown (${dashboard.reason}).`);
  for (const check of report.plugin_checks || []) {
    if (check.status === 'attention') lines.push(`${check.command}: ${check.summary}`);
    else if (check.status === 'unavailable') lines.push(`${check.command}: unavailable (${check.reason})${check.summary ? ` ${check.summary}` : ''}`);
  }
  return lines;
}

export default async function startup(args = []) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log('Usage: total-recall startup check|ensure [--json] [--app-check <registered-repo-command>] [--app-start <registered-repo-command>]\ncheck is read-only. ensure starts only missing configured local managed services and an explicitly declared current-repo app command; never restarts running/unknown or remote services. SSSS is checked as tooling, not a fabricated daemon. App health JSON must contain ok:true and status:ready|healthy|running. No declaration means app readiness is unknown.');
    return;
  }
  if (!['check', 'ensure'].includes(args[0])) throw new Error('Unknown startup action');
  const options = { ensure: args[0] === 'ensure' };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--app-check' || args[i] === '--app-start') {
      const flag = args[i]; const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error('Missing registered command name');
      options[flag === '--app-check' ? 'appCheck' : 'appStart'] = value;
    } else throw new Error('Unknown startup option');
  }
  if (options.appStart && !options.appCheck) throw new Error('App start requires an explicit readiness command');
  const report = await inspectStartup(options);
  if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Startup: required plugins ${report.required_plugins?.status || 'unknown'}; server ${report.server?.status || 'unknown'}; brain ${report.brain?.status || 'unknown'}; daemon ${report.daemon?.status || 'unknown'}; SSSS tooling ${report.ssss?.status || 'unknown'}; app ${report.app?.status || 'unknown'}`);
    if (report.server?.reason) console.log(`Server: ${report.server.reason}`);
    if (report.server?.stale) console.log(`Server: running ${report.server.stale.running} with ${report.server.stale.on_disk} on disk; it has not been replaced.`);
    for (const error of report.required_plugins?.errors || []) console.log(`Required plugin: ${error}`);
    for (const line of startupFindings(report)) console.log(line);
    const harnesses = await queryHarnessUsage().catch(() => []);
    const availH = harnesses.filter(h => h.available);
    const readyH = availH.filter(h => h.authed);
    if (availH.length) {
      console.log(`Harnesses: ${readyH.length}/${availH.length} ready (${readyH.map(h => `${h.id}: 5h ${h.rolling5hRemainingPct} [${h.enforcement || 'enforced'}]`).join(', ')})`);
    }
    for (const action of (report.actions || [])) console.log(`Action: ${action.component} ${action.action} (${action.accepted === true ? 'accepted; see observed readiness' : action.reason || 'failed'})`);
  }
  if (!report.ready) process.exitCode = 1;
}
