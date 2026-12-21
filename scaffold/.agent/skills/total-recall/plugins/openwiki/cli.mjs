#!/usr/bin/env node
/**
 * OpenWiki CLI Handler
 * Executed via: npx total-recall openwiki <subcommand>
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runBootstrapCommand } from './src/bootstrap.mjs';
import { describeRetention, hasWiki, isDue, readProjects, staleness } from './src/refresh.mjs';
import { DEFAULT_JOB_TIMEOUT_MS, breakerHeadroom, collectJob, startJob } from './src/jobs.mjs';
import { runAiModelsRefresh } from './src/ai-models-refresh.mjs';

const DEFAULT_REPO_CONCURRENCY = 2;
import { loadOpenWikiConfig, setOpenWikiConfigValue, resetOpenWikiConfig, resolveConfigPath, setExcludedRoots, ALLOWED_CONFIG_KEYS } from './src/config.mjs';
import { discoverAllHubs } from './src/mesh-vaults.mjs';
import { searchWikiHubs } from './src/search.mjs';
import { buildKnowledgeGraph } from './src/graph.mjs';
import { lintWikiHubs } from './src/lint.mjs';
import { generateWiki } from './src/generate.mjs';
import { retrieveContext } from './src/context-provider.mjs';
import { refreshDiagnostics } from './src/refresh-diagnostics.mjs';

/**
 * Regenerate the generated pages of every registered project that carries them.
 *
 * Fleet-wide by design: the plugin ships from the shared brain, so one
 * implementation covers every repository and every node that resolves it.
 * Defaults to a report. --apply first collects finished wiki jobs, then starts a
 * background Metaharness job for each due wiki, because regenerating a
 * repository's documentation is a write to that repository.
 */
