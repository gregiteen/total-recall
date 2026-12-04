/**
 * Model and benchmark catalog: a projection of real sources.
 * Reads never touch the network and never invent a figure. An unavailable source keeps its
 * last good data and reports its error; a source never fetched is simply absent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { derivedDir } from './paths.mjs';
import { AGY_PAID_ENV, findBinary, harnessEnvironment, runProcess } from './worker.mjs';
import { agyPlanProblems } from './included-usage.mjs';
import { hostModule } from './executor.mjs';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
const AA_URL = 'https://artificialanalysis.ai/api/v2/language/models/free';
const SWE_PRO_URL = 'https://labs.scale.com/leaderboard/swe_bench_pro_public';
const TBENCH_URL = 'https://www.tbench.ai/';
const EMPTY = () => ({ updatedAt: null, source: 'not-synced', harnessModels: {}, harnessSources: {}, sources: {}, pricing: {}, codingIndex: {}, leaderboards: {} });
// Match the AI Models owner's verified-inventory freshness and maximum fallback age.
const AGY_FRESH_MS = 60 * 60_000;
const AGY_MAX_AGE_MS = 7 * 24 * AGY_FRESH_MS;

const catalogFile = () => path.join(derivedDir(), 'model-catalog.json');
const isRecord = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function getModelCatalog() {
  try {
    const data = JSON.parse(fs.readFileSync(catalogFile(), 'utf8'));
    if (isRecord(data?.sources)) return { ...EMPTY(), ...data,
      harnessModels: isRecord(data.harnessModels) ? data.harnessModels : {},
      harnessSources: isRecord(data.harnessSources) ? data.harnessSources : {},
    };
  } catch { /* not synced yet */ }
  return EMPTY();
}

/** Compare names across catalogs: no provider prefix, no effort suffix, no punctuation. */
export function normalizeModelName(name) {
  return String(name).toLowerCase().split('/').pop().replace(/\([^)]*\)/g, ' ').replace(/[-_ ](low|medium|high|xhigh|max)\s*$/, '').replace(/[^a-z0-9]/g, '');
}

