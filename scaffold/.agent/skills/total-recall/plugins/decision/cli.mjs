#!/usr/bin/env node
/**
 * Decision CLI Handler
 * Executed via: npx total-recall decision <subcommand>
 * Subcommands: status, run, compose, sets (list|show|validate), log, test
 * Exit codes: 0 ok, 1 usage, 2 not configured, 3 API failure, 4 abstained
 */
import { requestConfiguredDecision } from './src/client.mjs';
import { resolveConfigs, configuredCredential } from './src/config.mjs';
import { DecisionFailure } from './src/failures.mjs';
import { applyGates } from './src/gates.mjs';
import { validateQuestionSet, parseQuestionSet, recordDecisionEvent, readDecisionEvents, hashState, providerDecisionEvent, fallbackDecisionEvent } from './src/store.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const VERSION = JSON.parse(fs.readFileSync(new URL('./plugin.json', import.meta.url), 'utf8')).version;

function resolveVaultDir() {
  if (process.env.DECISION_VAULT) return process.env.DECISION_VAULT;
  const cwdVault = path.join(process.cwd(), 'vault');
  if (fs.existsSync(cwdVault)) return cwdVault;
  const agentVault = path.join(process.cwd(), '.agent', 'skills', 'total-recall', 'memory-vault');
  if (fs.existsSync(agentVault)) return agentVault;
  return cwdVault;
}

function loadQuestionSet(setId) {
  if (typeof setId !== 'string' || !/^[a-z0-9_-]+$/.test(setId)) return null;
  const vaultDir = resolveVaultDir();
  const candidates = [
    path.join(vaultDir, 'decisions', setId + '.md'),
    path.join(process.cwd(), setId + '.md'),
    path.join(process.cwd(), 'vault', 'decisions', setId + '.md'),
  ];
  for (const fp of candidates) {
    if (fs.existsSync(fp)) {
      const parsed = parseQuestionSet(fs.readFileSync(fp, 'utf8'));
      if (parsed.ok) return parsed.data;
    }
  }
  return null;
}

function listQuestionSets() {
  const dir = path.join(resolveVaultDir(), 'decisions');
  if (!fs.existsSync(dir)) return [];
  const sets = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.md')) continue;
    try {
      const parsed = parseQuestionSet(fs.readFileSync(path.join(dir, file), 'utf8'));
      if (parsed.ok) {
        sets.push({ id: parsed.data.id, file, questions: Object.keys(parsed.data.questions), gates: parsed.data.gates, fallback: parsed.data.fallback, owner: parsed.data.owner });
      }
    } catch { /* skip */ }
  }
  return sets;
}

function parseJsonArg(raw) {
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* not inline */ }
  const fp = path.resolve(raw);
  if (fs.existsSync(fp)) try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { /* not json */ }
  return null;
}

function fail(msg, json, code, errorCode, diagnostic) {
  if (json) console.log(JSON.stringify({ ok: false, error: msg, ...(errorCode ? { error_code: errorCode } : {}), ...(diagnostic ? { diagnostic } : {}) }));
  else console.error('Error: ' + msg);
  process.exitCode = code || 1;
}

function failDecision(reason, json, exitCode) {
  const error = reason instanceof DecisionFailure ? reason : new DecisionFailure(reason);
  return fail(error.message, json, exitCode, error.code, error.diagnostic);
}

function recordOutcome(event) {
  try { recordDecisionEvent(resolveVaultDir(), event); }
  catch { throw new DecisionFailure('ledger_write_failed'); }
}

const CMD = {};