export async function refreshCommand(args, {
  read = readProjects, dueFor = isDue, collect = collectJob, start = startJob,
  refreshWithAiModels = runAiModelsRefresh,
  configFor = loadOpenWikiConfig, budget = breakerHeadroom,
} = {}) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: total-recall openwiki refresh [--repo <name>] [--apply [--concurrency <n>]] [--engine ai-models|meta-harness] [--force] [--diagnostics [--slot <local-minute>]] [--json]');
    return;
  }
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const force = args.includes('--force');
  const engineArg = args.find((a) => a.startsWith('--engine='));
  const engineIndex = args.indexOf('--engine');
  const engine = engineArg ? engineArg.slice('--engine='.length) : (engineIndex >= 0 ? args[engineIndex + 1] : null);
  const repoIndex = args.indexOf('--repo');
  const onlyArg = args.find((a) => a.startsWith('--repo='));
  const only = onlyArg
    ? onlyArg.slice('--repo='.length)
    : (repoIndex >= 0 && args[repoIndex + 1] && !args[repoIndex + 1].startsWith('--') ? args[repoIndex + 1] : null);

  let projects;
  try {
    projects = read();
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki refresh: ${err.message}`);
    process.exitCode = 2;
    return;
  }
  if (only) projects = projects.filter((p) => p.name === only || p.root === only);
  if (!projects.length) {
    if (json) console.log(JSON.stringify({ ok: false, error: only ? `No registered project matches ${only}` : 'No registered projects' }));
    else console.error(`OpenWiki refresh: ${only ? `no registered project matches ${only}` : 'no registered projects'}`);
    process.exitCode = 2;
    return;
  }

  if (args.includes('--diagnostics')) {
    const slotIndex = args.indexOf('--slot');
    const result = await refreshDiagnostics({ projects, slot: slotIndex >= 0 ? args[slotIndex + 1] : null });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }

  const reports = [];
  for (const project of projects) {
    if (apply) {
      let collected = null;
      try { collected = collect(project); } catch (err) { collected = { ...project, action: 'failed', reason: `could not collect the wiki job: ${err.message}` }; }
      // A job refused before launch was not an attempt: the project is selected again below.
      if (collected && collected.action !== 'not-started') { reports.push(collected); continue; }
    }
    let state;
    try {
      state = dueFor(project, { force });
    } catch (err) {
      reports.push({ ...project, action: 'failed', reason: err.message });
      continue;
    }
    if (!state.due) {
      if (state.running) {
        reports.push({ ...project, action: 'running', job: state.job, reason: state.reason });
      } else if (state.excluded) {
        reports.push({ ...project, action: 'excluded', reason: state.reason });
      } else if (state.skipped) {
        reports.push({ ...project, action: 'skipped', reason: state.reason });
      } else if (state.uninitialized && !state.held) {
        reports.push({ ...project, action: 'no-wiki', uninitialized: true, reason: state.reason, generatedAt: state.generatedAt });
      } else if (state.held) {
        reports.push({ ...project, action: 'held', uninitialized: Boolean(state.uninitialized), reason: state.reason, generationCommit: state.generationCommit, generationTime: state.generationTime, generatedAt: state.generatedAt, commitsSince: state.commitsSince });
      } else {
        reports.push({ ...project, action: 'current', reason: state.reason, generationCommit: state.generationCommit, generationTime: state.generationTime, generatedAt: state.generatedAt, commitsSince: state.commitsSince });
      }
      continue;
    }
    reports.push({
      ...project,
      action: 'due',
      uninitialized: Boolean(state.uninitialized),
      mode: state.mode,
      generatedAt: state.generatedAt,
      generationCommit: state.generationCommit,
      generationTime: state.generationTime,
      commitsSince: state.commitsSince,
      reason: state.reason
    });
  }

  const due = reports.filter((r) => r.action === 'due');
  let note = null;
  let runError = null;
  let budgetDeferred = false;
  if (apply) {
    const running = reports.filter((r) => r.action === 'running').length;
    // Wiki jobs run in the background on included usage; the default keeps two at once.
    const concurrencyArg = args.find((a) => a.startsWith('--concurrency='));
    const concurrencyIndex = args.indexOf('--concurrency');
    const concurrency = Math.max(1, parseInt(
      concurrencyArg ? concurrencyArg.slice('--concurrency='.length) : (concurrencyIndex >= 0 ? args[concurrencyIndex + 1] : String(DEFAULT_REPO_CONCURRENCY)),
      10
    ) || DEFAULT_REPO_CONCURRENCY);
    let slots = Math.max(0, concurrency - running);
    // Start no job the Metaharness circuit breaker would refuse: it is open, or the
    // hour's background token budget cannot cover another wiki job.
    const headroom = due.length && slots ? budget() : null;
    const budgetReason = headroom && headroom.slots < slots ? headroom.reason : null;
    if (headroom) slots = Math.min(slots, headroom.slots);
    const config = configFor();
    const timeoutMs = Number.isInteger(config.timeout_ms) ? config.timeout_ms : DEFAULT_JOB_TIMEOUT_MS;
    let started = 0;
    for (const entry of due) {
      const index = reports.findIndex((r) => r.root === entry.root);
      if (started >= slots) {
        reports[index] = { ...reports[index], action: 'deferred', reason: budgetReason || `waiting for a free job slot (${concurrency} running)` };
        continue;
      }
      let result;
      try {
        if (engine === 'ai-models' || (engine === null && entry.mode === 'update' && entry.generationCommit && start === startJob)) {
          result = await refreshWithAiModels({ name: entry.name, root: entry.root });
        } else {
          result = start({ name: entry.name, root: entry.root }, { mode: entry.mode, timeoutMs });
        }
      } catch (error) {
        result = { action: 'failed', reason: error.message };
      }
      if (result.action === 'dispatched' || result.action === 'refreshed') started += 1;
      reports[index] = { ...reports[index], ...result };
      if (!json) {
        console.log(`  ${result.action === 'dispatched' ? '▶' : '✖'} ${entry.name.padEnd(28)} ${result.action}${result.job ? ` job ${result.job} (Metaharness chooses the harness)` : ''}${result.reason ? ` — ${result.reason}` : ''}`);
      }
    }
    const deferred = reports.filter((r) => r.action === 'deferred').length;
    if (deferred) note = `${deferred} due project(s) wait for a later run.${budgetReason ? ` ${budgetReason}.` : ''}`;
    budgetDeferred = Boolean(budgetReason);
  }

  const failed = reports.filter((r) => r.action === 'failed' || r.commitError);
  const dispatched = reports.filter((r) => r.action === 'dispatched').length;
  const running = reports.filter((r) => r.action === 'running').length;
  // Due work that starts nothing while no job runs is a failed run, not a quiet success,
  // unless the Metaharness budget held it (the breaker raises its own alert; the note says so).
  const stalled = apply && due.length > 0 && dispatched === 0 && running === 0 && !budgetDeferred;
  const payload = {
    ok: failed.length === 0 && !stalled && !runError,
    error: runError || (stalled ? `${due.length} project(s) due and no job started` : undefined),
    applied: apply,
    retention: describeRetention(),
    note,
    counts: {
      registered: projects.length,
      withPages: reports.filter((r) => !['skipped', 'excluded'].includes(r.action) && !r.uninitialized).length,
      due: due.length,
      uninitialized: reports.filter((r) => r.uninitialized).length,
      excluded: reports.filter((r) => r.action === 'excluded').length,
      refreshed: reports.filter((r) => r.action === 'refreshed' || r.action === 'initialized').length,
      dispatched,
      running,
      failed: failed.length,
      held: reports.filter((r) => r.action === 'held').length,
      deferred: reports.filter((r) => r.action === 'deferred').length,
      skipped: reports.filter((r) => r.action === 'skipped').length,
      current: reports.filter((r) => r.action === 'current').length,
    },
    reports,
  };
  if (json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`OpenWiki refresh (${apply ? 'apply' : 'report'}): ${payload.counts.registered} registered, ${payload.counts.due} due, ${payload.counts.uninitialized} without a finished wiki, ${payload.counts.excluded} excluded`);
    // Put failures last so bounded scheduler tails retain their causes.
    for (const r of [...reports].sort((a, b) => Number(a.action === 'failed') - Number(b.action === 'failed'))) {
      if (r.action === 'current' || r.action === 'excluded') continue;
      const age = r.action === 'skipped' ? 'outside repository generation' : r.generationTime ? `generated ${r.generationTime} at ${r.generationCommit}` : r.uninitialized ? 'no finished wiki' : (r.generatedAt ? `last attempt ${r.generatedAt}; generation commit unknown` : 'never generated');
      console.log(`  ${r.action.padEnd(9)} ${r.name.padEnd(28)} ${age}${Number.isFinite(r.commitsSince) && r.commitsSince !== Infinity ? `, ${r.commitsSince} commits since` : ''}${r.reason ? ` — ${r.reason}` : ''}`);
    }
    if (note) console.log(note);
    // Printed last so the scheduler's bounded output tail keeps the cause.
    if (payload.error) console.error(`OpenWiki refresh failed: ${payload.error}`);
    if (!apply && due.length) console.log('Re-run with --apply to start a wiki job for each due project. Pages are a projection; vault content is never touched.');
  }
  if (!payload.ok) process.exitCode = 1;
  return payload;
}

async function probeCommand(args) {
  const json = args.includes("--json");
  const host = process.env.TOTAL_RECALL_URL || "http://127.0.0.1:3000";
  const start = Date.now();
  try {
    const res = await fetch(`${host}/health`, { signal: AbortSignal.timeout(3000) });
    const latency_ms = Date.now() - start;
    const ok = res.ok;
    const status = res.status;
    const result = { status, ok, latency_ms, endpoint: "/health" };
    if (json) console.log(JSON.stringify(result));
    else console.log(`Health probe: HTTP ${status} (${latency_ms}ms) from ${host}`);
    if (!ok) process.exitCode = 1;
  } catch (err) {
    const latency_ms = Date.now() - start;
    const result = { status: 503, ok: false, latency_ms, error: err.message };
    if (json) console.log(JSON.stringify(result));
    else console.error(`Health probe failure: ${err.message} (${latency_ms}ms)`);
    process.exitCode = 1;
  }
}

async function hubsCommand(args) {
  const json = args.includes("--json");
  const allVaults = args.includes("--all-vaults") || args.includes("--all");
  const nodeArg = args.find((a) => a.startsWith('--node='));
  const nodeIndex = args.indexOf('--node');
  const node = nodeArg
    ? nodeArg.slice('--node='.length)
    : (nodeIndex >= 0 && args[nodeIndex + 1] && !args[nodeIndex + 1].startsWith('--') ? args[nodeIndex + 1] : null);

  try {
    const res = await discoverAllHubs({ allVaults, node });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      if (!res.hubs || res.hubs.length === 0) {
        console.log(`No markdown hubs found (${res.scope || 'workspace'})`);
      } else {
        const prefix = res.isRemote ? `[Node ${res.node}] ` : '';
        console.log(`${prefix}Discovered ${res.hubs.length} OpenWiki Hub(s) (${res.scope || 'workspace'}):`);
        for (const h of res.hubs) {
          const repoTag = h.repoName ? `[${h.repoName}] ` : '';
          console.log(`  - ${repoTag}${h.title}: ${h.path} (${h.lines} lines, ${h.size_bytes} bytes)`);
        }
      }
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki hubs error: ${err.message}`);
    process.exitCode = 1;
  }
}

