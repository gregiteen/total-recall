#!/usr/bin/env node
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import fs, { realpathSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { hostCore } from './host.mjs';
import { discoverPortfolio, projectIdentity } from './portfolio.mjs';
import { eligibleProjects, holdWorkspace, initialState, isBlockedWorkspace, portfolioReport, runPortfolio, setAutoAdvance, stopPortfolio } from './coordinator.mjs';
import { metaharnessClient } from './metaharness.mjs';
import { attachPortfolioTelemetry } from './telemetry.mjs';
import { verifyProject } from './verify.mjs';
import { planLegacyArchive } from './legacy-archive.mjs';
import { mutateTracker } from './tracker-mutation.mjs';
import { observePortfolio } from './observation.mjs';
import { observeFleet } from './fleet-observation.mjs';
import { readChangeFeed } from './change-feed.mjs';

const [{ globalBrainDirFor, readBrainToggles, readRegisteredProjects }, { PluginStateStore }] =
  await Promise.all([hostCore('brain-registry'), hostCore('plugin-state-store')]);

const scope = { repo: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' } };
const readScope = { ...scope, checkout: { type: 'string' } };
const commands = {
  status: { ...readScope, 'no-telemetry': { type: 'boolean' } },
  'workspace-hold': { name: { type: 'string' }, json: { type: 'boolean' } },
  plan: readScope,
  'archive-legacy': { ...scope, before: { type: 'string' }, apply: { type: 'boolean' } },
  'auto-advance': { ...readScope, on: { type: 'boolean' }, off: { type: 'boolean' } },
  log: { ...readScope, action: { type: 'string' }, outcome: { type: 'string' }, verification: { type: 'string' }, actor: { type: 'string' }, tick: { type: 'string' } },
  verify: { ...scope, node: { type: 'string' }, 'release-receipt': { type: 'string' } },
  run: { ...scope, execute: { type: 'boolean' }, once: { type: 'boolean' }, background: { type: 'boolean' },
    'retry-blocked': { type: 'boolean' }, objective: { type: 'string' } },
  observe: { json: { type: 'boolean' }, snapshot: { type: 'boolean' } },
  observation: { json: { type: 'boolean' } },
  changes: { json: { type: 'boolean' }, epoch: { type: 'string' }, after: { type: 'string' } },
  'fleet-observe': { json: { type: 'boolean' } },
  'fleet-observation': { json: { type: 'boolean' } },
  reconcile: { json: { type: 'boolean' } },
  stop: { json: { type: 'boolean' } },
};

function localCheckout(input) {
  if (!input.trim()) throw new Error('--checkout requires a local Git checkout path.');
  try {
    const cwd = realpathSync(input);
    const env = { ...process.env };
    for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[name];
    return realpathSync(execFileSync('total-recall', ['git', '-C', cwd, 'rev-parse', '--show-toplevel'],
      { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\r?\n$/, ''));
  } catch {
    throw new Error(`Cannot resolve a local Git checkout from ${JSON.stringify(input)}.`);
  }
}

function registered() {
  const globalBrain = globalBrainDirFor();
  const toggles = readBrainToggles(globalBrain, { strict: true });
  return readRegisteredProjects(globalBrain).map(record => {
    if (typeof record.brainDir !== 'string' || !path.isAbsolute(record.brainDir)) throw new Error('Invalid registered brain directory');
    return { ...record, enabled: toggles[path.resolve(record.brainDir)] !== false };
  });
}

function summary(result) {
  const { repositories, projects } = result.totals;
  const counts = result.statusCounts.filter(row => row.count).map(row => `${row.count} ${row.label.toLowerCase()}`);
  return `${repositories} repositories, ${projects} projects.${counts.length ? ` ${counts.join(', ')}.` : ''}`;
}

function outputReport(result, detailed) {
  if (detailed) return result;
  return { ...result, repositories: result.repositories.map(row => ({
    name: row.name, path: row.path, error: row.error, telemetry: row.telemetry ?? null,
    projects: row.projects.map(({ name, lane, state, status, statusLabel, statusReason, reason, verificationGaps, autoAdvance, tasks, job, closure, archive }) =>
      ({ name, lane, state, status, statusLabel, statusReason, reason, verificationGaps, autoAdvance: Boolean(autoAdvance), tasks, job, closure, archive })),
  })) };
}

async function requireLocalTaskPlacement() {
  const [{ getPlugin }, { readPluginRecord }, { loadPluginModule }] =
    await Promise.all([hostCore('plugin-loader'), hostCore('plugin-store'), hostCore('plugin-runtime')]);
  const owner = getPlugin('project-manager', process.cwd());
  const selected = owner?.valid ? readPluginRecord(owner)?.task_nodes?.reconcile : null;
  if (!selected) throw new Error('Place Project Manager reconciliation on one daemon node before changing execution state.');
  const mesh = await loadPluginModule('mesh', 'mesh');
  if (typeof mesh.ensureMeshStatus === 'function') await mesh.ensureMeshStatus();
  const self = mesh.getMeshSelf();
  if (!self?.hostname || selected !== self.hostname) throw new Error(`Run Project Manager execution commands on ${selected}.`);
}

export async function run(argv = []) {
  const [subcommand = 'status', ...args] = argv.slice(3);
  const json = args.includes('--json');
  try {
    if (args.includes('--help') || subcommand === 'help' || subcommand === '--help') {
      console.log('Usage: total-recall project-manager <status|plan|observe|observation|changes|fleet-observe|fleet-observation|archive-legacy|auto-advance|workspace-hold|log|verify|run|reconcile|stop> [--json]\nStatus, plan, auto-advance, and log accept --checkout PATH or --repo NAME for local project documents.\nAuto-advance: toggle automatic campaign advancement for one project (--repo NAME --project NAME --on|--off).\nLog: append a timestamped Action Log entry (and optionally tick tasks with --tick "ID") directly to the owning project tracker (--action "..." [--outcome "..."] [--verification "..."] [--actor "..."] [--tick "..."]) without Metaharness.\nVerify: supply --repo, --project and the sanctioned --node for focused Code Quality gates, or add --release-receipt ID to verify recorded committed Cloudroom evidence without running gates.\nRun: add --execute to submit one orchestration brief when Metaharness is explicitly enabled; direct in-session execution uses status, plan, log, and verify.');
      return;
    }
    if (!Object.hasOwn(commands, subcommand)) throw new Error(`Unknown Project Manager command ${subcommand}`);
    const { values } = parseArgs({ args, options: commands[subcommand] });
    if ((values.once || values.background || values['retry-blocked'] || values.objective !== undefined) && !values.execute) {
      throw new Error('Pass --execute to change orchestration state');
    }
    const store = new PluginStateStore(path.join(globalBrainDirFor(), 'config', 'project-manager', 'portfolio'), 'project-manager');
    if (subcommand === 'workspace-hold') {
      if (!values.name) throw new Error('workspace-hold requires --name <workspace-basename>');
      const result = holdWorkspace(store, values.name);
      if (result.busy) throw new Error('Project Manager is reconciling now; no hold was changed.');
      console.log(JSON.stringify({ ok: true, blockedWorkspaces: result.state.blockedWorkspaces }));
      return;
    }
    if (subcommand === 'stop') {
      await requireLocalTaskPlacement();
      if (stopPortfolio(store).busy) throw new Error('Project Manager is reconciling now. Retry after the current pass.');
      console.log(json ? JSON.stringify({ ok: true, campaign: null }) : 'Project Manager background reconciliation is stopped.');
      return;
    }
    if (values.checkout !== undefined && values.repo !== undefined) throw new Error('Choose --repo or --checkout.');
    const checkout = values.checkout === undefined ? null : localCheckout(values.checkout);
    const selected = { repo: checkout ?? values.repo, project: values.project };
    let registrations;
    let identity;
    const registry = () => registrations ??= registered();
    const identify = id => (identity ??= projectIdentity(registry()))(id);
    const discover = scope => discoverPortfolio(checkout ? [{ path: checkout, enabled: true }] : registry(), scope);
    const assertNotHeld = repo => {
      if (isBlockedWorkspace(repo, store.read(initialState()))) throw new Error('Workspace is held by operator policy.');
    };
    if (['auto-advance', 'log', 'verify', 'run'].includes(subcommand) && selected.repo) assertNotHeld(selected.repo);
    if (['observe', 'observation', 'changes', 'fleet-observe', 'fleet-observation'].includes(subcommand)) {
      const observation = new PluginStateStore(path.join(globalBrainDirFor(), 'config', 'project-manager', 'observation'), 'project-manager');
      const fleet = new PluginStateStore(path.join(globalBrainDirFor(), 'config', 'project-manager', 'fleet-observation'), 'project-manager');
      if (subcommand === 'changes') {
        const after = values.after;
        if (after !== undefined && !/^\d+$/.test(after)) throw new Error('--after must be a nonnegative integer.');
        const result = readChangeFeed(observation.read(null), { epoch: values.epoch, after: after === undefined ? undefined : Number(after) });
        console.log(JSON.stringify(result));
        if (!result.ok) process.exitCode = 2;
        return;
      }
      if (subcommand === 'observation' || subcommand === 'fleet-observation') {
        const saved = (subcommand === 'observation' ? observation : fleet).read(null);
        console.log(JSON.stringify({ ok: true, observation: saved }));
        return;
      }
      const snapshot = store.read(initialState());
      const observeLocal = node => observePortfolio({ store: observation, node, identify, discover: () => discover(),
        projectReport: repositories => portfolioReport(repositories, snapshot, { identify, execution: { state: 'not-requested' } }) });
      if (subcommand === 'fleet-observe') {
        const result = await observeFleet({ store: fleet,
          localObservation: async node => { await observeLocal(node.hostname); return observation.read(null); } });
        console.log(JSON.stringify(result));
        if (!result.ok) process.exitCode = 2;
        return;
      }
      const { loadPluginModule } = await hostCore('plugin-runtime');
      const mesh = await loadPluginModule('mesh', 'mesh');
      if (typeof mesh.ensureMeshStatus === 'function') await mesh.ensureMeshStatus();
      const result = await observeLocal(mesh.getMeshSelf()?.hostname);
      console.log(JSON.stringify(values.snapshot ? { ...result, snapshot: observation.read(null) } : result));
      return;
    }
    if (subcommand === 'archive-legacy') {
      const state = store.read(initialState());
      if (values.apply && (state.owner || state.campaign)) throw new Error('Stop or reconcile the existing portfolio owner/campaign before archival.');
      const report = portfolioReport(discover(selected), state, { identify });
      const plan = await planLegacyArchive(report, { before: values.before, identify });
      if (values.apply && plan.candidates.length) {
        const current = portfolioReport(discover(selected), state, { identify });
        const digests = new Map(current.repositories.flatMap(repo => repo.projects.map(p => [identify(p.id), p.documentDigest])));
        if (plan.candidates.some(row => digests.get(row.key) !== row.documentDigest)) throw new Error('Project documents changed during archival; retry preview.');
        state.legacyArchive ??= {};
        for (const row of plan.candidates) state.legacyArchive[row.key] = { ...row, archivedAt: new Date().toISOString() };
        store.write(state);
      }
      console.log(JSON.stringify({ ok: true, applied: Boolean(values.apply), archived: values.apply ? plan.candidates.length : 0, ...plan }));
      return;
    }
    if (subcommand === 'auto-advance') {
      if (values.on && values.off) throw new Error('Choose either --on or --off for auto-advance.');
      if (!values.on && !values.off) throw new Error('auto-advance requires --on or --off.');
      const found = discover(selected);
      const candidates = found.flatMap(r => (r.projects || []).map(p => ({ repo: r, project: p })));
      if (!candidates.length) throw new Error('No project matched the selected scope.');
      if (candidates.length > 1) throw new Error(`Multiple projects matched (${candidates.map(c => `${c.repo.name}/${c.project.name}`).join(', ')}); pass --repo and --project.`);
      const { repo, project } = candidates[0];
      assertNotHeld(repo.path);
      const key = identify(project.id);
      const enabled = Boolean(values.on);
      const updated = setAutoAdvance(store, key, enabled);
      if (updated.busy) throw new Error('Project Manager is reconciling now. Retry after the current pass.');
      const out = { ok: true, repo: repo.name, path: repo.path, project: project.name, autoAdvance: enabled };
      console.log(json ? JSON.stringify(out) : `Auto-advance for ${repo.name}/${project.name}: ${enabled ? 'ON' : 'OFF'}.`);
      return;
    }
    if (subcommand === 'log') {
      const action = String(values.action || '').trim();
      if (!action) throw new Error('log requires --action "<what was done>".');
      const actor = String(values.actor || process.env.TR_ACTOR || 'Antigravity').trim();
      const verification = String(values.verification || 'Pending verification').trim();
      const outcome = String(values.outcome || verification).trim();
      const tickTargets = String(values.tick || '').split(',').map(s => s.trim()).filter(Boolean);
      const found = discover(selected);
      const candidates = found.flatMap(r => (r.projects || []).filter(p => p.lane === 'in-progress').map(p => ({ repo: r, project: p })));
      if (!candidates.length) throw new Error('No active in-progress project matched the selected scope.');
      if (candidates.length > 1) throw new Error(`Multiple projects matched (${candidates.map(c => `${c.repo.name}/${c.project.name}`).join(', ')}); pass --repo and --project.`);
      const { repo, project } = candidates[0];
      assertNotHeld(repo.path);
      const trackerPath = project.suite?.PROJECT_TRACKER || path.join(repo.path, 'docs', 'projects', 'in-progress', project.name, `${project.name}_PROJECT_TRACKER.md`);
      const fallbackTracker = path.join(repo.path, 'docs', 'projects', 'in-progress', project.name, 'PROJECT_TRACKER.md');
      const target = fs.existsSync(trackerPath) ? trackerPath : fallbackTracker;
      if (!fs.existsSync(target)) throw new Error(`Project tracker not found at ${target}`);
      const timestamp = new Date().toISOString();
      const ticked = await mutateTracker(repo.path, target, current => {
      const ticked = [];
      if (tickTargets.length) {
        let inActionLog = false;
        let fence;
        const lines = current.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
          if (marker) {
            if (!fence) fence = marker[1];
            else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
            continue;
          }
          if (fence) continue;
          const heading = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
          if (heading) inActionLog = /^(?:\d+\.\s+)?Action Log\s*#*$/i.test(heading[1].trim());
          if (inActionLog) continue;
          const match = line.match(/^(\s*(?:[-+*]|\d+[.)])\s+\[)[ /](\]\s+)(.+)$/);
          if (!match) continue;
          const text = match[3];
          const hit = tickTargets.find(needle => text.toLowerCase().includes(needle.toLowerCase()));
          if (hit) {
            lines[i] = `${match[1]}x${match[2]}${text}`;
            ticked.push(text.slice(0, 120));
          }
        }
        current = lines.join('\n');
      }
      const actionLogMatch = current.match(/##\s+(?:\d+\.\s+)?Action\s+Log[\s\S]*$/i);
      const actionLogSection = actionLogMatch ? actionLogMatch[0] : '';
      const tableHeader = actionLogSection.match(/^\|\s*(?:UTC|Timestamp|Date)\s*\|([^\n]+)$/im);
      const colCount = tableHeader ? tableHeader[0].split('|').slice(1, -1).length : 0;
      const esc = s => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
      let entry;
      if (colCount >= 5) {
        entry = `\n| ${timestamp} | ${esc(actor)} | ${esc(action)} | ${esc(outcome)} | ${esc(verification)} |\n`;
      } else if (colCount === 4) {
        entry = `\n| ${timestamp} | ${esc(actor)} | ${esc(action)} | ${esc(verification)} |\n`;
      } else {
        entry = `\n- ${timestamp} — ${actor}: ${action} (${verification})\n`;
      }
      const next = /##\s+(?:\d+\.\s+)?Action\s+Log/i.test(current) ? `${current.trimEnd()}${entry}` : `${current.trimEnd()}\n\n## Action Log\n${entry}`;
      return { next, result: ticked };
      });
      const out = { ok: true, repo: repo.name, project: project.name, tracker: target, timestamp, actor, action, outcome, verification, ticked };
      console.log(json ? JSON.stringify(out) : `Logged to ${repo.name}/${project.name} (${target})${ticked.length ? ` · ticked ${ticked.length} task(s)` : ''}.`);
      return;
    }
    if (subcommand === 'verify') {
      const verification = await verifyProject(scope => {
        const repositories = discover(scope);
        for (const repository of repositories) assertNotHeld(repository.path);
        return repositories;
      }, { ...selected, node: values.node, releaseReceipt: values['release-receipt'] });
      console.log(json ? JSON.stringify(verification)
        : `${verification.project} on ${verification.node}: ${verification.ok ? 'passed' : 'failed'} (Code Quality ${verification.receipt?.receiptId ?? verification.receipt?.runId ?? 'receipt unavailable'}).`);
      if (!verification.ok) process.exitCode = verification.exitCode || 1;
      return;
    }
    let result;
    if (subcommand === 'reconcile' || subcommand === 'run' && values.execute) {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      try {
        result = await runPortfolio({ discover, store, metaharness: metaharnessClient(),
          signal: controller.signal, singlePass: subcommand === 'reconcile' || values.once || values.background,
          scope: selected, identify, authorize: requireLocalTaskPlacement, reconcileCampaign: subcommand === 'reconcile',
          objective: values.objective ?? null,
          retryBlocked: values['retry-blocked'],
          campaign: values.background ? { scope: selected, startedAt: new Date().toISOString() } : undefined,
          onEvent: event => { if (!json) console.error(`${event.project} ${event.state}${event.job ? ` · ${event.job}` : ''}`); },
        });
      } finally {
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
      }
      if (result.idle) {
        console.log(JSON.stringify({ ok: true, status: 'idle', campaign: result.campaign ?? null,
          ...(result.execution ? { execution: result.execution } : {}) }));
        return;
      }
      if (result.busy) {
        console.log(json ? JSON.stringify({ ok: true, busy: true }) : 'Project Manager is already reconciling.');
        if (subcommand === 'run') process.exitCode = 2;
        return;
      }
      if (subcommand === 'reconcile' && !result.campaign) {
        console.log(JSON.stringify({ ok: true, status: 'reconciled', campaign: null }));
        return;
      }
    } else {
      const state = store.read(initialState());
      result = portfolioReport(discover(selected), state, { identify, execution: metaharnessClient().availability() });
      if (subcommand === 'status' && !values['no-telemetry']) {
        result = await attachPortfolioTelemetry(result);
      }
      if (subcommand === 'plan' || subcommand === 'run') {
        result.next = eligibleProjects(result, state, identify)
          .map(({ project, repository }) => ({ repository: repository.name, project: project.name, next: project.tasks.next }));
      }
    }
    const detailScope = subcommand === 'reconcile' ? result.campaign?.scope : selected;
    if (json) console.log(JSON.stringify(outputReport(result, Boolean(detailScope?.repo || detailScope?.project))));
    else {
      console.log(summary(result));
      if (result.execution?.reason) console.log(result.execution.reason);
      const jobs = Object.entries(result.jobCounts).filter(([, count]) => count);
      if (jobs.length) console.log(jobs.map(([state, count]) => `${count} ${count === 1 ? 'job' : 'jobs'} ${state}`).join(', ') + '.');
      for (const repo of result.repositories) {
        if (repo.error) console.log(`${repo.name} · ${repo.error}`);
        for (const project of repo.projects.filter(item => item.status !== 'complete' || item.job)) {
          const reason = project.statusReason || project.reason || project.tasks?.next;
          const job = project.job?.id ? ` · Job ${project.job.id} (${project.job.state})` : '';
          const open = project.closure && !project.closure.terminal
            ? ` · Closure ${project.closure.state}: ${project.closure.checks.filter(item => !item.ok).map(item => item.id).join(', ') || 'pending'}` : '';
          console.log(`${repo.name} / ${project.name} · ${project.statusLabel}${reason ? ` · ${reason}` : ''}${job}${open}`);
        }
      }
    }
    if (subcommand === 'run' && values.execute && !values.once && !values.background && !result.complete) process.exitCode = 2;
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, plugin: 'project-manager', error: error.message }));
    else console.error(`Project Manager: ${error.message}`);
    process.exitCode = 1;
  }
}

export default run;