export function parseOpenRouter(json) {
  const pricing = {};
  for (const model of json?.data || []) {
    const prompt = Number(model.pricing?.prompt), completion = Number(model.pricing?.completion);
    if (!Number.isFinite(prompt) || !Number.isFinite(completion)) continue;
    pricing[normalizeModelName(model.id)] = { id: model.id, promptPer1M: +(prompt * 1e6).toFixed(4), completionPer1M: +(completion * 1e6).toFixed(4), contextWindow: model.context_length ?? null };
  }
  return pricing;
}
/** The free tier fills only some indices, so each stays null unless the provider returned it. */
export function parseArtificialAnalysis(json) {
  const index = {};
  for (const model of json?.data || []) {
    const e = model.evaluations || {};
    const row = { name: model.name, intelligenceIndex: e.artificial_analysis_intelligence_index ?? null, engineeringIndex: e.artificial_analysis_engineering_index ?? null, codingIndex: e.artificial_analysis_coding_index ?? null, agenticIndex: e.artificial_analysis_agentic_index ?? null };
    if ([row.intelligenceIndex, row.engineeringIndex, row.codingIndex, row.agenticIndex].some(value => typeof value === 'number')) index[normalizeModelName(model.slug || model.name)] = row;
  }
  return index;
}
/** Server-rendered rows read: rank, model, score, ±, confidence interval. */
export function parseSweBenchPro(html) {
  const text = String(html).replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, '|').replace(/\s*\|[\s|]*/g, '|');
  return [...text.matchAll(/\|(\d{1,3})\|([^|]{2,80})(?:\|[A-Z]{2,8})?\|(\d{1,3}\.\d+)\|±\|(\d{1,3}\.\d+)(?=\|)/g)].map(m => ({ rank: +m[1], model: m[2].replace(/\*$/, '').trim(), score: +m[3], ci95: +m[4] }));
}
/** The page embeds its leaderboard as escaped JSON: a `leaderboard` with a version name, then a `rows` array. */
export function parseTerminalBench(html) {
  const text = String(html).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const start = text.indexOf('"rows":[');
  if (start < 0) return { benchmark: null, rows: [] };
  const open = start + '"rows":'.length;
  let depth = 0, inString = false, end = -1;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (inString) { if (c === '\\') i += 1; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth += 1;
    else if (c === ']' || c === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  if (end < 0) return { benchmark: null, rows: [] };
  const plain = value => (typeof value === 'string' ? value : value?.label ?? null);
  const rows = JSON.parse(text.slice(open, end + 1)).map(row => ({
    rank: row.rank ?? null, model: plain(row.metadata?.model_display), agent: plain(row.metadata?.agent_display), effort: row.metadata?.reasoning_effort ?? null,
    score: row.metrics?.accuracy ?? null, ci95: row.metrics?.accuracy_ci95_half_width ?? null, costUSD: row.metrics?.total_cost_usd ?? null,
  })).filter(row => row.model && typeof row.score === 'number');
  const version = [...text.slice(0, start).matchAll(/"name":"(\d+)-(\d+)-(\d+)"/g)].at(-1);
  return { benchmark: version ? `${version[1]}.${version[2]}` : null, rows };
}

async function fromSource(previous, name, url, load, count) {
  try {
    const data = await load();
    const size = count(data);
    if (!size) throw new Error('Source returned no parseable rows');
    return { data, status: { ok: true, url, fetchedAt: new Date().toISOString(), count: size } };
  } catch (error) {
    return { data: null, status: { ...(previous.sources?.[name] || {}), ok: false, url, attemptedAt: new Date().toISOString(), error: String(error.message).slice(0, 300) } };
  }
}

const harnessSources = {
  agy: { provider: 'agy', command: 'total-recall ai-models models --provider agy', source: 'Antigravity account model list (agy models)', url: 'https://antigravity.google/docs/models' },
  claude: { provider: 'anthropic', command: 'total-recall ai-models models --provider anthropic', source: 'Anthropic API model list via AI Models', url: 'https://platform.claude.com/docs/en/api/models/list' },
  codex: { command: 'codex debug models', source: 'Codex CLI model projection', url: 'https://learn.chatgpt.com/docs/app-server#list-models-modellist' },
  ollama: { command: 'ollama list', source: 'Installed Ollama models', url: 'https://docs.ollama.com/cli' },
};

function ownerModels(text, provider) {
  let reply;
  try { reply = JSON.parse(text); }
  catch { throw Object.assign(new Error('AI Models returned invalid JSON'), { code: 'invalid-response' }); }
  const snapshot = reply?.providers?.[provider];
  if (reply?.ok === true && snapshot?.ok === true) return snapshot.models;
  const failure = snapshot?.error || reply?.error;
  const code = /^[a-z][a-z0-9_-]*$/i.test(failure?.code) ? failure.code : 'provider-failed';
  const status = code === 'provider_http_error' ? failure.message?.match(/\bHTTP \d{3}\b/)?.[0] : null;
  throw Object.assign(new Error(`AI Models ${provider}: ${status || code}`), { code });
}

async function readHarnessModels(harness, { env = process.env, run = runProcess, find = findBinary, now = Date.now, checkAgy = agyPlanProblems } = {}) {
  const { provider, ...source } = harnessSources[harness];
  const bin = provider ? env.TOTAL_RECALL_BIN || 'total-recall' : harness;
  const binary = find(bin, env);
  const attemptedAt = new Date(now()).toISOString();
  const failure = (code, error, skipped = false) => ({ ...source, ok: false, attemptedAt, code, error, ...(skipped ? { skipped } : {}) });
  if (!binary) return { status: failure('executable-missing', `${provider ? 'Total Recall' : harness} executable is unavailable`, !provider) };
  if (harness === 'agy' && checkAgy({ home: env.HOME }).length) {
    return { status: failure('billing-policy', 'Antigravity settings do not verify the signed-in personal plan') };
  }
  const childEnv = provider ? { ...env, PATH: harnessEnvironment(env).PATH } : harnessEnvironment(env);
  if (harness === 'agy') for (const name of AGY_PAID_ENV) delete childEnv[name];
  const args = provider ? ['ai-models', 'models', '--provider', provider, '--json']
    : harness === 'codex' ? ['debug', 'models'] : ['list'];
  try {
    // Give the owner time to return its native probe outcome (AI Models allows 20 seconds for agy).
    const result = await run(binary, args, { env: childEnv, timeoutMs: provider ? 45_000 : 15_000 });
    if (result.reason || result.signal) return { status: failure(result.reason || 'signal', `Inventory command stopped: ${result.reason || result.signal}`) };
    if (result.exitCode !== 0) return { status: failure('process-failed', `Inventory command exited with status ${result.exitCode ?? 'unknown'}`) };
    const rows = provider ? ownerModels(result.stdout, provider)
      : harness === 'codex' ? JSON.parse(result.stdout).models?.map(row => ({ id: row.slug, name: row.display_name }))
        : result.stdout.split('\n').slice(1).map(line => ({ id: line.trim().split(/\s+/)[0] })).filter(row => row.id && !/embed|bge-|minilm|rerank/i.test(row.id));
    if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id || /\s/.test(row.id))) {
      return { status: failure('invalid-response', 'Inventory returned invalid model rows') };
    }
    if (!rows.length && harness !== 'ollama') return { status: failure('empty-inventory', 'Inventory returned no usable model rows') };
    const models = [...new Map(rows.map(({ id, name }) => [id, { id, name: typeof name === 'string' && name ? name : id }])).values()];
    return { models, status: { ...source, ok: true, attemptedAt, fetchedAt: new Date(now()).toISOString(), count: models.length } };
  } catch (error) {
    const code = error.code || (error instanceof SyntaxError ? 'invalid-response' : 'inventory-failed');
    return { status: failure(code, error.code && provider ? error.message.slice(0, 200) : 'Inventory could not be read') };
  }
}

