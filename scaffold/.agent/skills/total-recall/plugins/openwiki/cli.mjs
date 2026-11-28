#!/usr/bin/env node
/**
 * OpenWiki CLI Handler
 * Executed via: npx total-recall openwiki <subcommand>
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runBootstrapCommand } from './src/bootstrap.mjs';
import { CREDIT_REFUSAL, NO_MODEL, describeRetention, hasWiki, isDue, readProjects, refreshProject, refreshProjectAsync, resolveKey, staleness } from './src/refresh.mjs';

const DEFAULT_REPO_CONCURRENCY = 2;
import { watchUpstream, propagateUpdates, readUpstreamState, bundledGeneratorVersion } from './src/upstream-watcher.mjs';
import { loadOpenWikiConfig, setOpenWikiConfigValue, resetOpenWikiConfig, resolveConfigPath, setExcludedRoots, ALLOWED_CONFIG_KEYS, ALLOWED_PROVIDERS } from './src/config.mjs';
import { discoverAllHubs } from './src/mesh-vaults.mjs';
import { searchWikiHubs } from './src/search.mjs';
import { buildKnowledgeGraph } from './src/graph.mjs';
import { credentialNameForProvider, getTokenStatus, setTokenValue } from './src/token.mjs';
import { lintWikiHubs } from './src/lint.mjs';
import { generateWiki } from './src/generate.mjs';
import { retrieveContext } from './src/context-provider.mjs';
import { refreshDiagnostics } from './src/refresh-diagnostics.mjs';

/**
 * Regenerate the generated pages of every registered project that carries them.
 *
 * Fleet-wide by design: the plugin ships from the shared brain, so one
 * implementation covers every repository and every node that resolves it.
 * Defaults to a report; --apply performs the refreshes, because regenerating a
 * repository's documentation is a write to that repository.
 */
// OpenRouter answers 402 when the balance cannot cover a request.

