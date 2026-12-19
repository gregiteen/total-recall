/** Creative Search owner CLI, invoked as `total-recall csearch <command>`. */
import { spawnSync } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import path from 'node:path';
import { loadConfig, run as configure, configuredEngines } from './config.mjs';
import { listSources, resolveSourceId, searchSource, searchSources, QUICK_SOURCE_IDS } from './sources.mjs';

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of', 'by', 'with',
  'from', 'as', 'is', 'it', 'its', 'are', 'was', 'were', 'be', 'been', 'being', 'have',
  'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should', 'may', 'might',
  'must', 'can', 'could', 'this', 'that', 'these', 'those', 'i', 'you', 'he', 'she',
  'we', 'they', 'not', 'no', 'nor', 'so', 'if', 'then', 'than', 'too', 'very', 'just',
  'about', 'up', 'out', 'off', 'over', 'after', 'before', 'between', 'through', 'during',
  'because', 'while', 'since', 'until', 'against', 'into', 'down', 'what', 'which',
  'who', 'whom', 'when', 'where', 'why', 'how', 'all', 'each', 'every', 'both', 'few',
  'more', 'most', 'some', 'any', 'new', 'using', 'based',
]);

const PROBES = [
  { categories: 'general', query: 'technology', label: 'General Web' },
  { categories: 'science', query: 'machine learning', label: 'Science' },
  { categories: 'news', query: 'latest', label: 'News' },
  { categories: 'it', query: 'programming', label: 'Development' },
  { categories: 'images', query: 'nature', label: 'Images' },
];
const COMMANDS = ['query', 'categories', 'deep', 'remember', 'stats', 'health', 'engines', 'config', 'answers', 'suggest', 'fetch', 'news', 'images', 'videos', 'sources', 'source', 'search'];
const USAGE = `Creative Search — Total Recall Plugin

Usage: total-recall csearch <subcommand> [args] [--json]
  query [--categories <cats>] <terms>  Search via the configured SearXNG instance
  search [--sources a,b] [--limit N] [--quick] [--timeout MS] <terms>  Fan out across sources in parallel and merge (--quick: brave+github+npm+stackexchange)
  source <name> [--limit N] <terms>   Search one named source
  sources [list|<category>]           List free sources and their categories
  news|images|videos <terms>          Search one category preset (same validated path)
  categories [list]                   List the instance's configured categories
  categories <cat1,cat2> <terms>       Search specific categories
  answers <query>                     Instant answers, corrections and suggestions
  suggest <prefix>                    Instance autocomplete suggestions
  fetch <url> [--allow-local]         Read a result page and extract its text
  deep <topic>                       Return a cited report including follow-ups
  remember <terms>                   Search and explicitly save through TR memory
  stats                              Probe engine performance and failures
  health                             Check reachable/empty/degraded/error state
  engines                            List engines observed across categories
  config show|set <key> <value>|apply <JSON>|engines|reset

--json emits one structured object. Use -- to search for literal option tokens.
--help / -h shows help without reading settings or making requests.
SEARXNG_URL optionally overrides the configured instance (no default host).
The shared Auth SEARXNG_URL record is used when no explicit instance is set.
TR_CLI optionally selects the native Total Recall CLI file for explicit saves.`;

function fail(message, data = {}) {
  return Object.assign(new Error(message), { searchData: data });
}

function failure(error, details = {}) {
  return { ...details, ...error.searchData, ok: false, status: 'error', error: error.message };
}

/** The native host forwards stdout; returned data alone is not serialized. */
function finish(data, json, render, exitCode = data.ok === false ? 1 : 0) {
  process.exitCode = exitCode;
  if (json) console.log(JSON.stringify(data));
  else if (render) render(data);
  else if (!data.ok) console.error(data.error);
  return { data, exitCode };
}