function applyHarnessModels(catalog, outcomes, attemptedAll = false) {
  for (const [harness, { models, status }] of Object.entries(outcomes)) {
    const previous = catalog.harnessSources[harness];
    if ((previous?.attemptedAt || '') > status.attemptedAt) continue;
    const lastGood = previous?.fetchedAt ? { fetchedAt: previous.fetchedAt, count: previous.count } : {};
    catalog.harnessSources[harness] = models ? status : { ...lastGood, ...status };
    if (models) catalog.harnessModels[harness] = models;
  }
  const states = Object.values(catalog.harnessSources);
  const errors = Object.entries(catalog.harnessSources).filter(([, status]) => !status.ok && !status.skipped)
    .map(([harness, status]) => `${harness}: ${status.error}`);
  const lastGood = states.map(status => status.fetchedAt).filter(Boolean).sort().at(-1);
  catalog.sources.harnesses = {
    ok: states.some(status => status.ok) && !errors.length,
    ...(lastGood ? { fetchedAt: lastGood } : {}),
    count: Object.values(catalog.harnessModels).flat().length,
    ...(errors.length ? { error: errors.join('; ') } : {}),
    ...(attemptedAll ? { complete: true } : { complete: catalog.sources.harnesses?.complete === true }),
  };
}

async function updateCatalog(update) {
  const { acquireBrainUpdateLock, brainUpdateLockPath } = await hostModule('brain-updates');
  const lock = brainUpdateLockPath(catalogFile());
  const fd = acquireBrainUpdateLock(lock, { waitMs: 5_000, pollMs: 100 });
  try {
    const catalog = getModelCatalog();
    update(catalog);
    saveCatalog(catalog);
    const stored = getModelCatalog();
    if (JSON.stringify(stored) !== JSON.stringify(catalog)) throw new Error('Model catalog write could not be verified by readback');
    return stored;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

export function agyModelEvidence(catalog, now = Date.now()) {
  const source = catalog.harnessSources?.agy;
  const age = now - Date.parse(source?.fetchedAt);
  const rows = catalog.harnessModels?.agy || [];
  const verified = Number.isFinite(age) && age >= 0 && Array.isArray(rows) && rows.length > 0 && rows.length === source?.count;
  const unavailable = source?.code === 'billing-policy' || source?.code === 'oauth_required' || source?.code === 'agy_not_installed';
  return {
    models: verified && age < AGY_MAX_AGE_MS && !unavailable ? rows : [],
    fresh: verified && age < AGY_FRESH_MS && source.ok === true,
    source: source ? { ...source, stale: !verified || age >= AGY_FRESH_MS } : null,
  };
}

let agyRefresh;
export async function ensureAgyCatalog({ now = Date.now, ...options } = {}) {
  const previous = getModelCatalog();
  if (agyModelEvidence(previous, now()).fresh) return previous;
  agyRefresh ??= (async () => {
    const outcome = await readHarnessModels('agy', { ...options, now });
    try { return await updateCatalog(next => applyHarnessModels(next, { agy: outcome })); }
    catch {
      const { provider: _provider, ...source } = harnessSources.agy;
      applyHarnessModels(previous, { agy: { status: { ...source, ok: false,
        attemptedAt: outcome.status.attemptedAt, code: 'catalog-readback-failed', error: 'Could not verify the saved Antigravity inventory' } } });
      return previous;
    }
  })().finally(() => { agyRefresh = undefined; });
  return agyRefresh;
}

function secretFrom(names) {
  for (const name of names) {
    try {
      const value = execFileSync(process.env.TOTAL_RECALL_BIN || 'total-recall', ['auth', 'secret', 'get', name], { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (value) return value;
    } catch { /* try the next name */ }
  }
  return null;
}

export async function syncModelCatalog({ fetchImpl = fetch, secret = secretFrom, ...options } = {}) {
  const previous = getModelCatalog();
  const getJson = async (url, headers = {}) => {
    const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  };
  const getText = async url => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  };
  const inventory = Promise.all(Object.keys(harnessSources).map(async harness => [harness, await readHarnessModels(harness, options)]));
  const pricing = fromSource(previous, 'openrouter', OPENROUTER_URL, async () => parseOpenRouter(await getJson(OPENROUTER_URL)), data => Object.keys(data).length);
  const index = fromSource(previous, 'artificialAnalysis', AA_URL, async () => {
    const key = secret(['DEVELOPER_ARTIFICIAL_ANALYSIS_API_KEY', 'ARTIFICIAL_ANALYSIS_API_KEY']);
    if (!key) throw new Error('No Artificial Analysis key in the auth store');
    const rows = {};
    for (let page = 1, more = true; more && page <= 20; page += 1) {
      const json = await getJson(`${AA_URL}?page=${page}`, { 'x-api-key': key });
      Object.assign(rows, parseArtificialAnalysis(json));
      more = json.pagination?.has_more === true;
    }
    return rows;
  }, data => Object.keys(data).length);
  const [prices, indices, swe, terminal, inventories] = await Promise.all([
    pricing, index,
    fromSource(previous, 'sweBenchPro', SWE_PRO_URL, async () => parseSweBenchPro(await getText(SWE_PRO_URL)), rows => rows.length),
    fromSource(previous, 'terminalBench', TBENCH_URL, async () => parseTerminalBench(await getText(TBENCH_URL)), parsed => parsed.rows.length),
    inventory,
  ]);
  const stored = await updateCatalog(next => {
    const apply = (name, outcome, set) => {
      next.sources[name] = outcome.data ? outcome.status : { ...next.sources[name], ok: false, url: outcome.status.url,
        attemptedAt: outcome.status.attemptedAt, error: outcome.status.error };
      if (outcome.data) set(outcome.data);
    };
    apply('openrouter', prices, data => { next.pricing = data; });
    apply('artificialAnalysis', indices, data => { next.codingIndex = data; });
    next.sources.artificialAnalysis.attribution = 'Data from Artificial Analysis (artificialanalysis.ai)';
    apply('sweBenchPro', swe, data => { next.leaderboards.sweBenchPro = data; });
    apply('terminalBench', terminal, data => {
      next.leaderboards.terminalBench = data.rows;
      next.sources.terminalBench.benchmark = data.benchmark;
    });
    applyHarnessModels(next, Object.fromEntries(inventories), true);
    next.updatedAt = new Date().toISOString();
    next.source = 'sync';
  });
  const failed = Object.entries(stored.sources).filter(([name, status]) => name !== 'harnesses' && !status.ok)
    .map(([name, status]) => ({ source: name, error: status.error }));
  for (const [harness, status] of Object.entries(stored.harnessSources)) {
    if (!status.ok && !status.skipped) failed.push({ source: harness, code: status.code, error: status.error });
  }
  return { ok: failed.length === 0, readBackVerified: true, sources: stored.sources, harnessSources: stored.harnessSources, failed };
}

/** Attach only figures whose normalized names match. Nothing is estimated for a model without a match. */
export function joinHarnessModels(catalog = getModelCatalog()) {
  const rows = [];
  // Boards list a model once per effort or agent, best first, so the first row is its best result.
  const board = list => {
    const rows = new Map();
    for (const row of list || []) { const key = normalizeModelName(row.model); if (!rows.has(key)) rows.set(key, row); }
    return rows;
  };
  const swe = board(catalog.leaderboards?.sweBenchPro), terminal = board(catalog.leaderboards?.terminalBench);
  // A board may drop the vendor ("Opus 5.5" for claude-opus-5-5). A suffix of at least five characters still names one model.
  const lookup = (rows, key) => rows.get(key) || [...rows].find(([name]) => name.length >= 5 && key.endsWith(name))?.[1] || null;
  for (const [harness, models] of Object.entries(catalog.harnessModels || {})) for (const model of models) {
    const key = normalizeModelName(model.id);
    const pricing = catalog.pricing?.[key] || null, index = catalog.codingIndex?.[key] || null;
    rows.push({ harness, id: model.id, name: model.name, pricing, intelligenceIndex: index?.intelligenceIndex ?? null, engineeringIndex: index?.engineeringIndex ?? null, codingIndex: index?.codingIndex ?? null, agenticIndex: index?.agenticIndex ?? null, sweBenchPro: lookup(swe, key)?.score ?? null, terminalBench: lookup(terminal, key)?.score ?? null });
  }
  return rows;
}

function saveCatalog(catalog) {
  fs.mkdirSync(path.dirname(catalogFile()), { recursive: true });
  const temporary = `${catalogFile()}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(catalog, null, 2), { flag: 'wx' });
    fs.renameSync(temporary, catalogFile());
  } finally { fs.rmSync(temporary, { force: true }); }
  const cell = value => value ?? '-';
  const lines = ['# Fleet Model Catalog', '', `Updated: ${catalog.updatedAt}`, '', '## Sources', ''];
  for (const [name, status] of Object.entries(catalog.sources)) lines.push(`- **${name}**: ${status.ok ? `ok, ${status.count} rows, ${status.fetchedAt}` : `failed: ${status.error}`}${status.url ? ` (${status.url})` : ''}${status.attribution ? `. ${status.attribution}` : ''}`);
  for (const [name, status] of Object.entries(catalog.harnessSources || {})) {
    lines.push(`- **${name} inventory**: ${status.ok ? `ok, ${status.count} rows, ${status.fetchedAt}` : `${status.skipped ? 'skipped' : 'failed'}: ${status.error}`}`);
  }
  lines.push('', '## Harness models', '', '| Harness | Model | Input / Output per 1M | Intelligence index | Engineering index | SWE-bench Pro | Terminal-Bench |', '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
  for (const row of joinHarnessModels(catalog)) lines.push(`| ${row.harness} | \`${row.id}\` | ${row.pricing ? `$${row.pricing.promptPer1M} / $${row.pricing.completionPer1M}` : '-'} | ${cell(row.intelligenceIndex)} | ${cell(row.engineeringIndex)} | ${cell(row.sweBenchPro)} | ${cell(row.terminalBench)} |`);
  fs.writeFileSync(path.join(path.dirname(catalogFile()), 'MODELS.md'), lines.join('\n') + '\n');
}