async function searchCommand(args) {
  const json = args.includes("--json");
  const allVaults = args.includes("--all-vaults") || args.includes("--all");
  const nodeArg = args.find((a) => a.startsWith('--node='));
  const nodeIndex = args.indexOf('--node');
  const node = nodeArg
    ? nodeArg.slice('--node='.length)
    : (nodeIndex >= 0 && args[nodeIndex + 1] && !args[nodeIndex + 1].startsWith('--') ? args[nodeIndex + 1] : null);

  const limitArg = args.find((a) => a.startsWith('--limit='));
  const limitIndex = args.indexOf('--limit');
  const limit = limitArg
    ? parseInt(limitArg.slice('--limit='.length), 10)
    : (limitIndex >= 0 && args[limitIndex + 1] ? parseInt(args[limitIndex + 1], 10) : 20);

  const queryTerms = args.filter((a, idx) => {
    if (a.startsWith('--')) return false;
    if (nodeIndex >= 0 && idx === nodeIndex + 1) return false;
    if (limitIndex >= 0 && idx === limitIndex + 1) return false;
    return true;
  });
  const query = queryTerms.join(' ').trim();

  if (!query) {
    if (json) console.log(JSON.stringify({ ok: false, error: 'Query argument required: openwiki search <query>' }));
    else console.error('OpenWiki search error: query required. Usage: total-recall openwiki search <query> [--all-vaults] [--node <node>]');
    process.exitCode = 1;
    return;
  }

  try {
    const res = await searchWikiHubs(query, { allVaults, node, limit });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`\nOpenWiki Evidence Search: "${query}" (${res.count} match${res.count === 1 ? '' : 'es'} across ${res.totalHubsScanned} hubs, ${res.scope})`);
      if (res.results.length === 0) {
        console.log('  No matching evidence passages found.\n');
      } else {
        for (const r of res.results) {
          console.log(`\n  • [${r.repoName}] ${r.title} > ${r.section} (line ${r.line}):`);
          console.log(`    "${r.snippet}"`);
        }
        console.log('');
      }
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki search error: ${err.message}`);
    process.exitCode = 1;
  }
}

async function graphCommand(args) {
  const json = args.includes("--json");
  const allVaults = args.includes("--all-vaults") || args.includes("--all");
  const nodeArg = args.find((a) => a.startsWith('--node='));
  const nodeIndex = args.indexOf('--node');
  const node = nodeArg
    ? nodeArg.slice('--node='.length)
    : (nodeIndex >= 0 && args[nodeIndex + 1] && !args[nodeIndex + 1].startsWith('--') ? args[nodeIndex + 1] : null);

  const formatArg = args.find((a) => a.startsWith('--format='));
  const formatIndex = args.indexOf('--format');
  const format = formatArg
    ? formatArg.slice('--format='.length)
    : (formatIndex >= 0 && args[formatIndex + 1] ? args[formatIndex + 1] : (args.includes('--mermaid') ? 'mermaid' : (args.includes('--dot') ? 'dot' : 'json')));

  try {
    const res = await buildKnowledgeGraph({ allVaults, node, format });
    if (json || format === 'json') {
      console.log(JSON.stringify(res, null, 2));
    } else if (format === 'mermaid') {
      console.log(res.mermaid);
    } else if (format === 'dot') {
      console.log(res.dot);
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki graph error: ${err.message}`);
    process.exitCode = 1;
  }
}