function parseOptions(args, allowCategories = false, allowOptions = []) {
  const parsed = { json: false, terms: [], allowLocal: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { parsed.terms.push(...args.slice(i + 1)); break; }
    if (arg === '--json') { parsed.json = true; continue; }
    if (allowOptions.includes('--allow-local') && arg === '--allow-local') { parsed.allowLocal = true; continue; }
    if (allowOptions.includes('--sources') && (arg === '--sources' || arg.startsWith('--sources='))) {
      const value = arg === '--sources' ? args[++i] : arg.slice('--sources='.length);
      if (!value?.trim() || value.startsWith('-')) throw new Error('--sources requires a comma-separated list');
      parsed.sources = value.split(',').map(item => item.trim()).filter(Boolean);
      if (!parsed.sources.length) throw new Error('--sources requires a comma-separated list');
      continue;
    }
    if (allowOptions.includes('--limit') && (arg === '--limit' || arg.startsWith('--limit='))) {
      const value = arg === '--limit' ? args[++i] : arg.slice('--limit='.length);
      if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 50) throw new Error('--limit must be an integer 1..50');
      parsed.limit = Number(value);
      continue;
    }
    if (allowOptions.includes('--quick') && arg === '--quick') { parsed.quick = true; continue; }
    if (allowOptions.includes('--timeout') && (arg === '--timeout' || arg.startsWith('--timeout='))) {
      const value = arg === '--timeout' ? args[++i] : arg.slice('--timeout='.length);
      if (!value || !/^\d+$/.test(value) || Number(value) < 100 || Number(value) > 60000) throw new Error('--timeout must be an integer 100..60000 (ms)');
      parsed.timeout = Number(value);
      continue;
    }
    if (allowCategories && (arg === '--categories' || arg.startsWith('--categories='))) {
      const value = arg === '--categories' ? args[++i] : arg.slice('--categories='.length);
      if (!value?.trim() || value.startsWith('-')) throw new Error('--categories requires a comma-separated value');
      parsed.categories = value.split(',').map(cat => cat.trim()).filter(Boolean).join(',');
      if (!parsed.categories) throw new Error('--categories requires a comma-separated value');
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`Unknown option: ${arg}. Use -- before literal option terms.`);
    parsed.terms.push(arg);
  }
  return parsed;
}

function observedEngines(results) {
  return [...new Set(results.flatMap(result => [result.engine, ...(result.engines || [])])
    .filter(engine => typeof engine === 'string' && engine))];
}

const decodeEntities = value => String(value ?? '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
const engineName = entry => Array.isArray(entry) ? entry[0] : entry;
const engineErrors = entries => entries.map(entry => Array.isArray(entry) ? `${entry[0]}: ${entry[1]}` : entry).join('; ');

async function engineSelection(config) {
  if (!config.searxngUrl || !config.engines?.length) return '';
  const available = await configuredEngines(config);
  if (config.engines.some(engine => !available.engines.some(row => row.name === engine))) {
    throw new Error('A selected engine is unavailable; refresh configured engines');
  }
  return config.engines.map(engine => `!${engine.replaceAll(' ', '_')}`).join(' ') + ' ';
}

/** A clean empty response differs from an empty response with engine failures. */
export async function searchSearXNG(query, { categories, lang, limit, config, selection, includeExtras = false } = {}) {
  const cfg = config || await loadConfig();
  if (!cfg.searxngUrl) throw new Error('Configure your search instance in Creative Search settings or shared Auth');
  const selectedQuery = await (selection ?? engineSelection(cfg)) + query;
  const params = new URLSearchParams({ q: selectedQuery, format: 'json', language: lang || cfg.defaultLang || 'en' });
  if (categories) params.set('categories', (Array.isArray(categories) ? categories : categories.split(',')).map(cat => cat.trim()).join(','));
  const response = await fetch(`${cfg.searxngUrl}/search?${params}`, { signal: AbortSignal.timeout(cfg.timeoutMs) });
  if (!response.ok) throw fail(`SearXNG returned HTTP ${response.status}${response.status === 403 ? '; verify JSON is enabled in search.formats and instance access is allowed' : ''}`, { reachable: true, httpStatus: response.status });
  let data;
  try { data = await response.json(); }
  catch { throw fail('SearXNG did not return valid JSON; verify JSON output on the instance', { reachable: true }); }
  if (!Array.isArray(data?.results)) throw fail('SearXNG JSON results missing; enable JSON output on the instance', { reachable: true });
  if (data.results.some(result => !result || typeof result !== 'object' || Array.isArray(result)
    || (result.engines !== undefined && (!Array.isArray(result.engines) || result.engines.some(engine => typeof engine !== 'string'))))) {
    throw fail('Invalid SearXNG result items', { reachable: true });
  }
  const unresponsive = data.unresponsive_engines ?? [];
  if (!Array.isArray(unresponsive) || unresponsive.some(entry => !(typeof entry === 'string' || (Array.isArray(entry) && entry.length === 2 && entry.every(value => typeof value === 'string'))))) {
    throw fail('Invalid SearXNG unresponsive engines', { reachable: true });
  }
  const results = data.results.slice(0, limit ?? cfg.maxResults);
  const observation = { reachable: true, results, count: results.length, engines: observedEngines(results), unresponsive };
  if (includeExtras) {
    const stringList = value => Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim()) : [];
    observation.answers = stringList(data.answers);
    observation.corrections = stringList(data.corrections);
    observation.suggestions = stringList(data.suggestions);
    observation.infoboxes = Array.isArray(data.infoboxes) ? data.infoboxes.filter(item => item && typeof item === 'object' && typeof item.infobox === 'string') : [];
  }
  // JSON does not enumerate successful engines with zero hits. Fail conservatively;
  // do not assert that all configured engines failed merely from a no-hit response.
  if (!results.length && unresponsive.length) throw fail(`No results returned; engines reported failures: ${engineErrors(unresponsive)}`, observation);
  return { ok: true, status: unresponsive.length ? 'degraded' : results.length ? 'ok' : 'empty', ...observation };
}

