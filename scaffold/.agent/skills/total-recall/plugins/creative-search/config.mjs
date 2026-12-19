/**
 * Creative Search config — view and update plugin settings.
 */
import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const DEFAULTS = {
  searxngUrl: '',
  defaultLang: 'en',
  maxResults: 15,
  categories: ['general', 'science'],
  deepResearchSteps: 3,
  autoSave: false,
  timeoutMs: 10000,
  includeSnippets: true,
  engines: [],
};

const CATEGORY_DESCRIPTIONS = {
  categories: 'Default search categories (comma-separated: general,science,news,images,videos,music,it,files,social media)',
  engines: 'Explicit configured engine names (comma-separated; empty uses instance defaults)',
  deepResearchSteps: 'Number of iterative search rounds in deep research (1-5)',
  autoSave: 'Automatically save searches to TR memory (true/false)',
  maxResults: 'Maximum results per search',
  includeSnippets: 'Include content snippets in results',
  searxngUrl: 'SearXNG instance URL',
  defaultLang: 'Default search language',
  timeoutMs: 'Request timeout in milliseconds',
};

export function validateConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Configuration must be an object');
  for (const key of Object.keys(input)) if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`Unsupported setting: ${key}`);
  const config = { ...DEFAULTS, ...input };
  if (typeof config.searxngUrl !== 'string') throw new Error('Instance URL must be a string');
  if (config.searxngUrl) {
    const url = new URL(config.searxngUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Use HTTP(S) without URL credentials, query or fragment');
    config.searxngUrl = url.href.replace(/\/$/, '');
  }
  for (const [key, min, max] of [['maxResults', 1, 100], ['timeoutMs', 100, 60000], ['deepResearchSteps', 1, 5]]) {
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(`${key} must be ${min}..${max}`);
  }
  for (const key of ['categories', 'engines']) if (!Array.isArray(config[key]) || config[key].some(v => typeof v !== 'string' || !v.trim())) throw new Error(`${key} must contain strings`);
  if (config.engines.some(engine => !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/.test(engine))) throw new Error('Invalid engine identifier');
  for (const key of ['autoSave', 'includeSnippets']) if (typeof config[key] !== 'boolean') throw new Error(`${key} must be boolean`);
  if (typeof config.defaultLang !== 'string' || !config.defaultLang.trim()) throw new Error('Language must be nonempty');
  return config;
}

async function hostApi({ packageRoot = process.env.TR_PACKAGE_ROOT, projectRoot = process.cwd(), plugin } = {}) {
  if (!packageRoot) throw new Error('Run through the Total Recall plugin host');
  if (!path.isAbsolute(packageRoot) || JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).name !== 'total-recall-brain') throw new Error('Invalid native Total Recall host');
  const load = name => import(pathToFileURL(path.join(packageRoot, 'src/core', name)).href);
  const [{ getPlugin }, store] = await Promise.all([load('plugin-loader.mjs'), load('plugin-store.mjs')]);
  const installed = plugin || getPlugin('creative-search', projectRoot);
  if (!installed?.valid) throw new Error('Install Creative Search first');
  return { plugin: installed, store };
}

async function readSharedEndpoint({ packageRoot = process.env.TR_PACKAGE_ROOT, projectRoot } = {}) {
  try {
    const { loadPluginModule } = await import(pathToFileURL(path.join(packageRoot, 'src/core/plugin-runtime.mjs')).href);
    const scope = { activeRequired: true, projectRoot };
    const { hostSecretsBrainDir } = await loadPluginModule('auth', 'host-secrets-store', scope);
    const { getSecret } = await loadPluginModule('auth', 'secrets-store', scope);
    const result = await getSecret(hostSecretsBrainDir(), 'SEARXNG_URL', { actor: 'creative-search', action: 'use' });
    return result.found ? result.value : '';
  } catch {
    throw new Error('Could not read the shared search endpoint from Auth');
  }
}