async function lintCommand(args) {
  const json = args.includes("--json");
  const allVaults = args.includes("--all-vaults") || args.includes("--all");
  const nodeArg = args.find((a) => a.startsWith('--node='));
  const nodeIndex = args.indexOf('--node');
  const node = nodeArg
    ? nodeArg.slice('--node='.length)
    : (nodeIndex >= 0 && args[nodeIndex + 1] && !args[nodeIndex + 1].startsWith('--') ? args[nodeIndex + 1] : null);

  try {
    const res = await lintWikiHubs({ allVaults, node });
    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`\nOpenWiki Documentation Health & Hygiene:`);
      console.log(`  Health Score        : ${res.healthScore}%`);
      console.log(`  Total Hubs Scanned  : ${res.totalHubs}`);
      console.log(`  Total Links Tested  : ${res.totalLinks}`);
      console.log(`  Broken Links        : ${res.brokenLinksCount}`);
      console.log(`  Orphaned Hubs       : ${res.orphanCount}`);

      if (res.issues.length > 0) {
        console.log('\nIssues Found:');
        for (const iss of res.issues) {
          console.log(`  ✖ [${iss.type}] in ${path.basename(iss.file)}: ${iss.message}`);
        }
      } else {
        console.log('\n✔ All wiki links and headers verified clean!');
      }
      console.log('');
    }
    if (!res.ok) process.exitCode = 1;
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki lint error: ${err.message}`);
    process.exitCode = 1;
  }
}

async function generateCommand(args) {
  const json = args.includes("--json");
  const force = args.includes("--force");
  const dryRun = args.includes("--dry-run");
  const repoIndex = args.indexOf('--repo');
  const repoArg = args.find((a) => a.startsWith('--repo='));
  const repo = repoArg
    ? repoArg.slice('--repo='.length)
    : (repoIndex >= 0 && args[repoIndex + 1] && !args[repoIndex + 1].startsWith('--') ? args[repoIndex + 1] : null);

  const nodeArg = args.find((a) => a.startsWith('--node='));
  const nodeIndex = args.indexOf('--node');
  const node = nodeArg
    ? nodeArg.slice('--node='.length)
    : (nodeIndex >= 0 && args[nodeIndex + 1] && !args[nodeIndex + 1].startsWith('--') ? args[nodeIndex + 1] : null);

  try {
    const res = await generateWiki({
      repo,
      force,
      dryRun,
      node,
      onProgress: (msg) => {
        if (!json) console.log(`  ▶ ${msg}`);
      },
    });

    if (json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(`\n${res.message}\n`);
    } else {
      console.log(`\n✔ Started ${res.mode} job ${res.job} for ${res.repoName} (Metaharness chooses the harness and model)`);
      console.log(`  Log: ${res.log}`);
      console.log(`  Then: ${res.next}\n`);
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki generate error: ${err.message}`);
    process.exitCode = 1;
  }
}