/** Autocomplete suggestions from the configured instance. */
export async function autocomplete(prefix, { config } = {}) {
  const cfg = config || await loadConfig();
  if (!cfg.searxngUrl) throw new Error('Configure your search instance in Creative Search settings or shared Auth');
  const params = new URLSearchParams({ q: prefix });
  const response = await fetch(`${cfg.searxngUrl}/autocompleter?${params}`, { signal: AbortSignal.timeout(cfg.timeoutMs) });
  if (!response.ok) throw fail(`SearXNG autocompleter returned HTTP ${response.status}`, { reachable: true, httpStatus: response.status });
  let data;
  try { data = await response.json(); }
  catch { throw fail('SearXNG autocompleter did not return valid JSON', { reachable: true }); }
  // Documented shapes: `[prefix, results]` for the OpenSearch-style response, a
  // plain JSON array with `X-Requested-With: XMLHttpRequest`, and instances that
  // append extra suggestion groups after the prefix. Collect every string group.
  const stringsFrom = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').map(item => item.trim()).filter(Boolean) : [];
  let raw = null;
  if (Array.isArray(data)) {
    if (data.length >= 2 && Array.isArray(data[1])) {
      // [prefix, results, ...extraGroups]
      raw = data.slice(1).flatMap(item => Array.isArray(item) ? stringsFrom(item) : typeof item === 'string' ? [item.trim()] : []).filter(Boolean);
    } else if (data.every(item => typeof item === 'string')) {
      raw = stringsFrom(data); // plain result array (X-Requested-With: XMLHttpRequest)
    } else {
      raw = data.flatMap(item => Array.isArray(item) ? stringsFrom(item) : typeof item === 'string' ? [item.trim()] : []).filter(Boolean);
    }
  } else if (Array.isArray(data?.suggestions)) raw = stringsFrom(data.suggestions);
  if (!Array.isArray(raw)) throw fail('Invalid autocompleter response', { reachable: true });
  const suggestions = [...new Set(raw)];
  return { ok: true, status: suggestions.length ? 'ok' : 'empty', reachable: true, query: prefix, suggestions, count: suggestions.length };
}

const PRIVATE_HOST = /^(localhost|.*\.local|.*\.internal)$/i;
function isPrivateAddress(address) {
  if (typeof address !== 'string') return false;
  const v4 = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const lower = address.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
}