CMD.compose = async (subArgs, opts) => {
  const { values: { plugin, intent, brain, page, title } } = parseArgs({
    args: subArgs,
    options: {
      plugin: { type: 'string' },
      intent: { type: 'string' },
      brain: { type: 'string' },
      page: { type: 'string' },
      title: { type: 'string' },
    },
  });
  const namedPage = page !== undefined || title !== undefined;
  if (namedPage && (!page?.trim() || !title?.trim() || !brain?.trim())) {
    return fail('A saved page requires --page <id>, --title <title>, and --brain <id>.', opts.json, 1);
  }
  if (!plugin || !intent?.trim() || (brain !== undefined && !brain.trim())) {
    return fail('Use decision compose --plugin <id> --intent <request> [--brain <id>].', opts.json, 1);
  }
  if (!process.env.TR_PACKAGE_ROOT) return fail('Run this command through Total Recall with a configured dashboard connection.', opts.json, 2);
  const { callApi } = await import(pathToFileURL(path.join(process.env.TR_PACKAGE_ROOT, 'src/cli/api.mjs')).href);
  const { ok, body } = await callApi('POST', '/api/ui-chunks/compose', {
    data: JSON.stringify({ plugin, query: intent, brainId: brain, pageId: page, pageTitle: title }),
  });
  if (!ok) process.exitCode = 3;
  if (opts.json) return console.log(JSON.stringify({ ...body, ok }));
  if (!ok) return console.error(body?.error || 'The dashboard could not publish the view.');
  console.log('Published ' + body.path);
};

CMD.status = async (subArgs, opts) => {
  const targets = [...resolveConfigs(opts)];
  const selected = targets.find(target => target.config);
  if (!selected) throw targets[0].error;
  const profileChain = await Promise.all(targets.map(async ({ config, error, provider, model }) => {
    if (error) return { provider, model, error_code: error.code };
    let hasKey = null;
    try { hasKey = await configuredCredential(config, true); } catch { /* metadata unavailable */ }
    return { provider, model, endpoint: config.endpoint, has_key: hasKey };
  }));
  const { config } = selected;
  const vaultDir = resolveVaultDir();
  const sets = listQuestionSets();
  const hasKey = profileChain.some(target => target.has_key === true) ? true
    : profileChain.some(target => target.has_key === null) ? null : false;
  const keySrc = hasKey ? 'auth' : null;
  const out = { plugin: 'decision', version: VERSION, configured: true, model: config.model, provider: config.provider, profile: config.profile, profile_chain: config.profile ? profileChain : [], endpoint: config.endpoint, vault_dir: vaultDir, has_key: hasKey, key_source: keySrc, question_sets: sets.length, implemented_commands: Object.keys(CMD) };
  if (opts.json) return console.log(JSON.stringify(out));
  console.log('Decision Plugin Status\n───────────────────────');
  console.log('  Model:       ' + out.model);
  if (out.profile) {
    console.log('  Profile:     ' + out.profile);
    for (const [index, target] of profileChain.entries()) {
      console.log('    ' + (index + 1) + '. ' + target.provider + ':' + target.model + (target.error_code ? ' (' + target.error_code + ')' : ''));
    }
  }
  console.log('  Endpoint:    ' + out.endpoint);
  console.log('  API Key:     ' + (hasKey ? 'listed in auth' : hasKey === false ? 'not found' : 'metadata unavailable'));
  console.log('  Vault:       ' + vaultDir);
  console.log('  Sets:        ' + out.question_sets);
  console.log('  Commands:    ' + out.implemented_commands.join(', '));
};