import { runOpenWikiIngest } from "./src/ingest.mjs";

async function ingestCommand(args) {
  const json = args.includes('--json');
  try {
    const result = await runOpenWikiIngest(args);
    if (json && !args.some(arg => arg === '--help' || arg === '-h')) console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    if (json) console.log(JSON.stringify({ ok: false, error: error.message }));
    else console.error(`OpenWiki ingest error: ${error.message}`);
    process.exitCode = 1;
  }
}

/**
 * OpenWiki's own settings: the wiki job timeout and the exclusion list.
 * Metaharness chooses each wiki job's harness and model.
 */
async function configCommand(args) {
  const json = args.includes('--json');
  const cleanArgs = args.filter((a) => a !== '--json');
  const verb = cleanArgs[0] || 'show';

  try {
    if (verb === 'show') {
      const config = loadOpenWikiConfig();
      const configPath = resolveConfigPath();
      const payload = { ok: true, path: configPath, config };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`\nOpenWiki Configuration (${configPath}):`);
        console.log(`  Job timeout (ms): ${config.timeout_ms}`);
        console.log(`  Excluded roots  : ${(config.exclude || []).length}`);
        console.log('  Harness, model  : chosen by Metaharness for each wiki job\n');
      }
      return;
    }

    if (verb === 'get') {
      const key = cleanArgs[1];
      if (!key) {
        throw new Error('Key argument required: openwiki config get <key>');
      }
      if (!ALLOWED_CONFIG_KEYS.includes(key)) {
        throw new Error(`Unknown configuration key '${key}'. Allowed: ${ALLOWED_CONFIG_KEYS.join(', ')}`);
      }
      const config = loadOpenWikiConfig();
      const value = config[key];
      if (json) console.log(JSON.stringify({ ok: true, key, value }));
      else console.log(value);
      return;
    }

    if (verb === 'set') {
      const key = cleanArgs[1];
      const value = cleanArgs[2];
      if (!key || value === undefined) {
        throw new Error('Key and value required: openwiki config set <key> <value>');
      }
      const updated = setOpenWikiConfigValue(key, value);
      const payload = { ok: true, key, value: updated[key], config: updated };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else console.log(`OpenWiki configuration updated: ${key} = ${updated[key]}`);
      return;
    }

    if (verb === 'reset') {
      const reset = resetOpenWikiConfig();
      const payload = { ok: true, message: 'Configuration reset to defaults', config: reset };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else console.log('OpenWiki configuration reset to defaults');
      return;
    }

    throw new Error(`Unknown config action '${verb}'. Supported verbs: show, get, set, reset`);
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki config error: ${err.message}`);
    process.exitCode = 1;
  }
}

async function loadScheduleCore() {
  const root = process.env.TR_PACKAGE_ROOT;
  if (!root) throw new Error('Run through total-recall openwiki schedule');
  const load = (module) => import(pathToFileURL(path.join(root, 'src', 'core', module)).href);
  const [loader, store, mesh] = await Promise.all([load('plugin-loader.mjs'), load('plugin-store.mjs'), load('mesh.mjs')]);
  return { getPlugin: loader.getPlugin, readPluginRecord: store.readPluginRecord, patchPluginRecord: store.patchPluginRecord, getMeshSelf: mesh.getMeshSelf };
}

/**
 * Where the weekly refresh runs. Like other selected-node tasks, the placement is
 * task_nodes['auto-refresh'] in this plugin's record; with none, the task stays idle.
 * Pick the node that holds the repository checkouts.
 */
export async function scheduleCommand(args = [], { core = null } = {}) {
  const json = args.includes('--json');
  const usage = 'Usage: total-recall openwiki schedule [--task auto-refresh] [--node <mesh hostname>|--node self|--off] [--json]';
  try {
    if (args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
    const nodeIndex = args.indexOf('--node');
    const nodeArg = nodeIndex >= 0 ? args[nodeIndex + 1] : null;
    if (nodeIndex >= 0 && (!nodeArg || nodeArg.startsWith('--'))) throw new Error(usage);
    const taskIndex = args.indexOf('--task');
    const taskName = taskIndex < 0 ? 'auto-refresh' : args[taskIndex + 1];
    if (taskName !== 'auto-refresh') throw new Error(usage);
    const off = args.includes('--off');
    if (off && nodeArg) throw new Error(usage);
    const owner = core || await loadScheduleCore();
    const plugin = owner.getPlugin('openwiki');
    if (!plugin?.valid) throw new Error('Install a valid OpenWiki plugin first');
    const record = owner.readPluginRecord(plugin) || {};
    const task = plugin.manifest?.tasks?.find((entry) => entry.command === taskName) || null;
    let node = record.task_nodes?.[taskName] || null;
    if (off || nodeArg) {
      node = off ? null : nodeArg === 'self' ? owner.getMeshSelf()?.hostname || null : nodeArg;
      if (!off && !node) throw new Error('This machine has no mesh hostname; name the node with --node <hostname>');
      const taskNodes = { ...(record.task_nodes || {}) };
      if (node) taskNodes[taskName] = node;
      else delete taskNodes[taskName];
      await owner.patchPluginRecord(plugin, { task_nodes: taskNodes });
    }
    // Metaharness chooses each wiki job's harness and model; nothing here pins one.
    const payload = { ok: true, task: taskName, schedule: task?.schedule || null, placement: task?.placement || null, node, ready: Boolean(node) };
    if (json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`OpenWiki weekly refresh: ${node ? `runs on ${node}` : 'idle (no node selected)'} at "${payload.schedule}"`);
      console.log('  Wiki jobs: meta-harness orchestrate (Metaharness chooses the harness and model)');
    }
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki schedule: ${err.message}`);
    process.exitCode = 1;
  }
}