/** Read a result page and extract its readable text. Bounded, SSRF-safe. */
export async function fetchPage(rawUrl, { config, allowLocal = false, maxBytes = 512000 } = {}) {
  let url;
  try { url = new URL(rawUrl); }
  catch { throw fail('fetch requires an absolute http(s) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw fail('fetch allows only http(s) URLs without credentials');
  const host = url.hostname;
  if (!allowLocal) {
    if (PRIVATE_HOST.test(host)) throw fail('Refusing to fetch a private/loopback host; pass --allow-local to allow it');
    if (/^[\d.]+$/.test(host) || host.includes(':')) {
      if (isPrivateAddress(host)) throw fail('Refusing to fetch a private address; pass --allow-local to allow it');
    } else {
      let resolved = [];
      try { resolved = await lookup(host, { all: true }); } catch { throw fail(`Could not resolve host ${host}`); }
      if (resolved.some(entry => isPrivateAddress(entry.address))) throw fail('Refusing to fetch a host that resolves to a private address; pass --allow-local to allow it');
    }
  }
  const cfg = config || {};
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(cfg.timeoutMs || 15000), headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.8' } });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location');
    return { ok: false, status: 'error', reachable: true, httpStatus: response.status, url: url.href, error: `Redirected to ${location || 'another location'}; fetch that URL directly` };
  }
  if (!response.ok) throw fail(`Page returned HTTP ${response.status}`, { reachable: true, httpStatus: response.status });
  const type = String(response.headers.get('content-type') || '').toLowerCase();
  if (type && !type.includes('html') && !type.includes('text/plain') && !type.includes('xml')) throw fail(`Unsupported content type: ${type.split(';')[0]}`, { reachable: true, httpStatus: response.status });
  const text = (await response.text()).slice(0, maxBytes);
  const decode = value => value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  const title = decode((text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim());
  const readable = text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br)>/gi, '\n').replace(/<[^>]+>/g, ' ')
    .split('\n').map(line => decode(line).replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
  const links = [...text.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)]
    .map(match => ({ href: decode(match[1]), text: decode(match[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim() }))
    .filter(link => link.href).slice(0, 50);
  return { ok: true, status: readable ? 'ok' : 'empty', reachable: true, url: url.href, title, content: readable.slice(0, maxBytes), length: text.length, truncated: text.length >= maxBytes, links };
}

async function probe(query, options) {
  const started = Date.now();
  const details = { query, categories: options.categories };
  try { return { ...details, ...await searchSearXNG(query, options), ms: Date.now() - started }; }
  catch (error) { return failure(error, { ...details, ms: Date.now() - started }); }
}

function aggregate(probes) {
  const successful = probes.filter(result => result.ok);
  const results = successful.flatMap(result => result.results);
  const unresponsive = [...new Map(probes.flatMap(result => result.unresponsive || []).map(entry => [JSON.stringify(entry), entry])).values()];
  const ok = successful.length > 0;
  return {
    ok,
    status: !ok ? 'error' : probes.some(result => !result.ok || result.status === 'degraded') ? 'degraded' : results.length ? 'ok' : 'empty',
    reachable: probes.some(result => result.reachable),
    engines: observedEngines(results), unresponsive, probes,
    ...(!ok ? { error: `All ${probes.length} search probes failed` } : {}),
  };
}

export function extractKeywords(texts, maxWords = 6, exclude = []) {
  const skip = new Set(exclude.map(word => word.toLowerCase()));
  const freq = new Map();
  for (const text of texts) {
    for (const word of text.toLowerCase().replace(/[^a-z0-9\s-]/g, '').split(/\s+/)
      .filter(word => word.length > 3 && !STOP_WORDS.has(word) && !/^\d+$/.test(word) && !skip.has(word))) {
      freq.set(word, (freq.get(word) || 0) + 1);
    }
  }
  return [...freq].sort((a, b) => b[1] - a[1]).slice(0, maxWords).map(([word]) => word);
}

function printResult(result, index) {
  console.log(`  ${index}. ${result.title || 'Untitled'}`);
  console.log(`     ${result.url || ''}`);
  if (typeof result.content === 'string' && result.content) console.log(`     ${result.content.slice(0, 200)}${result.content.length > 200 ? '…' : ''}`);
  if (result.engine) console.log(`     [${result.engine}]`);
  console.log();
}

function printSearch(data) {
  console.log(`\n Creative Search — "${data.query}"\n`);
  console.log(`   Categories: ${data.categories}`);
  console.log(`   Results: ${data.count}\n`);
  if (data.unresponsive.length) console.log(`   Unresponsive engines: ${engineErrors(data.unresponsive)}`);
  if (!data.count) console.log('No results found.');
  data.results.forEach((result, i) => printResult(result, i + 1));
}

/** Only the explicit remember command calls the host memory writer. */
function rememberToTR(title, body, tags) {
  const cli = process.env.TR_CLI || (process.env.TR_PACKAGE_ROOT && path.join(process.env.TR_PACKAGE_ROOT, 'bin/total-recall.mjs'));
  if (!cli) return { ok: false, exitCode: null, error: 'Total Recall CLI path unavailable; run through the native plugin host' };
  try {
    const result = spawnSync(process.execPath, [cli, 'remember', 'fact', `[${title}]\n\n${body.slice(0, 8000)}`, '--tags', tags], { timeout: 15000, encoding: 'utf8' });
    const ok = !result.error && !result.signal && result.status === 0;
    return { ok, exitCode: result.status, signal: result.signal || null, stdout: result.stdout || '', stderr: result.stderr || '',
      ...(!ok ? { error: result.error?.message || (result.signal ? `Memory writer terminated by ${result.signal}` : `Memory writer exited ${result.status}`) } : {}) };
  } catch (error) { return { ok: false, exitCode: null, error: error.message }; }
}

export async function run(argv) {
  const subcommand = argv[3] || 'help';
  const args = argv.slice(4);
  const optionsEnd = args.indexOf('--');
  const optionArgs = optionsEnd === -1 ? args : args.slice(0, optionsEnd);
  const json = subcommand === '--json' || optionArgs.includes('--json');
  if (['help', '--help', '-h', '--json'].includes(subcommand) || optionArgs.some(arg => ['--help', '-h'].includes(arg))) {
    return finish({ ok: true, status: 'ok', usage: USAGE, commands: COMMANDS }, json, () => console.log(USAGE));
  }
  try {
    if (!COMMANDS.includes(subcommand)) throw new Error(`Unknown subcommand: ${subcommand}`);
    if (subcommand === 'config') return await configure([argv[0], argv[1], argv[2], ...args]);
    const allowOptions = subcommand === 'search' ? ['--sources', '--limit', '--quick', '--timeout']
      : subcommand === 'deep' ? ['--sources', '--limit', '--quick', '--timeout']
      : ['source', 'query', 'categories', 'news', 'images', 'videos'].includes(subcommand) ? ['--limit']
        : subcommand === 'fetch' ? ['--allow-local'] : [];
    const parsed = parseOptions(args, subcommand === 'query', allowOptions);
    let query = parsed.terms.join(' ').trim();
    if (subcommand === 'search' && !query) throw new Error('Usage: total-recall csearch search [--sources a,b] [--limit N] <terms> [--json]');
    if (subcommand === 'source' && (parsed.terms.length < 2 || !parsed.terms.slice(1).join(' ').trim())) throw new Error('Usage: total-recall csearch source <name> <terms> [--limit N] [--json]');
    if (['query', 'deep', 'remember', 'answers', 'suggest', 'fetch'].includes(subcommand) && !query) throw new Error(`Usage: total-recall csearch ${subcommand} <${subcommand === 'fetch' ? 'url' : subcommand === 'suggest' ? 'prefix' : 'terms'}> [--json]`);
    if (['health', 'stats', 'engines'].includes(subcommand) && query) throw new Error(`${subcommand} does not accept search terms`);
    let categories = parsed.categories;
    if (['news', 'images', 'videos'].includes(subcommand)) {
      if (!query) throw new Error(`Usage: total-recall csearch ${subcommand} <terms> [--json]`);
      categories = subcommand;
    }
    if (subcommand === 'categories' && parsed.terms.length && parsed.terms[0] !== 'list') {
      categories = parsed.terms[0];
      query = parsed.terms.slice(1).join(' ').trim();
      if (!query) throw new Error('Usage: total-recall csearch categories <cat1,cat2> <terms> [--json]');
    } else if (subcommand === 'categories' && parsed.terms.length > 1) throw new Error('categories list does not accept search terms');
    const cfg = await loadConfig();
    categories ??= cfg.categories.join(',');

    switch (subcommand) {
      case 'sources': {
        const all = listSources();
        const wanted = parsed.terms[0]?.toLowerCase();
        const category = wanted && wanted !== 'list' ? wanted : null;
        const sources = category ? all.filter(source => source.categories.includes(category)) : all;
        const data = { ok: true, status: sources.length ? 'ok' : 'empty', count: sources.length, categories: [...new Set(all.flatMap(source => source.categories))].sort(), sources };
        return finish(data, json, () => {
          console.log('\n Creative Search — Free Sources\n');
          for (const source of sources) console.log(`  ${source.id.padEnd(16)} ${source.categories.join(', ')} — ${source.label}${source.kind === 'searxng-bang' ? ` (${source.bang})` : ''}`);
          console.log(`\n  Categories: ${data.categories.join(', ')}`);
        });
      }
      case 'source': {
        const [name, ...rest] = parsed.terms;
        const q = rest.join(' ').trim();
        const searchFn = (text, opts) => searchSearXNG(text, { limit: opts.limit, config: cfg });
        const data = await searchSource(name, q, { limit: parsed.limit ?? 10, searchFn });
        return finish(data, json, data => {
          console.log(`\n ${data.label} — "${q}" (${data.status})\n`);
          if (data.error) console.error(`  ${data.error}`);
          for (const [i, r] of (data.results || []).entries()) console.log(`  ${i + 1}. ${r.title}\n     ${r.url}${r.snippet ? `\n     ${r.snippet.slice(0, 200)}` : ''}`);
        });
      }
      case 'search': {
        const searchFn = (text, opts) => searchSearXNG(text, { limit: opts.limit, config: cfg });
        const ids = parsed.quick ? QUICK_SOURCE_IDS : parsed.sources;
        const data = await searchSources(ids, query, { limit: parsed.limit ?? (parsed.quick ? 5 : 10), searchFn, ...(parsed.timeout ? { timeoutMs: parsed.timeout } : {}) });
        return finish(data, json, data => {
          console.log(`\n Creative Search — "${data.query}" across ${data.sources.length} sources (${data.status})\n`);
          for (const outcome of data.outcomes) console.log(`  ${outcome.source}: ${outcome.ok ? `${outcome.count} results` : `ERROR ${outcome.error}`}`);
          console.log('');
          data.results.forEach((r, i) => console.log(`  ${i + 1}. ${r.title} [${(r.sources || [r.source]).join(', ')}]\n     ${r.url}`));
          if (!data.ok) console.error(data.error);
        });
      }
      case 'answers': {
        const data = { query, categories, ...await searchSearXNG(query, { categories, config: cfg, limit: cfg.maxResults, includeExtras: true }) };
        return finish(data, json, data => {
          console.log(`\n Creative Search — answers for "${data.query}"\n`);
          if (data.answers?.length) { console.log('Answers:'); data.answers.forEach(answer => console.log(`  ${answer}`)); }
          if (data.corrections?.length) { console.log('Corrections:'); data.corrections.forEach(item => console.log(`  ${item}`)); }
          if (data.suggestions?.length) { console.log('Suggestions:'); data.suggestions.forEach(item => console.log(`  ${item}`)); }
          if (data.infoboxes?.length) { console.log('Infoboxes:'); data.infoboxes.forEach(box => console.log(`  ${box.infobox}`)); }
          if (!data.answers?.length && !data.corrections?.length && !data.suggestions?.length && !data.infoboxes?.length) console.log('No instant answers, corrections or suggestions found.');
        });
      }
      case 'suggest': {
        const data = await autocomplete(query, { config: cfg });
        return finish(data, json, data => {
          if (!data.count) console.log(`No suggestions for "${data.query}".`);
          else data.suggestions.forEach(item => console.log(`  ${item}`));
        });
      }
      case 'fetch': {
        const data = await fetchPage(query, { config: cfg, allowLocal: parsed.allowLocal });
        return finish(data, json, data => {
          console.log(`\n ${data.title || data.url}\n ${data.url}\n`);
          console.log((data.content || '').slice(0, 2000));
        });
      }
      case 'news':
      case 'images':
      case 'videos': {
        const data = { query, categories, ...await searchSearXNG(query, { categories, config: cfg, limit: parsed.limit ?? (subcommand === 'news' ? Math.min(cfg.maxResults, 25) : cfg.maxResults) }) };
        return finish(data, json, printSearch);
      }
      case 'query':
      case 'categories': {
        if (subcommand === 'categories' && (!parsed.terms.length || parsed.terms[0] === 'list')) {
          const available = await configuredEngines(cfg);
          const data = { ok: true, status: available.categories.length ? 'ok' : 'empty', categories: available.categories };
          return finish(data, json, () => {
            console.log('Configured Search Categories\n');
            available.categories.forEach(category => console.log(`  ${category}`));
          });
        }
        const data = { query, categories, ...await searchSearXNG(query, { categories, config: cfg, limit: parsed.limit ?? (subcommand === 'categories' ? 25 : cfg.maxResults) }) };
        return finish(data, json, printSearch);
      }
      case 'health': {
        const data = await probe('health', { categories: 'general', limit: 5, config: cfg });
        return finish(data, json, () => {
          console.log(`\n SearXNG is ${data.ok ? data.status === 'ok' ? 'healthy' : data.status === 'empty' ? 'reachable (no results)' : 'degraded' : 'unavailable'} (${data.ms}ms)\n`);
          console.log(`   Results:  ${data.count ?? 0}`);
          console.log(`   Engines:  ${data.engines?.join(', ') || 'none observed'}`);
          if (data.unresponsive?.length) console.log(`   Unresponsive engines: ${engineErrors(data.unresponsive)}`);
          if (!data.ok) console.error(data.error);
        });
      }
      case 'engines':
      case 'stats': {
        const probes = [];
        const selection = engineSelection(cfg);
        for (const { label, ...options } of PROBES) probes.push({ label, ...await probe(options.query, { ...options, config: cfg, selection, limit: 10 }) });
        const summary = aggregate(probes);
        if (subcommand === 'engines') return finish({ ...summary, count: summary.engines.length }, json, data => {
          console.log('Observed engines from category search probes:\n');
          data.engines.forEach(engine => console.log(`   ${engine}`));
          for (const item of probes) {
            if (!item.ok) console.error(`   ${item.label}: ${item.error}`);
            else if (item.unresponsive.length) console.log(`   ${item.label}: ${engineErrors(item.unresponsive)}`);
          }
          console.log(`\n   Total: ${data.count} observed engines; status: ${data.status}`);
        });
        const stats = Object.create(null);
        const entry = engine => stats[engine] ??= { hits: 0, errors: 0, totalMs: 0, queries: [] };
        for (const item of probes) {
          for (const engine of item.engines || []) {
            const row = entry(engine); row.hits++; row.totalMs += item.ms; row.queries.push(item.label);
          }
          for (const engine of new Set((item.unresponsive || []).map(engineName))) entry(engine).errors++;
        }
        return finish({ ...summary, stats }, json, () => {
          console.log('Creative Search — Engine Statistics\n');
          for (const item of probes) console.log(`   ${item.label}: ${item.ok ? `${item.count} results in ${item.ms}ms (${item.status})` : `ERROR: ${item.error}`}`);
          console.log('\nEngine                     Hits  Errors  Avg ms');
          for (const [engine, row] of Object.entries(stats).sort((a, b) => b[1].hits - a[1].hits)) {
            console.log(`${engine.padEnd(27)}${String(row.hits).padEnd(6)}${String(row.errors).padEnd(8)}${row.hits ? Math.round(row.totalMs / row.hits) : '-'}`);
          }
          if (summary.unresponsive.length) console.log(`Unresponsive engines: ${engineErrors(summary.unresponsive)}`);
          if (!summary.ok) console.error(summary.error);
        });
      }
      case 'remember': {
        const search = { query, categories, ...await searchSearXNG(query, { categories, config: cfg, limit: Math.min(cfg.maxResults, 50) }) };
        if (!search.count) return finish({ ...search, saved: false }, json, () => console.log('No results found. Nothing to remember.'));
        const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
        const body = search.results.map((result, i) => `${i + 1}. [${result.title || 'Untitled'}](${result.url || ''})\n   ${typeof result.content === 'string' ? result.content.slice(0, 300) : ''}`).join('\n\n');
        const receipt = rememberToTR(`Creative Search: ${query}`, body, `csearch,${slug}`);
        const data = { ...search, ok: receipt.ok, status: receipt.ok ? search.status : 'error', saved: receipt.ok, receipt,
          ...(!receipt.ok ? { error: receipt.error } : {}) };
        const exitCode = receipt.ok ? 0 : Number.isInteger(receipt.exitCode) && receipt.exitCode > 0 && receipt.exitCode < 256 ? receipt.exitCode : 1;
        return finish(data, json, () => {
          if (data.saved) console.log(`Saved ${search.count} results to TR memory.`);
          else { console.error(`Save failed: ${receipt.error}${receipt.stderr ? `: ${receipt.stderr.trim()}` : ''}`); printSearch(search); }
        }, exitCode);
      }
      case 'deep': {
        // Retrieve -> follow up -> rank -> report. The SearXNG category probes run concurrently
        // (the contract), and an optional source fan-out (--sources / --quick) adds the keyed
        // general-web providers and the free sources in parallel with them.
        const selection = engineSelection(cfg);
        const probeCategories = ['general', 'science', 'news'];
        const [initialProbes, initialFanout] = await Promise.all([
          Promise.all(probeCategories.map(category => probe(query, { categories: category, limit: 10, config: cfg, selection }))),
          parsed.quick || parsed.sources?.length
            ? searchSources(parsed.quick ? QUICK_SOURCE_IDS : parsed.sources, query, { limit: 10, timeoutMs: 8000, searchFn: (text, opts) => searchSearXNG(text, { limit: opts.limit, config: cfg }) })
            : Promise.resolve(null),
        ]);
        const probes = [...initialProbes];
        const rank = (results) => {
          const terms = query.toLowerCase().split(/\s+/).filter(t => t.length > 2);
          const tier = { brave: 3, tavily: 3, exa: 3, github: 2, npm: 2, stackexchange: 2, arxiv: 2, crossref: 2, wikipedia: 1 };
          return results
            .map(r => {
              const text = `${r.title || ''} ${r.snippet || r.content || ''}`.toLowerCase();
              const overlap = terms.reduce((n, t) => n + (text.includes(t) ? 1 : 0), 0);
              const weight = Math.max(...(r.sources || [r.source]).map(x => tier[x] || 1));
              return { ...r, score: overlap * 2 + weight };
            })
            .sort((a, b) => b.score - a.score);
        };
        const seen = new Set();
        const unique = results => results.filter(result => {
          const key = result.url || result.title;
          if (!key || seen.has(key)) return false;
          seen.add(key); return true;
        });
        const initial = unique([
          ...(initialFanout ? rank(initialFanout.results || []) : []),
          ...rank(probes.flatMap(result => result.results || []).map(r => ({ ...r, sources: [r.engine || 'searxng'] }))),
        ]).slice(0, 12);
        const keywords = extractKeywords(
          initial.flatMap(result => [result.title, result.content].filter(text => typeof text === 'string')),
          5,
          query.split(/\s+/).filter(Boolean),
        );
        const [followUpProbes, followUpFanout] = await Promise.all([
          Promise.all(keywords.slice(0, 3).map(keyword => probe(`${query} ${keyword}`, { categories: 'science,general', limit: 5, config: cfg, selection }))),
          parsed.quick || parsed.sources?.length
            ? Promise.all(keywords.slice(0, 3).map(keyword => searchSources(parsed.quick ? QUICK_SOURCE_IDS : parsed.sources, `${query} ${keyword}`, { limit: 5, timeoutMs: 8000, searchFn: (text, opts) => searchSearXNG(text, { limit: opts.limit, config: cfg }) })))
            : Promise.resolve([]),
        ]);
        probes.push(...followUpProbes);
        const followUps = [
          ...followUpFanout.flatMap(f => f.results || []),
          ...followUpProbes.flatMap(result => result.results || []),
        ];
        const results = [...initial, ...unique(rank(followUps)).slice(0, 10)];
        const summary = aggregate(probes);
        const sourcesLine = results.flatMap(r => r.sources || [r.source]).filter(Boolean);
        const cited = results.slice(0, 8).map((r, i) => {
          const src = (r.sources || [r.source]).join(', ');
          const raw = r.snippet ?? r.content ?? '';
          const snip = raw ? ` — ${String(raw).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#0?39;/g, "'").slice(0, 160)}` : '';
          return `[S${i + 1}] ${r.title || 'Untitled'} — ${r.url || ''} (${src})${snip}`;
        });
        const report = [
          `# Deep Research: ${query}`, '', `Status: ${summary.status}`, '',
          `## Evidence for synthesis (${cited.length} sources, ranked; cite [S1].. in your answer)`,
          ...cited,
          '', `## Sources Found (${results.length})`,
          ...results.map((result, i) => `- [S${i + 1}] [${result.title || 'Untitled'}](${result.url || ''}) — ${decodeEntities(typeof result.content === 'string' ? result.content : typeof result.snippet === 'string' ? result.snippet : '').slice(0, 140)}`),
          '', '## Key Terms', keywords.join(', ') || '(none extracted)',
          '', '## Observed Sources', [...new Set(sourcesLine)].join(', ') || '(none)',
          ...probes.filter(result => !result.ok || result.unresponsive?.length).map(result => `\nProbe ${result.categories} / ${result.query}: ${result.error || engineErrors(result.unresponsive)}`),
        ].join('\n');
        return finish({ ...summary, query, results, count: results.length, sources: results.length, keywords, engines: observedEngines(results), report }, json, data => {
          console.log(report);
          if (!data.ok) console.error(data.error);
        });
      }
    }
  } catch (error) {
    return finish(failure(error, { ...(subcommand === 'remember' ? { saved: false } : {}) }), json);
  }
}