CMD.run = async (subArgs, opts) => {
  const sidx = subArgs.indexOf('--state');
  const qidx = subArgs.indexOf('--questions');
  const setIdx = subArgs.indexOf('--set');
  let state = {};
  let questions = {};
  let set = null;
  if (setIdx !== -1 && subArgs[setIdx + 1]) {
    try { set = loadQuestionSet(subArgs[setIdx + 1]); }
    catch { return failDecision('question_set_unreadable', opts.json, 1); }
    if (!set) return failDecision('question_set_missing', opts.json, 1);
    questions = set.questions;
  } else if (qidx !== -1 && subArgs[qidx + 1]) {
    const parsed = parseJsonArg(subArgs[qidx + 1]);
    if (!parsed) return failDecision('questions_json_invalid', opts.json, 1);
    questions = parsed;
  }
  if (sidx !== -1 && subArgs[sidx + 1]) {
    const parsed = parseJsonArg(subArgs[sidx + 1]);
    if (!parsed) return failDecision('state_json_invalid', opts.json, 1);
    state = parsed;
  }
  if (!questions || typeof questions !== 'object' || Array.isArray(questions) || !Object.keys(questions).length || Object.values(questions).some(question => !question || !['choice', 'noul', 'score'].includes(question.type))) return failDecision('questions_invalid', opts.json, 1);
  if (typeof state !== 'object' || Array.isArray(state)) return failDecision('state_invalid', opts.json, 1);
  const decision = await requestConfiguredDecision({ ...opts, state, questions });
  if (!decision) {
    if (set && set.fallback) {
      const fallbackAnswers = Object.fromEntries(Object.keys(questions).map(k => [k, {
        choice: null,
        score: 0,
        noul: false,
        confidence: null,
        act: false,
      }]));
      const fallbackEvent = fallbackDecisionEvent(set, state, fallbackAnswers);
      recordOutcome(fallbackEvent);
      const out = {
        ok: true,
        act: false,
        outcome: 'fallback',
        fallback: set.fallback,
        model: 'deterministic-fallback',
        endpoint: 'fallback',
        latency_ms: 0,
        cost_usd: 0,
        answers: fallbackAnswers,
      };
      process.exitCode = 4;
      if (opts.json) return console.log(JSON.stringify(out));
      console.log('Decision Result: FALLBACK (' + set.fallback + ')');
      console.log('  Model:     deterministic-fallback');
      console.log('  Reason:    Remote provider unavailable; applied question set fallback');
      for (const [k, a] of Object.entries(out.answers)) {
        console.log('    ' + k + ': no provider answer (fallback)');
      }
      return;
    }
    return failDecision('provider_failed', opts.json, 3);
  }
  const gates = set ? set.gates : {};
  const gated = applyGates(decision, gates);
  recordOutcome(providerDecisionEvent(set, state, decision, gated));
  const answers = {};
  for (const key of Object.keys(questions)) {
    const e = gated.evaluations[key];
    answers[key] = { choice: decision.choice(key), score: decision.score(key), noul: decision.noul(key), probability: decision.probability(key), confidence: decision.confidence(key), answered: key in decision.answers, act: e ? e.act : true };
  }
  const out = { ok: true, act: gated.act, outcome: gated.act ? 'decision' : 'abstained', answers, model: decision.modelVersion, endpoint: decision.endpointUsed, latency_ms: decision.latencyMs, cost_usd: decision.cost };
  if (!gated.act) process.exitCode = 4;
  if (opts.json) return console.log(JSON.stringify(out));
  console.log('Decision Result: ' + (out.act ? 'PASS' : 'ABSTAIN'));
  console.log('  Model:     ' + out.model);
  console.log('  Endpoint:  ' + out.endpoint + ' (' + out.latency_ms + 'ms)');
  console.log('  Cost:      $' + out.cost_usd.toFixed(6));
  for (const [k, a] of Object.entries(out.answers)) { console.log('    ' + k + ': "' + a.choice + '" score=' + a.score + ' noul=' + a.noul + ' conf=' + a.confidence.toFixed(3)); }
};