export async function refreshCommand(args, {
  read = readProjects, dueFor = isDue, refresh = refreshProjectAsync,
  getKey = resolveKey, configFor = loadOpenWikiConfig, clock = Date.now,
} = {}) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: total-recall openwiki refresh [--repo <name>] [--apply [--budget-ms <n>]] [--force] [--diagnostics [--slot <local-minute>]] [--json]');
    return;
  }
  const json = args.includes('--json');
  const apply = args.includes('--apply');
  const force = args.includes('--force');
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
    let state;
    try {
      state = dueFor(project, { force });
    } catch (err) {
      reports.push({ ...project, action: 'failed', reason: err.message });
      continue;
    }
    if (!state.due) {
      if (state.excluded) {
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
  let payloadBudgetNote = null;
  if (apply && due.length) {
    const config = configFor();
    if (!String(config.model || '').trim()) {
      if (json) console.log(JSON.stringify({ ok: false, error: NO_MODEL, reports }));
      else console.error(`OpenWiki refresh: ${NO_MODEL}`);
      process.exitCode = 1;
      return;
    }
    const { key, from } = getKey({ provider: config.provider });
    if (!key) {
      const keyName = credentialNameForProvider(config.provider);
      const error = `No model credential for provider '${config.provider}'. Save via: total-recall auth secret set ${keyName} --stdin`;
      if (json) console.log(JSON.stringify({ ok: false, error, reports }));
      else console.error(`OpenWiki refresh: ${error}`);
      process.exitCode = 1;
      return;
    }
    // Repositories refreshed at once. Each one is a separate paid generator run, so
    // the default stays low; OpenWiki's own page concurrency is left at its default.
    const concurrencyArg = args.find((a) => a.startsWith('--concurrency='));
    const concurrencyIndex = args.indexOf('--concurrency');
    const concurrency = Math.max(1, parseInt(
      concurrencyArg ? concurrencyArg.slice('--concurrency='.length) : (concurrencyIndex >= 0 ? args[concurrencyIndex + 1] : String(DEFAULT_REPO_CONCURRENCY)),
      10
    ) || DEFAULT_REPO_CONCURRENCY);

    // A scheduled run passes the time it has left before the task runner kills
    // it. A generation started without room to finish is killed part-way, marked
    // interrupted and paid for again on the next attempt, so none is started.
    const budgetArg = args.find((a) => a.startsWith('--budget-ms='));
    const budgetIndex = args.indexOf('--budget-ms');
    const budgetMs = Number(budgetArg ? budgetArg.slice('--budget-ms='.length) : (budgetIndex >= 0 ? args[budgetIndex + 1] : NaN));
    const generationMs = Number.isInteger(config.timeout_ms) ? config.timeout_ms : 300000;
    const dispatchStarted = clock();
    let stopReason = null;

    if (!json) {
      console.log(`OpenWiki refresh (apply): dispatching ${due.length} projects with concurrency ${concurrency}${Number.isFinite(budgetMs) ? ` within ${Math.round(budgetMs / 1000)}s` : ''}`);
    }

    let queueIndex = 0;
    let completedCount = 0;
    const worker = async () => {
      while (queueIndex < due.length) {
        if (!stopReason && Number.isFinite(budgetMs) && clock() - dispatchStarted + generationMs > budgetMs) {
          stopReason = `not started: fewer than ${Math.round(generationMs / 1000)}s left in this run's ${Math.round(budgetMs / 1000)}s budget`;
        }
        if (stopReason) break;
        const itemIndex = queueIndex++;
        const entry = due[itemIndex];
        const mode = entry.mode || (entry.uninitialized ? 'init' : 'update');
        if (!json) {
          console.log(`[${itemIndex + 1}/${due.length}] ▶ ${entry.name.padEnd(28)} starting ${mode}...`);
        }
        let result;
        try {
          result = await refresh(
            { name: entry.name, root: entry.root },
            { key, model: config.model, provider: config.provider, timeoutMs: config.timeout_ms }
          );
        } catch (error) {
          result = { action: 'failed', reason: error.message.split(key).join('[REDACTED]') };
        }
        completedCount++;
        if (!stopReason && CREDIT_REFUSAL.test(String(result.reason || ''))) {
          stopReason = `not started: the provider refused ${entry.name} for credit; add credit, then refresh again`;
        }
        const index = reports.findIndex((r) => r.root === entry.root);
        reports[index] = { ...reports[index], ...result, credential: from };
        if (!json) {
          const duration = Math.round((result.durationMs || 0) / 1000);
          const icon = ['failed', 'partial'].includes(result.action) ? '✖' : '✔';
          console.log(`[${completedCount}/${due.length}] ${icon} ${entry.name.padEnd(28)} ${result.action} (${duration}s)${result.reason ? ` — ${result.reason}` : ''}`);
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, due.length) }, () => worker());
    await Promise.all(workers);
    for (const entry of due.slice(queueIndex)) {
      const index = reports.findIndex((r) => r.root === entry.root);
      reports[index] = { ...reports[index], action: 'deferred', reason: stopReason };
    }
    if (stopReason && queueIndex < due.length) payloadBudgetNote = `${due.length - queueIndex} project(s) ${stopReason}.`;
  }

  const failed = reports.filter((r) => r.action === 'failed');
  const partial = reports.filter((r) => r.action === 'partial');
  const payload = {
    ok: failed.length === 0 && partial.length === 0,
    applied: apply,
    retention: describeRetention(),
    note: payloadBudgetNote,
    counts: {
      registered: projects.length,
      withPages: reports.filter((r) => !['skipped', 'excluded'].includes(r.action) && !r.uninitialized).length,
      due: due.length,
      uninitialized: reports.filter((r) => r.uninitialized).length,
      excluded: reports.filter((r) => r.action === 'excluded').length,
      refreshed: reports.filter((r) => r.action === 'refreshed' || r.action === 'initialized').length,
      failed: failed.length,
      partial: partial.length,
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
    for (const r of [...reports].sort((a, b) => Number(['failed', 'partial'].includes(a.action)) - Number(['failed', 'partial'].includes(b.action)))) {
      if (r.action === 'current' || r.action === 'excluded') continue;
      const age = r.action === 'skipped' ? 'outside repository generation' : r.generationTime ? `generated ${r.generationTime} at ${r.generationCommit}` : r.uninitialized ? 'no finished wiki' : (r.generatedAt ? `last attempt ${r.generatedAt}; generation commit unknown` : 'never generated');
      console.log(`  ${r.action.padEnd(9)} ${r.name.padEnd(28)} ${age}${Number.isFinite(r.commitsSince) && r.commitsSince !== Infinity ? `, ${r.commitsSince} commits since` : ''}${r.reason ? ` — ${r.reason}` : ''}`);
    }
    if (payloadBudgetNote) console.log(payloadBudgetNote);
    if (!apply && due.length) console.log('Re-run with --apply to regenerate. Pages are a projection; vault content is never touched.');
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

async function tokenCommand(args) {
  const json = args.includes("--json");
  const verb = args.find((a) => !a.startsWith('--')) || 'status';

  try {
    if (verb === 'status') {
      const res = getTokenStatus();
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log('\nOpenWiki Token Status (Total Recall Auth Store):');
        for (const [provider, t] of Object.entries(res.tokens)) {
          const icon = t.configured ? '✔' : '✖';
          console.log(`  ${icon} ${provider.padEnd(12)} : ${t.key} (${t.status})`);
        }
        console.log('\nTo set a token: total-recall openwiki token set <openrouter|anthropic|google> --stdin\n');
      }
      return;
    }

    if (verb === 'set') {
      const [, provider, ...extra] = args.filter(arg => arg !== '--json' && arg !== '--stdin');
      if (!args.includes('--stdin') || !provider || extra.length) {
        throw new Error('Use openwiki token set <provider> --stdin with the credential on standard input');
      }
      const value = fs.readFileSync(0, 'utf8');
      const res = setTokenValue(provider, value);
      if (json) console.log(JSON.stringify(res, null, 2));
      else console.log(`✔ ${res.message}`);
      return;
    }

    throw new Error(`Unknown token action '${verb}'. Supported: status, set`);
  } catch (err) {
    if (json) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`OpenWiki token error: ${err.message}`);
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
      console.log(`\n✔ Generated documentation for ${res.repoName} (${Math.round((res.durationMs || 0)/1000)}s) via ${res.generatorVia}`);
      console.log(`  Output: ${res.outputDir}\n`);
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
 * Surveillance command for monitoring the upstream open-source OpenWiki package.
 */
async function watchCommand(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: total-recall openwiki watch [--check-only] [--announce|--no-announce] [--propagate] [--json]');
    return;
  }
  const json = args.includes('--json');
  const checkOnly = args.includes('--check-only');
  const announce = args.includes('--announce') || (!checkOnly && !args.includes('--no-announce'));
  const propagate = args.includes('--propagate');

  const payload = await watchUpstream({ checkOnly, announce, propagate });
  const { status, announcement, propagation } = payload;

  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log('\nOpenWiki Upstream Watcher:');
    console.log(`  Active Recorded Version : v${status.currentVersion}`);
    console.log(`  Latest Upstream Version : v${status.latestVersion}`);
    console.log(`  Update Available        : ${status.updateAvailable ? 'YES (Increment Detected)' : 'No (Current)'}`);
    if (status.releaseNotesUrl) {
      console.log(`  Release Notes           : ${status.releaseNotesUrl}`);
    }
    if (announcement?.announced) {
      console.log(`  Operator Announcement   : Accepted by alert owner`);
    }
    if (status.error) console.log(`  Upstream Check          : ${status.error}`);
    if (announcement?.error) console.log(`  Operator Announcement   : Failed (${announcement.error})`);
    if (propagation) {
      console.log(`  Fleet Propagation       : ${propagation.ok ? 'Completed' : 'Failed'} (${propagation.updatedCount} projects updated)`);
      if (propagation.error) console.log(`  Propagation Error       : ${propagation.error}`);
    }
    console.log('');
  }

  if (!payload.ok) process.exitCode = 1;
}

/**
 * Propagate updated generator across registered repositories.
 */
async function propagateCommand(args) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
  Usage:
    total-recall openwiki propagate [options]

  Options:
    --repo <name>    Limit propagation to a specific repository
    --force          Force regeneration even if not due
    --dry-run        Preview propagation actions without writing
    --json           Output result as JSON
    --help, -h       Show this help
`);
    return;
  }
  const json = args.includes('--json');
  const force = args.includes('--force');
  const dryRun = args.includes('--dry-run');
  const repoIndex = args.indexOf('--repo');
  const onlyArg = args.find((a) => a.startsWith('--repo='));
  const repo = onlyArg
    ? onlyArg.slice('--repo='.length)
    : (repoIndex >= 0 && args[repoIndex + 1] && !args[repoIndex + 1].startsWith('--') ? args[repoIndex + 1] : null);

  const result = await propagateUpdates({ repo, force, dryRun });

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`\nOpenWiki Fleet Propagation (${dryRun ? 'DRY RUN' : 'APPLY'}):`);
    console.log(`  Eligible Repositories : ${result.eligibleCount || 0}`);
    console.log(`  Updated Repositories  : ${result.updatedCount || 0}`);
    console.log(`  Failed Repositories   : ${result.failedCount || 0}`);
    console.log(`  Partial Repositories  : ${result.partialCount || 0}`);
    console.log(`  Incomplete Repositories: ${result.incompleteCount || 0}`);
    if (result.error) console.log(`  Error                 : ${result.error}`);
    if (Array.isArray(result.reports)) {
      for (const r of result.reports) {
        console.log(`  • ${r.name}: ${r.action}${r.reason ? ` — ${r.reason}` : ''}`);
      }
    }
    console.log('');
  }

  if (!result.ok) process.exitCode = 1;
}

/**
 * Configure OpenWiki generation parameters and cheap model routing.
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
        console.log(`  Provider        : ${config.provider}`);
        console.log(`  Model           : ${config.model || 'not set (refreshes stop until one is chosen)'}`);
        console.log(`  Fallback Model  : ${config.fallback_model || 'not set'}`);
        console.log(`  Max Tokens      : ${config.max_tokens}`);
        console.log(`  Timeout (ms)    : ${config.timeout_ms}\n`);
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

/**
 * The scheduled run. The Automations runner kills it at the task's declared
 * timeout_ms, so it dispatches only generations that can finish a minute
 * before that.
 */
export function autoRefreshBudgetMs(manifestPath = new URL('./plugin.json', import.meta.url)) {
  let timeout = null;
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    timeout = manifest.tasks?.find((task) => task.command === 'auto-refresh')?.timeout_ms ?? null;
  } catch { /* no readable manifest: use the runner's own limit */ }
  return Math.max(60000, (Number.isInteger(timeout) ? timeout : 600000) - 60000);
}

async function loadScheduleCore() {
  const root = process.env.TR_PACKAGE_ROOT;
  if (!root) throw new Error('Run through total-recall openwiki schedule');
  const load = (module) => import(pathToFileURL(path.join(root, 'src', 'core', module)).href);
  const [loader, store, mesh] = await Promise.all([load('plugin-loader.mjs'), load('plugin-store.mjs'), load('mesh.mjs')]);
  return { getPlugin: loader.getPlugin, readPluginRecord: store.readPluginRecord, patchPluginRecord: store.patchPluginRecord, getMeshSelf: mesh.getMeshSelf };
}

/**
 * Where the nightly refresh runs. Like other selected-node tasks, the placement is
 * task_nodes['auto-refresh'] in this plugin's record; with none, the task stays idle.
 * Pick the node that holds the repository checkouts.
 */
export async function scheduleCommand(args = [], { core = null, config = loadOpenWikiConfig } = {}) {
  const json = args.includes('--json');
  const usage = 'Usage: total-recall openwiki schedule [--task auto-refresh|watch] [--node <mesh hostname>|--node self|--off] [--json]';
  try {
    if (args.includes('--help') || args.includes('-h')) { console.log(usage); return; }
    const nodeIndex = args.indexOf('--node');
    const nodeArg = nodeIndex >= 0 ? args[nodeIndex + 1] : null;
    if (nodeIndex >= 0 && (!nodeArg || nodeArg.startsWith('--'))) throw new Error(usage);
    const taskIndex = args.indexOf('--task');
    const taskName = taskIndex < 0 ? 'auto-refresh' : args[taskIndex + 1];
    if (taskName !== 'auto-refresh' && taskName !== 'watch') throw new Error(usage);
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
    const refresh = taskName === 'auto-refresh';
    const model = refresh ? config().model || null : null;
    const payload = { ok: true, task: taskName, schedule: task?.schedule || null, placement: task?.placement || null, node, model, ready: Boolean(node && (!refresh || model)) };
    if (json) console.log(JSON.stringify(payload, null, 2));
    else {
      const label = refresh ? 'nightly refresh' : 'release watcher';
      console.log(`OpenWiki ${label}: ${node ? `runs on ${node}` : 'idle (no node selected)'} at "${payload.schedule}"`);
      if (refresh) console.log(`  Model: ${model || `not set — ${NO_MODEL}`}`);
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
  const forwardArgs = args.includes('--apply') ? [...args] : ['--apply', ...args];
  if (!forwardArgs.some((a) => a === '--budget-ms' || a.startsWith('--budget-ms='))) {
    forwardArgs.push(`--budget-ms=${autoRefreshBudgetMs()}`);
  }
  return refreshCommand(forwardArgs);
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
IMPLEMENTED.watch = watchCommand;
IMPLEMENTED.propagate = propagateCommand;
IMPLEMENTED.config = configCommand;
IMPLEMENTED.schedule = scheduleCommand;
IMPLEMENTED.exclude = excludeCommand;
IMPLEMENTED.search = searchCommand;
IMPLEMENTED.graph = graphCommand;
IMPLEMENTED.token = tokenCommand;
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
    const upstream = readUpstreamState();
    const status = {
      plugin: "openwiki",
      implemented: Object.keys(IMPLEMENTED),
      generatorVersion: bundledGeneratorVersion(),
      upstream: {
        recordedVersion: upstream.currentRecordedVersion,
        latestVersion: upstream.latestKnownVersion,
        lastChecked: upstream.lastCheckedAt,
        lastPropagated: upstream.lastPropagatedAt
      }
    };
    if (json) console.log(JSON.stringify(status, null, 2));
    else {
      console.log(`OpenWiki: implemented subcommands: ${status.implemented.join(", ")}`);
      console.log(`Bundled generator: ${status.generatorVersion || 'unavailable'}`);
      console.log(`Upstream Status: recorded v${status.upstream.recordedVersion}, latest v${status.upstream.latestVersion}`);
    }
    return;
  }

  if (sub === "help" || sub === "--help" || sub === "-h") {
    console.log(`
  OpenWiki — Multi-repo knowledge graph and documentation wiki engine

  Usage:
    total-recall openwiki <subcommand> [options]

  Subcommands:
    status                    Show OpenWiki plugin and upstream status
    probe [--json]            Check subsystem health
    hubs [--all-vaults] [--node <node>] [--json]
                              List indexed documentation hubs across workspace, all vaults, or mesh
    search <query> [--all-vaults] [--node <node>] [--limit <n>] [--json]
                              Evidence passage search across knowledge hubs and vaults
    context <task> [--json]    Task evidence with useful linked vicinity, provenance and freshness
    graph [--all-vaults] [--node <node>] [--format json|mermaid|dot] [--json]
                              Extract knowledge graph topology, nodes, and inter-hub links
    generate [--repo <name>] [--force] [--dry-run] [--node <node>] [--json]
                              Targeted on-demand documentation generation
    token [status|set <provider> --stdin] [--json]
                              Check or securely configure Total Recall secrets store keys
    lint [--all-vaults] [--node <node>] [--json]
                              Validate link integrity, dead targets, and orphaned hubs
    ingest <path> [options]   Ingest Markdown files into knowledge graph
    bootstrap --brain <path> [--project-root <path>] [--dry-run] [--json]
                              Create missing plugin-owned documentation pages
    refresh [--repo <name>] [--apply] [--force] [--json]
                              Report which registered projects' generated pages are stale;
                              --apply regenerates stale pages (writes openwiki/ only).
                              Never creates a wiki: use generate for that
    exclude [<name|path>...] [--remove] [--json]
                              List, add or remove repositories the refresh never touches
    auto-refresh [--repo <name>] [--force] [--json]
                              Automated daemon trigger to regenerate stale pages across repositories
    config [show|get <key>|set <key> <value>|reset] [--json]
                              Configure generator provider, model, tokens, and timeout
    watch [--check-only] [--announce] [--propagate] [--json]
                              Watch upstream OpenWiki repository and announce new versions
    propagate [--repo <name>] [--force] [--dry-run] [--json]
                              Propagate updated generator across registered repositories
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