export async function resolveSearchSettings(settings, envEndpoint, readEndpoint) {
  const configured = validateConfig({ ...settings, ...(envEndpoint ? { searxngUrl: envEndpoint } : {}) });
  if (configured.searxngUrl) {
    return { config: configured, endpointSource: envEndpoint ? 'environment' : 'settings' };
  }
  const endpoint = await readEndpoint();
  try {
    return { config: validateConfig({ ...configured, searxngUrl: endpoint }), endpointSource: endpoint ? 'auth' : 'unset' };
  } catch {
    throw new Error('Auth contains an invalid search endpoint');
  }
}

async function readSettings(host) {
  const { plugin, store } = await hostApi(host);
  const raw = store.readPluginRecord(plugin)?.search_config || {};
  const config = Object.fromEntries(Object.entries(raw).filter(([k]) => Object.hasOwn(DEFAULTS, k)));
  return resolveSearchSettings(config, process.env.SEARXNG_URL, () => readSharedEndpoint(host));
}

export async function loadConfig(host) {
  return (await readSettings(host)).config;
}

export async function saveConfig(config, host) {
  const { plugin, store } = await hostApi(host);
  const normalized = validateConfig(config);
  await store.patchPluginRecord(plugin, { search_config: normalized });
  return normalized;
}

/** Current instance's configured capabilities, not a hardcoded vendor list. */
export async function configuredEngines(config, fetchImpl = fetch) {
  if (!config.searxngUrl) throw new Error('Configure the search instance first');
  const response = await fetchImpl(`${config.searxngUrl}/config`, { signal: AbortSignal.timeout(config.timeoutMs) });
  if (!response.ok) throw new Error('Unable to read configured search engines');
  const data = await response.json();
  if (!Array.isArray(data.engines) || data.engines.some(engine => typeof engine.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$/.test(engine.name))) throw new Error('Invalid configured engine response');
  return { engines: data.engines.map(engine => ({ name: engine.name, categories: Array.isArray(engine.categories) ? engine.categories : [], enabled: engine.enabled === true })), categories: Array.isArray(data.categories) ? data.categories : [] };
}

const CONFIG_USAGE = `Usage: total-recall csearch config show|set <key> <value>|apply <JSON>|engines|reset

Valid keys:
${Object.entries(CATEGORY_DESCRIPTIONS).map(([k, desc]) => `  ${k} — ${desc}`).join('\n')}`;

/** Setting types come from the declared defaults, never from JS coercion of the value. */
export function coerceSetting(key, value) {
  const type = Array.isArray(DEFAULTS[key]) ? 'array'
    : typeof DEFAULTS[key] === 'boolean' ? 'boolean'
    : typeof DEFAULTS[key] === 'number' ? 'number'
    : 'string';
  if (type === 'array') return value ? value.split(',').map(s => s.trim()).filter(Boolean) : [];
  if (type === 'boolean') {
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new Error(`${key} must be true or false`);
  }
  if (type === 'number') return Number(value);
  return value;
}