CMD.sets = async (subArgs, opts) => {
  const sub = subArgs[0] || 'list';
  const rest = subArgs.slice(1);
  switch (sub) {
    case 'list': {
      const sets = listQuestionSets();
      if (opts.json) return console.log(JSON.stringify({ ok: true, sets }));
      if (!sets.length) { console.log('No decision question sets found in vault.'); return; }
      for (const s of sets) { console.log('  ' + s.id + '\n    File: ' + s.file + '\n    Owner: ' + s.owner + '\n    Fallback: ' + s.fallback + '\n    Q: ' + s.questions.join(', ')); }
      break;
    }
    case 'show': {
      const setId = rest[0];
      if (!setId) return fail('Usage: decision sets show <set-id>', opts.json, 1);
      const set = loadQuestionSet(setId);
      if (!set) return fail('Question set "' + setId + '" not found', opts.json, 1);
      if (opts.json) return console.log(JSON.stringify({ ok: true, data: set }));
      console.log('Question Set: ' + set.id + '\n  Owner: ' + set.owner + '\n  Fallback: ' + set.fallback + '\n  Record state: ' + (set.record_state || false));
      for (const [k, t] of Object.entries(set.gates || {})) console.log('  Gate ' + k + ': >= ' + t);
      for (const [k, q] of Object.entries(set.questions || {})) console.log('  ' + k + ': ' + q.type + ' - ' + q.criteria + (q.options ? ' [' + q.options.join(',') + ']' : ''));
      break;
    }
    case 'validate': {
      const target = rest[0];
      if (!target) {
        const dir = path.join(resolveVaultDir(), 'decisions');
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(file => file.endsWith('.md')).sort() : [];
        const results = files.map(file => {
          const result = parseQuestionSet(fs.readFileSync(path.join(dir, file), 'utf8'));
          return { id: result.data?.id ?? path.basename(file, '.md'), ok: result.ok, error: result.error ?? null };
        });
        const p = results.filter(r => r.ok).length;
        if (p !== results.length) process.exitCode = 1;
        if (opts.json) return console.log(JSON.stringify({ ok: p === results.length, results, total: results.length, passed: p }));
        console.log('Validation: ' + p + '/' + results.length + ' passed');
        for (const r of results) console.log('  ' + (r.ok ? 'V' : 'X') + ' ' + r.id + (r.error ? ': ' + r.error : ''));
        return;
      }
      const fp = path.resolve(target);
      let content;
      if (fs.existsSync(fp)) content = fs.readFileSync(fp, 'utf8');
      else { const s = loadQuestionSet(target); content = s || null; if (!content) return fail('Not found: ' + target, opts.json, 1); }
      if (typeof content === 'string') {
        const parsed = parseQuestionSet(content);
        const v = parsed.ok ? validateQuestionSet(parsed.data) : parsed;
        if (!v.ok) process.exitCode = 1;
        if (opts.json) return console.log(JSON.stringify({ ok: v.ok, id: target, error: v.error || null }));
        console.log((v.ok ? 'VALID' : 'INVALID') + ': ' + target + (v.error ? ' - ' + v.error : ''));
      } else {
        const v = validateQuestionSet(content);
        if (!v.ok) process.exitCode = 1;
        if (opts.json) return console.log(JSON.stringify({ ok: v.ok, id: content.id || target, error: v.error || null }));
        console.log((v.ok ? 'VALID' : 'INVALID') + ': ' + (content.id || target) + (v.error ? ' - ' + v.error : ''));
      }
      break;
    }
    default:
      console.error('Unknown sets subcommand: "' + sub + '". Use: list, show, validate');
      process.exitCode = 1;
  }
};

CMD.log = async (subArgs, opts) => {
  const vaultDir = resolveVaultDir();
  const options = {};
  const setIdx = subArgs.indexOf('--set');
  const sinceIdx = subArgs.indexOf('--since');
  const limitIdx = subArgs.indexOf('--limit');
  if (setIdx !== -1 && subArgs[setIdx + 1]) options.set = subArgs[setIdx + 1];
  if (sinceIdx !== -1 && subArgs[sinceIdx + 1]) options.since = subArgs[sinceIdx + 1];
  if (limitIdx !== -1 && subArgs[limitIdx + 1]) options.limit = parseInt(subArgs[limitIdx + 1], 10) || 100;
  const events = readDecisionEvents(vaultDir, options);
  if (opts.json) return console.log(JSON.stringify({ ok: true, count: events.length, events }));
  if (!events.length) { console.log('No decision events found' + (options.set ? ' for set "' + options.set + '"' : '') + '.'); return; }
  console.log('Decision Events: ' + events.length);
  for (const ev of events) {
    const ts = (ev.timestamp || '').replace('T', ' ').slice(0, 19);
    console.log('  ' + ts + '  ' + ev.decision_id + '  act=' + ev.act + '  $' + (ev.cost_usd || 0).toFixed(6) + '  ' + ev.model);
  }
};