/**
 * List, add or remove repositories the refresh never touches. Takes registered
 * project names or absolute paths; with none, lists the current exclusions.
 */
export async function excludeCommand(args = [], { read = readProjects, load = loadOpenWikiConfig, save = setExcludedRoots } = {}) {
  const json = args.includes('--json');
  const usage = 'Usage: total-recall openwiki exclude [<name|absolute path>...] [--remove] [--json]';
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
  const remove = args.includes('--remove');
  const targets = args.filter((a) => !a.startsWith('--'));
  try {
    if (remove && !targets.length) throw new Error(usage);
    let roots = load().exclude || [];
    if (targets.length) {
      let projects = [];
      try { projects = read({ exclude: [] }); } catch { projects = []; }
      const chosen = [];
      for (const target of targets) {
        const matches = projects.filter((p) => p.name === target || (path.isAbsolute(target) && path.resolve(p.root) === path.resolve(target)));
        if (matches.length > 1) throw new Error(`${target} names ${matches.length} registered projects; pass its absolute path`);
        if (matches.length === 1) chosen.push(path.resolve(matches[0].root));
        else if (path.isAbsolute(target)) chosen.push(path.resolve(target));
        else throw new Error(`${target} is not a registered project name or an absolute path`);
      }
      roots = save(remove ? roots.filter((root) => !chosen.includes(root)) : [...roots, ...chosen]).exclude;
    }
    const payload = { ok: true, changed: targets.length > 0, exclude: roots };
    if (json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(`OpenWiki never refreshes ${roots.length} ${roots.length === 1 ? 'repository' : 'repositories'}${roots.length ? ':' : '.'}`);
      for (const root of roots) console.log(`  ${root}`);
    }
    return payload;
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki exclude: ${err.message}`);
    process.exitCode = 1;
  }
}

async function autoRefreshCommand(args = []) {
  return refreshCommand(args.includes('--apply') ? [...args] : ['--apply', ...args]);
}

const IMPLEMENTED = {};
IMPLEMENTED.context = async args => {
  if (args.includes('--help') || args.includes('-h')) { console.log('Usage: total-recall openwiki context <task> [--json]'); return; }
  try {
    if (args.some(arg => arg.startsWith('--') && arg !== '--json')) throw new Error('context accepts a task and --json');
    const task = args.filter(arg => arg !== '--json').join(' ').trim();
    if (!task) throw new Error('context requires a task');
    const result = await retrieveContext({ task });
    console.log(args.includes('--json') ? JSON.stringify({ ok: true, ...result }) : result.candidates.map(row => `${row.source.path}:${row.source.startLine}-${row.source.endLine}\n${row.text}`).join('\n\n'));
  } catch (error) { console.log(JSON.stringify({ ok: false, error: error.message })); process.exitCode = 1; }
};
IMPLEMENTED.probe = probeCommand;
IMPLEMENTED.hubs = hubsCommand;
IMPLEMENTED.ingest = ingestCommand;
IMPLEMENTED.bootstrap = runBootstrapCommand;
IMPLEMENTED.refresh = refreshCommand;
IMPLEMENTED['auto-refresh'] = autoRefreshCommand;
IMPLEMENTED.autorefresh = autoRefreshCommand;
IMPLEMENTED.config = configCommand;
IMPLEMENTED.schedule = scheduleCommand;
IMPLEMENTED.exclude = excludeCommand;
IMPLEMENTED.search = searchCommand;
IMPLEMENTED.graph = graphCommand;
IMPLEMENTED.lint = lintCommand;
IMPLEMENTED.generate = generateCommand;

export async function run(argv = process.argv) {
  let rawArgs = Array.isArray(argv) && argv.length > 0 ? [...argv] : process.argv.slice(2);
  while (rawArgs.length > 0 && (
    rawArgs[0].endsWith('node') ||
    rawArgs[0].endsWith('total-recall') ||
    rawArgs[0].endsWith('cli.mjs') ||
    rawArgs[0] === 'openwiki'
  )) {
    rawArgs.shift();
  }

  const sub = rawArgs[0] || "status";
  const json = rawArgs.includes("--json");

  if (sub === "status") {
    const status = {
      plugin: "openwiki",
      implemented: Object.keys(IMPLEMENTED),
      generation: 'Metaharness background jobs; Metaharness chooses the harness and model',
    };
    if (json) console.log(JSON.stringify(status, null, 2));
    else {
      console.log(`OpenWiki: implemented subcommands: ${status.implemented.join(", ")}`);
      console.log(`Generation: ${status.generation}`);
    }
    return;
  }

  if (sub === "help" || sub === "--help" || sub === "-h") {
    console.log(`
  OpenWiki — Multi-repo knowledge graph and documentation wiki engine

  Usage:
    total-recall openwiki <subcommand> [options]

  Subcommands:
    status                    Show OpenWiki plugin status
    probe [--json]            Check subsystem health
    hubs [--all-vaults] [--node <node>] [--json]
                              List indexed documentation hubs across workspace, all vaults, or mesh
    search <query> [--all-vaults] [--node <node>] [--limit <n>] [--json]
                              Evidence passage search across knowledge hubs and vaults
    context <task> [--json]    Task evidence with useful linked vicinity, provenance and freshness
    graph [--all-vaults] [--node <node>] [--format json|mermaid|dot] [--json]
                              Extract knowledge graph topology, nodes, and inter-hub links
    generate [--repo <name>] [--force] [--dry-run] [--node <node>] [--json]
                              Start a background wiki job (creates the wiki when there is none);
                              the next refresh --apply collects it
    lint [--all-vaults] [--node <node>] [--json]
                              Validate link integrity, dead targets, and orphaned hubs
    ingest <path> [options]   Ingest Markdown files into knowledge graph
    bootstrap --brain <path> [--project-root <path>] [--dry-run] [--json]
                              Create missing plugin-owned documentation pages
    refresh [--repo <name>] [--apply [--concurrency <n>]] [--force] [--json]
                              Report which registered projects' generated pages are stale;
                              --apply collects finished wiki jobs and starts one for each
                              stale wiki (writes openwiki/ only). Never creates a wiki: use generate
    exclude [<name|path>...] [--remove] [--json]
                              List, add or remove repositories the refresh never touches
    auto-refresh [--repo <name>] [--force] [--json]
                              Automated daemon trigger to regenerate stale pages across repositories
    config [show|get <key>|set <key> <value>|reset] [--json]
                              Show or set the wiki job timeout; Metaharness chooses
                              the harness and model
    schedule [--node <node>|--off] [--json]
                              Choose the node that runs the weekly refresh
`);
    return;
  }

  if (Object.hasOwn(IMPLEMENTED, sub)) return IMPLEMENTED[sub](rawArgs.slice(1));

  if (json) console.log(JSON.stringify({ ok: false, error: `OpenWiki operation is not implemented: ${sub}` }));
  console.error(`OpenWiki: "${sub}" is not implemented.`);
  process.exitCode = 2;
}

if (process.argv[1] && (process.argv[1].endsWith('cli.mjs') || process.argv[1].endsWith('tr-plugin-openwiki'))) {
  run(process.argv);
}

export default run;