export async function run(argv) {
  // cli.mjs passes [node, entry, namespace, subcommand, ...args]; the subcommand
  // sits at index 3 with its arguments after it.
  const subArgv = argv[3] === 'config' ? argv.slice(4) : argv.slice(3);
  const sub = subArgv[0] && !subArgv[0].startsWith('-') ? subArgv[0] : 'show';
  const rest = subArgv[0] === sub ? subArgv.slice(1) : subArgv;
  const json = argv.includes('--json');
  const optionArgs = rest.filter(arg => arg === '--json' || arg.startsWith('-'));
  const positional = rest.filter(arg => arg !== '--json' && !arg.startsWith('-'));
  const rejectOptions = allowed => {
    const unknown = optionArgs.filter(arg => !allowed.includes(arg));
    if (unknown.length) throw new Error(`Unknown option: ${unknown[0]}. Use total-recall csearch config show|set|apply|engines|reset.`);
  };
  switch (sub) {
    case 'show': {
      rejectOptions(['--json']);
      if (positional.length) throw new Error(`config show does not accept arguments: ${positional.join(' ')}`);
      const { config, endpointSource } = await readSettings();
      const c = {
        ...config,
        searxngUrl: endpointSource === 'auth' ? '' : config.searxngUrl,
        endpointSource,
        endpointConfigured: Boolean(config.searxngUrl),
      };
      if (json) { console.log(JSON.stringify(c)); return { data: c }; }
      console.log('\n  Creative Search — Configuration\n');
      for (const [k, v] of Object.entries(c)) {
        const desc = CATEGORY_DESCRIPTIONS[k];
        console.log(`  ${k}: ${JSON.stringify(v)}`);
        if (desc) console.log(`       ${desc}`);
        console.log();
      }
      console.log('  Storage: SSSS plugin record\n');
      return { data: c };
    }
    case 'set': {
      rejectOptions(['--json']);
      const [key, value, ...extra] = positional;
      if (!key || value === undefined || extra.length) {
        const message = `Usage: total-recall csearch config set <key> <value> [--json]`;
        if (json) console.log(JSON.stringify({ ok: false, status: 'error', error: message, keys: Object.keys(CATEGORY_DESCRIPTIONS) }));
        else { console.error(message); console.log(`\nValid keys:\n${Object.entries(CATEGORY_DESCRIPTIONS).map(([k, d]) => `  ${k} — ${d}`).join('\n')}`); }
        process.exitCode = 1;
        return { data: { ok: false, status: 'error', error: message }, exitCode: 1 };
      }
      if (!Object.hasOwn(DEFAULTS, key)) throw new Error(`Unsupported setting: ${key}`);
      const { plugin, store } = await hostApi();
      const c = validateConfig(store.readPluginRecord(plugin)?.search_config || {});
      c[key] = coerceSetting(key, value);
      const updated = await saveConfig(c);
      const data = { ok: true, status: 'ok', key, value: updated[key] };
      if (json) console.log(JSON.stringify(data));
      else console.log(` Set ${key} = ${JSON.stringify(updated[key])}`);
      return { data };
    }
    case 'apply': {
      rejectOptions(['--json']);
      if (positional.length !== 1) throw new Error('config apply takes exactly one JSON object argument');
      const patch = JSON.parse(positional[0]);
      const { plugin, store } = await hostApi();
      const current = store.readPluginRecord(plugin)?.search_config || {};
      const updated = await saveConfig({ ...current, ...patch });
      // saveConfig normalizes stored settings only; it never persists the Auth-resolved endpoint.
      console.log(JSON.stringify(updated)); return { data: updated };
    }
    case 'engines': {
      rejectOptions(['--json']);
      if (positional.length) throw new Error('config engines does not accept arguments');
      const data = await configuredEngines(await loadConfig());
      console.log(JSON.stringify(data)); return { data };
    }
    case 'reset': {
      rejectOptions(['--json']);
      if (positional.length) throw new Error('config reset does not accept arguments');
      await saveConfig({ ...DEFAULTS });
      if (json) console.log(JSON.stringify(DEFAULTS)); else console.log(' Config reset to defaults');
      return { data: { ...DEFAULTS } };
    }
    case 'help':
    case '--help':
    case '-h':
      console.log(CONFIG_USAGE);
      return { data: { ok: true, usage: CONFIG_USAGE } };
    default: {
      const message = `Unknown config subcommand: ${sub}. ${CONFIG_USAGE}`;
      if (json) console.log(JSON.stringify({ ok: false, status: 'error', error: message }));
      else { console.error(`Unknown config subcommand: ${sub}`); console.log(CONFIG_USAGE); }
      process.exitCode = 1;
      return { data: { ok: false, status: 'error', error: message }, exitCode: 1 };
    }
  }
}