CMD.test = async (subArgs, opts) => {
  const json = opts.json;
  const decision = await requestConfiguredDecision({
    ...opts,
    state: { readiness: 'The service passed all health checks and is ready to process requests.' },
    questions: { system_ready: { type: 'noul', instructions: 'Does the health report say the service is ready to process requests?' } },
  });
  if (!decision) return failDecision('provider_failed', json, 3);
  const gated = applyGates(decision, { system_ready: 0.70 });
  const ready = gated.act && decision.noul('system_ready');
  const out = { ok: ready, ready, confidence: decision.confidence('system_ready'), act: gated.act, model: decision.modelVersion, endpoint: decision.endpointUsed, latency_ms: decision.latencyMs, cost_usd: decision.cost };
  if (!ready) process.exitCode = 4;
  if (json) return console.log(JSON.stringify(out));
  console.log('Decision smoke test ' + (ready ? 'passed' : 'did not establish readiness') + '.\n  Model: ' + out.model + '\n  Ready: ' + out.ready + ' (confidence: ' + out.confidence + ')\n  Endpoint: ' + out.endpoint + ' (' + out.latency_ms + 'ms)');
};

CMD.help = async (subArgs, opts) => {
  console.log(`
Decision Plugin — Total Recall

Usage: total-recall decision <subcommand> [options]

Subcommands:
  status                   Display configuration, profile target order and health
  run [options]            Run a typed decision (--state <json>, --questions <json>, or --set <id>)
  compose --plugin <id> --intent <request> [--brain <id>]  Publish a plugin Home view
    Add --page <id> and --title <title> with --brain <id> to publish a saved page.
  sets <list|show|validate> Manage decision question sets
  log [options]            Inspect recorded decision events (--set, --since, --limit)
  test [options]           Live smoke test against the configured target or profile chain
  help                     Show this help reference

Options:
  --json                   Output structured JSON results
  --model <id>             Override the model from saved configuration, DECISION_MODEL or AI Models decision/default
  --endpoint <url>         Decision endpoint override
  --timeout <ms>           Decision timeout in milliseconds
  --provider <id>          openai (OpenAI Decisions API) or openrouter (default); never Anthropic or Google
  --credential <NAME>      Override the Auth key name for the selected provider

Without target overrides, run and test try AI Models decision/default in order
until a provider answers. Each target uses its own provider, endpoint and Auth key.
`);
};

export async function run(argv) {
  const args = Array.isArray(argv) ? argv.slice(3) : process.argv.slice(3);
  const sub = args[0] || 'status';
  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    return await CMD.help();
  }
  const json = args.includes('--json');
  const subArgs = [];
  const opts = { json };
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--json') continue;
    const m = args[i].match(/^--(model|endpoint|timeout|provider|credential)(?:=(.*))?$/);
    if (m) {
      const value = m[2] ?? args[++i];
      if (!value || value.startsWith('--')) {
        return failDecision(new DecisionFailure('option_value_required', `--${m[1]} requires a value`), json, 1);
      }
      opts[m[1]] = value;
      continue;
    }
    subArgs.push(args[i]);
  }
  if (!Object.hasOwn(CMD, sub)) return fail(`Unknown decision operation: ${sub}`, json, 2);
  try { await CMD[sub](subArgs, opts); }
  catch (error) {
    if (error instanceof DecisionFailure) return failDecision(error, json, 2);
    if (sub === 'run') return failDecision('run_failed', json, 2);
    return fail(error.message, json, 2);
  }
}

export default run;
