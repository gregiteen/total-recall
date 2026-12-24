/**
 * src/core/cli-semantic-index.mjs
 *
 * Automatic semantic indexing and discovery across all Total Recall CLI verbs:
 *   - 68+ built-in core commands (CLI_COMMANDS)
 *   - 270+ plugin operations from discovered plugins (plugin.json)
 *   - Dynamic composed commands (commandScopeDirectories)
 *
 * Provides zero-cost embedding via local/mesh Ollama (nomic-embed-text:latest)
 * with incremental content-hash caching in memory-derived/cli-semantic-index.json.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { CLI_COMMANDS } from './cli-commands.mjs';
import { buildPluginCatalog, buildPluginCatalogWithProviders, missingComposedFields } from './plugin-catalog.mjs';
import { getEmbedding, cosineSimilarity } from './embeddings.mjs';
import { logger } from './logger.mjs';
import { atomicWrite } from './vault.mjs';

/** Usage text for declared plugin arguments: positional as <label>, flags as [--flag <label>] or [--flag]. */
export function formatSubcommandArgs(args) {
  if (typeof args === 'string') return args ? ` ${args}` : '';
  if (!Array.isArray(args)) return '';
  const parts = [];
  for (const arg of args) {
    if (!arg || typeof arg !== 'object') continue;
    const label = String(arg.name || arg.label || 'value').replace(/\s+/g, '-');
    if (arg.positional || !arg.flag) parts.push(arg.required ? `<${label}>` : `[${label}]`);
    else if (arg.type === 'boolean') parts.push(arg.required ? arg.flag : `[${arg.flag}]`);
    else parts.push(arg.required ? `${arg.flag} <${label}>` : `[${arg.flag} <${label}>]`);
  }
  return parts.length ? ` ${parts.join(' ')}` : '';
}

/** Canonical descriptions and usage signatures for built-in core commands. */
const CORE_METADATA = {
  app: {
    description: 'Launch or inspect the Total Recall web application interface.',
    usage: 'total-recall app [options]',
    effect: 'read'
  },
  init: {
    description: 'Bootstrap a portable global or project memory brain.',
    usage: 'total-recall init [--project]',
    effect: 'write'
  },
  setup: {
    description: 'Interactive terminal provision wizard for keys, models, and configuration.',
    usage: 'total-recall setup',
    effect: 'write'
  },
  start: {
    description: 'Launch the foreground HTTP brain server daemon on the cloud host (cloud host only).',
    usage: 'total-recall start',
    effect: 'write'
  },
  startup: {
    description: 'Session start runtime health check: verify server, brain, daemon, SSSS, plugin checks, and harnesses (check) or start missing configured local services (ensure).',
    usage: 'total-recall startup [check|ensure] [--json]',
    effect: 'write'
  },
  server: {
    description: 'Repair and verify the macOS server LaunchAgent for this package.',
    usage: 'total-recall server ensure [--dry-run]',
    effect: 'write'
  },
  deploy: {
    description: 'Deploy host runtime layers, daemon services, or launch browser setup.',
    usage: 'total-recall deploy [--ui]',
    effect: 'write'
  },
  doctor: {
    description: 'Health checks, file system integrity, and environment diagnostics.',
    usage: 'total-recall doctor',
    effect: 'read'
  },
  backup: {
    description: 'Create encrypted VFS backup of brain state.',
    usage: 'total-recall backup',
    effect: 'read'
  },
  prune: {
    description: 'Prune stale, expired, or superseded vault entries and caches.',
    usage: 'total-recall prune [--dry-run]',
    effect: 'write'
  },
  flag: {
    description: 'Record a bug, stall, friction point, or CLI/skill gap with evidence for Lesson Review.',
    usage: 'total-recall flag "<problem and evidence>"',
    effect: 'write'
  },
  dream: {
    description: 'Trigger memory consolidation sleep cycle.',
    usage: 'total-recall dream [--all-brains] [--dry-run] [--json]',
    effect: 'write'
  },
  lessons: {
    description: 'Inspect Lesson Review queue, run curation status checks, and review captured lessons.',
    usage: 'total-recall lessons [status|curate] [--global]',
    effect: 'read'
  },
  lint: {
    description: 'Validate SSSS schemas and markdown frontmatter formatting.',
    usage: 'total-recall lint',
    effect: 'read'
  },
  daemon: {
    description: 'Background worker management: start, stop, or inspect status.',
    usage: 'total-recall daemon [start|stop|status]',
    effect: 'write'
  },
  restore: {
    description: 'Restore brain state from an encrypted backup archive.',
    usage: 'total-recall restore <path>',
    effect: 'write'
  },
  upgrade: {
    description: 'Kernel model swap and runtime migration helpers.',
    usage: 'total-recall upgrade',
    effect: 'write'
  },
  update: {
    description: 'Auto-download and propagate Total Recall and SSSS updates across repos.',
    usage: 'total-recall update [--all-brains] [--apply]',
    effect: 'write'
  },
  release: {
    description: 'Verify release readiness, consumer package pins, and version propagation across repositories.',
    usage: 'total-recall release [verify|status]',
    effect: 'read'
  },
  friction: {
    description: 'Watchdog latency and session friction analysis.',
    usage: 'total-recall friction',
    effect: 'read'
  },
  chat: {
    description: 'Interactive terminal chat against local brain models.',
    usage: 'total-recall chat',
    effect: 'read'
  },
  status: {
    description: 'Inspect health and active brain connection status.',
    usage: 'total-recall status',
    effect: 'read'
  },
  remember: {
    description: 'Write-path memory: save facts, rules, or invariants into the vault of this project, the global brain, or any other brain named with --brain.',
    usage: 'total-recall remember <category> "<text>" [--global|--project|--brain <name|path>]',
    effect: 'write'
  },
  forget: {
    description: 'Delete a memory node by slug from this project, the global brain, or another brain named with --brain.',
    usage: 'total-recall forget <slug> [--global|--project|--brain <name|path>]',
    effect: 'write'
  },
  edit: {
    description: 'Change an existing memory node in place, in this project, the global brain, or another brain named with --brain. --superseded-by names the rule that replaces it and takes it out of force.',
    usage: 'total-recall edit <slug> ["<new content>"] [--status <status>] [--superseded-by <slug>|none] [--global|--project|--brain <name|path>]',
    effect: 'write'
  },
  recall: {
    description: 'Read-path memory search. Searches the global and current project brain, or other repositories\' brains selected with --brain, --all-brains or brain select; each result names its brain.',
    usage: 'total-recall recall "<query>" [--local] [--brain <name|path>]... [--all-brains] [--global|--project]',
    effect: 'read'
  },
  context: {
    description: 'Load task rule capsule or domain skill rules (--skill <id>) before running domain commands.',
    usage: 'total-recall context ["<task>" --action <a> | --skill <id>]',
    effect: 'read'
  },
  fs: {
    description: 'Owning CLI for reading, listing, finding, and grepping repository files.',
    usage: 'total-recall fs [read|list|find|grep]',
    effect: 'read'
  },
  compact: {
    description: 'Compact vault history, caches, or session context surfaces.',
    usage: 'total-recall compact',
    effect: 'write'
  },
  preflight: {
    description: 'Preflight gate receipt, plugin coverage audit, harness verification, and operator switch.',
    usage: 'total-recall preflight [ack|check|coverage|status|enable|disable|verify|report|install|mode]',
    effect: 'write'
  },
  'tr-preflight': {
    description: 'Mandatory session-start preflight: load compiled Total Recall rules and record gate receipt before any repository work.',
    usage: 'total-recall tr-preflight --ack --task "<task>" [--action read,edit,test]',
    effect: 'write'
  },
  'context-stats': {
    description: 'Inspect compiled rule token budgets, capsule sizes, and context-loading telemetry.',
    usage: 'total-recall context-stats [--json]',
    effect: 'read'
  },
  rules: {
    description: 'Inspect, list, show, verify, audit, or draft vault rules.',
    usage: 'total-recall rules [list|show <slug>|verify|audit|draft|apply]',
    effect: 'write'
  },
  search: {
    description: 'Query vault memory nodes via keyword and vector search, in the selected brains (alias of recall).',
    usage: 'total-recall search "<query>" [--brain <name|path>]... [--all-brains]',
    effect: 'read'
  },
  proposals: {
    description: 'Review or apply memory optimizer proposals.',
    usage: 'total-recall proposals [list|apply|revert]',
    effect: 'write'
  },
  proposal: {
    description: 'Inspect or evaluate a specific memory proposal.',
    usage: 'total-recall proposal <id>',
    effect: 'read'
  },
  task: {
    description: 'Enqueue asynchronous daemon task envelope.',
    usage: 'total-recall task <command>',
    effect: 'write'
  },
  share: {
    description: 'Capture links and text in the memory vault.',
    usage: 'total-recall share "<text>"',
    effect: 'write'
  },
  'generate-pat': {
    description: 'Generate personal access bearer token for APIs.',
    usage: 'total-recall generate-pat',
    effect: 'write'
  },
  key: {
    description: 'List, issue, or revoke dashboard and API access keys.',
    usage: 'total-recall key [list|issue|revoke]',
    effect: 'write'
  },
  keys: {
    description: 'List, issue, or revoke dashboard and API access keys.',
    usage: 'total-recall keys',
    effect: 'read'
  },
  pat: {
    description: 'Manage personal access bearer tokens.',
    usage: 'total-recall pat',
    effect: 'write'
  },
  'hash-password': {
    description: 'Hash an administrative password for the web dashboard.',
    usage: 'total-recall hash-password',
    effect: 'read'
  },
  'reset-password': {
    description: 'Reset the administrator password for the web dashboard.',
    usage: 'total-recall reset-password',
    effect: 'write'
  },
  compile: {
    description: 'Rebuild all instruction surfaces and vector indices.',
    usage: 'total-recall compile [--force]',
    effect: 'write'
  },
  rebuild: {
    description: 'Clean rebuild of instruction surfaces and memory caches.',
    usage: 'total-recall rebuild',
    effect: 'write'
  },
  snapshot: {
    description: 'Create instantaneous snapshot of current vault state.',
    usage: 'total-recall snapshot',
    effect: 'read'
  },
  migrate: {
    description: 'Run database or schema migrations on brain storage.',
    usage: 'total-recall migrate',
    effect: 'write'
  },
  backfill: {
    description: 'Backfill legacy records into modern SSSS format.',
    usage: 'total-recall backfill',
    effect: 'write'
  },
  ingest: {
    description: 'Ingest external Markdown files, session logs, or notes into vault.',
    usage: 'total-recall ingest <path>',
    effect: 'write'
  },
  import: {
    description: 'Import rule files from another brain or repository.',
    usage: 'total-recall import <path>',
    effect: 'write'
  },
  connect: {
    description: 'Wire IDE surfaces and clients to your brain.',
    usage: 'total-recall connect <client>',
    effect: 'write'
  },
  sync: {
    description: 'Synchronize remote brain instructions and vault changes.',
    usage: 'total-recall sync',
    effect: 'write'
  },
  relay: {
    description: 'Ship local sessions to remote brain worker.',
    usage: 'total-recall relay',
    effect: 'write'
  },
  uninstall: {
    description: 'Safely remove daemon hooks, launch agents, or local files.',
    usage: 'total-recall uninstall',
    effect: 'write'
  },
  map: {
    description: 'Visualize vault categories and knowledge graph links.',
    usage: 'total-recall map',
    effect: 'read'
  },
  brain: {
    description: 'List every brain on this machine, select which brains recall reads, switch brains on or off, register or inspect project brains, and relocate the shared global skills tree.',
    usage: 'total-recall brain [list [--json]|select <brain>...|select --all|select --clear|on|off|status|ensure|register|relocate-global]',
    effect: 'write'
  },
  config: {
    description: 'Inspect or modify brain configuration settings.',
    usage: 'total-recall config [get|set <key>]',
    effect: 'write'
  },
  skill: {
    description: 'Manage skill registry, tracking, and multi-repo propagation.',
    usage: 'total-recall skill [track|deploy|list]',
    effect: 'write'
  },
  'project-id': {
    description: 'Display or generate the unique project identifier.',
    usage: 'total-recall project-id',
    effect: 'read'
  },
  api: {
    description: 'Direct CLI gateway for internal HTTP and RPC API routes.',
    usage: 'total-recall api <endpoint>',
    effect: 'read'
  },
  brief: {
    description: 'Generate session-start briefing with state, runtime, and trackers.',
    usage: 'total-recall brief',
    effect: 'read'
  },
  group: {
    description: 'Manage cross-project skill groups and access sets.',
    usage: 'total-recall group [list|add|remove]',
    effect: 'write'
  },
  groups: {
    description: 'List or inspect cross-project skill groups.',
    usage: 'total-recall groups',
    effect: 'read'
  },
  help: {
    description: 'Offline interactive help system and semantic command search.',
    usage: 'total-recall help [topic|command]',
    effect: 'read'
  },
  cli: {
    description: 'Sub-second semantic CLI discovery and index management across core, plugin, and composed commands.',
    usage: 'total-recall cli [search "<query>"|index --refresh] [--json]',
    effect: 'read'
  },
  command: {
    description: 'Create or manage dynamic composed agent CLI commands.',
    usage: 'total-recall command [create|list|remove]',
    effect: 'write'
  },
  export: {
    description: 'Export memory vault as an OKF portable bundle.',
    usage: 'total-recall export <path>',
    effect: 'read'
  },
  harness: {
    description: 'Metaharness orchestration, task dispatch, and council consensus.',
    usage: 'total-recall harness [dispatch|council|usage]',
    effect: 'write'
  },
  watch: {
    description: 'Watch vault directory and automatically recompile surfaces.',
    usage: 'total-recall watch',
    effect: 'read'
  },
  agent: {
    description: 'Process controller for spawning, monitoring, and terminating agents across the mesh.',
    usage: 'total-recall agent [spawn|list|logs|kill]',
    effect: 'write'
  },
  agents: {
    description: 'List and inspect mesh agent processes.',
    usage: 'total-recall agents',
    effect: 'read'
  },
  new: {
    description: 'Scaffold a new project with SSSS and Total Recall plugins as owned bricks.',
    usage: 'total-recall new <name> [--with <plugins>]',
    effect: 'write'
  },
  plugin: {
    description: 'Plugin manager: list, install, search, info, vendor, and remove plugins.',
    usage: 'total-recall plugin [list|install|info|vendor|remove]',
    effect: 'write'
  },
  plugins: {
    description: 'List and inspect installed plugin namespaces.',
    usage: 'total-recall plugins',
    effect: 'read'
  },
  scaffold: {
    description: 'Scaffold a new Total Recall plugin or project layout.',
    usage: 'total-recall scaffold <name>',
    effect: 'write'
  },
  'scaffold-plugin': {
    description: 'Scaffold an official Total Recall plugin with standard structure.',
    usage: 'total-recall scaffold-plugin <name>',
    effect: 'write'
  }
};

// Core namespaces dispatch these concrete read operations. Keep argument syntax
// separate so an agent never treats a placeholder as an executable command.
const readOperations = [
  ['fs grep', '"<text>" [paths]', 'Search tracked files for literal text or a string in the repository'],
  ['fs read', '<path> [--lines A-B]', 'Read a file or display a line range from a path'],
  ['fs find', '<glob> [dir]', 'Find files by name, path or glob pattern'],
  ['fs list', '[dir]', 'List directory contents and file sizes'],
  ['lessons status', '[--global]', 'Check the lesson review queue, pending reviews and failures'],
  ['lessons curate --global', '', 'Show global CLI curator status and enabled curation targets'],
  ['preflight coverage', '[--dir <folder>] [--json]', 'Audit preflight plugin coverage: list plugins as declared or missing gate.tasks, gate.owned_commands, and agent README docs'],
  ['preflight status', '', 'Check whether the preflight gate is enabled or paused across harnesses'],
  ['preflight check', '[--repo <name>] [--json]', 'Verify whether a fresh preflight receipt covers this agent session'],
  ['preflight verify', '', 'Verify harness preflight adapter installation and synthetic deny enforcement'],
  ['preflight report', '', 'Report preflight harness adapter statuses and historical allow/deny decisions'],
  ['preflight mode', '[--json]', 'Show preflight operator state and configured plugin enforcement modes'],
  ['startup check', '[--json]', 'Read-only session-start health check for server, brain, daemon, SSSS, plugin startup checks, and harnesses'],
  ['cli search', '"<query>" [--json]', 'Sub-second semantic and keyword search across all Total Recall core, plugin, and composed CLI commands'],
  ['rules verify', '[--json]', 'Verify compiled rules for stale, orphaned, or broken entries'],
  ['rules show', '<slug>', 'Display the full text and metadata of a rule by slug'],
];

// Vocabulary for operations whose owners use a different term in their synopsis.
const vocabulary = new Map([
  ['total-recall tr-preflight', 'start session session start begin work load compiled rules mandatory first step preflight ack'],
  ['total-recall startup check', 'start session session start startup-check runtime health readiness check plugins daemon server'],
  ['total-recall brief', 'start session session start summary status trackers repo overview'],
  ['total-recall flag', 'report bug stall friction cli gap skill gap lesson review evidence'],
  ['total-recall cli search', 'find command discover cli verb semantic search help what command'],
  ['total-recall release', 'verify release consumer pins version propagation npm publish'],
  ['total-recall automations schedule', 'recurring task cron periodic timer repeat daily weekly monthly'],
  ['total-recall openwiki search', 'find topic topics project documentation docs wiki evidence'],
  ['total-recall git status', 'working tree edits pending changes repository status unstaged staged modified changed files paths current branch unsaved uncommitted'],
  ['total-recall git where', 'commit checked out checkout checkouts containing machines'],
  ['total-recall mesh nodes', 'list machines devices members hosts peers'],
  ['total-recall fs read', 'print selected lines line numbers number source file contents excerpt'],
  ['total-recall fs find', 'filenames wildcard glob locate filename matching'],
  ['total-recall fs grep', 'find phrase tracked files source literal exact text string lookup'],
  ['total-recall lessons status', 'waiting pending queue backlog'],
  ['total-recall lessons curate --global', 'curator cli curation targets'],
  ['total-recall automations list', 'automation schedules scheduled tasks timers recurring jobs'],
  ['total-recall plugin-manager list', 'registered plugin plugins inventory installed installation locally'],
  ['total-recall composable-cli list', 'find available composed command commands inventory'],
  ['total-recall preflight coverage', 'check preflight plugin coverage missing tasks owned commands docs gaps audit'],
  ['total-recall preflight verify', 'verify preflight gate adapters hooks synthetic deny flawless'],
  ['total-recall preflight status', 'is preflight enabled disabled paused switch status'],
]);

/** Compute a deterministic content hash for a harvested CLI verb. */
export function hashVerb(verb) {
  const { embedding, hash, ...metadata } = verb;
  const payload = JSON.stringify(metadata);
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/** Harvest all available CLI verbs across core, plugins, and composed scopes. */
export function harvestAllCliVerbs({ projectRoot = process.cwd(), catalog = buildPluginCatalog(projectRoot) } = {}) {
  const verbs = [];
  const seenIds = new Set();

  // 1. Built-in core commands
  for (const name of Object.keys(CLI_COMMANDS)) {
    const meta = CORE_METADATA[name] || {
      description: `Built-in command ${name}.`,
      usage: `total-recall ${name} [options]`,
      effect: null
    };
    const id = `core:${name}`;
    seenIds.add(id);
    verbs.push({
      id,
      name,
      verb: `total-recall ${name}`,
      category: 'core',
      plugin: null, kind: 'core', schema: null, callable: true,
      activation: { state: 'active', enabled: true }, declarationComplete: Boolean(meta.effect),
      provenance: { source: 'cli-commands.mjs' }, sourceIdentity: `core:${name}`,
      namespace: null,
      description: meta.description,
      usage: meta.usage,
      effect: meta.effect
    });
  }

  for (const [name, args, description] of readOperations) {
    const namespace = name.split(' ')[0];
    if (!CLI_COMMANDS[namespace]) continue;
    const verb = 'total-recall ' + name;
    const id = 'core:' + name;
    verbs.push({ id, name, namespace, verb, usage: [verb, args].filter(Boolean).join(' '),
      category: 'core', kind: 'core', plugin: null, schema: null, effect: 'read',
      callable: true, activation: { state: 'active', enabled: true }, description,
      provenance: { source: CLI_COMMANDS[namespace] }, sourceIdentity: id });
  }

  // Git forwards native commands. Only expose status when that owner is present.
  const git = catalog.capabilities.find(c => c.plugin === 'git' && c.kind === 'cli' && c.usage === 'total-recall git auth');
  if (git && !catalog.capabilities.some(c => c.usage === 'total-recall git status')) {
    verbs.push({ id: 'plugin:git:cli:status', plugin: 'git', kind: 'cli', name: 'status',
      category: 'plugin', namespace: 'git', verb: 'total-recall git status', usage: 'total-recall git status [--short]',
      description: 'Check Git status of staged, unstaged and untracked files', effect: 'read',
      callable: git.callable, activation: git.activation, provenance: git.provenance });
  }

  // Unified passive declarations, with the same identity and host activation as the catalog.
  const cliAliases = new Map((catalog.plugins || []).filter(p => typeof p.declaration?.cli?.alias === 'string')
    .map(p => [p.id, p.declaration.cli.alias]));
  for (const capability of catalog.capabilities) {
    const category = capability.kind === 'composed' ? 'composed' : 'plugin';
    const verb = capability.usage || capability.id;
    const usage = verb + (capability.kind === 'cli' ? formatSubcommandArgs(capability.args) : '');
    const alias = capability.kind === 'cli' && cliAliases.get(capability.plugin);
    verbs.push({ ...capability, ...(alias && { cliAlias: alias }), category, verb, usage, namespace: capability.kind === 'cli' ? verb.split(' ')[1] : null });
  }

  const declaredVerbs = new Set(verbs.map(v => v.verb));
  for (const operation of catalog.commands || []) {
    if (!operation.command || declaredVerbs.has(operation.command)) continue;
    const id = operation.id || `plugin:${operation.plugin}:cli:${operation.name}`;
    verbs.push({ ...operation, id, kind: 'cli', category: 'plugin', verb: operation.command,
      usage: operation.command + formatSubcommandArgs(operation.args),
      callable: operation.callable === true, cliAlias: cliAliases.get(operation.plugin) });
    declaredVerbs.add(operation.command);
  }
  return verbs.map(v => ({
    ...v,
    hash: hashVerb(v)
  }));
}

async function harvestAllCliVerbsWithProviders({ projectRoot = process.cwd(), catalog } = {}) {
  return harvestAllCliVerbs({ catalog: catalog ?? await buildPluginCatalogWithProviders(projectRoot) });
}

/**
 * Load an existing cli-semantic-index.json.
 *
 * An explicit `derivedDir` is authoritative: if it holds no index, this returns
 * null rather than borrowing another brain's index from the process working
 * directory or the home brain. That fallback made a build or query for one brain
 * silently reuse unrelated vectors, so a fresh directory appeared to have a
 * populated (and stale) index. The fallback survives only for the no-argument
 * call, where the caller genuinely has no candidate directory.
 */
export function loadCliSemanticIndex(derivedDir = null) {
  const candidateDirs = [];
  if (derivedDir) {
    // Explicit directory: never fall back to an ambient brain.
    candidateDirs.push(derivedDir);
  } else {
    candidateDirs.push(path.join(process.cwd(), '.agent', 'skills', 'total-recall', 'memory-derived'));
    candidateDirs.push(path.join(os.homedir(), '.agent', 'skills', 'total-recall', 'memory-derived'));
  }

  for (const dir of candidateDirs) {
    const filePath = path.join(dir, 'cli-semantic-index.json');
    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        return JSON.parse(raw);
      } catch {
        /* try next directory */
      }
    }
  }
  return null;
}

/**
 * Build or refresh the CLI semantic index.
 * Content-hash incremental: skips unchanged verbs.
 */
export async function buildCliSemanticIndex({
  derivedDir,
  skillsDir = null,
  projectRoot = process.cwd(),
  catalog,
  force = false,
  semantic = true,
  harvest = harvestAllCliVerbsWithProviders,
  localOnly = false,
  localProvider,
} = {}) {
  if (!derivedDir) {
    throw new Error('derivedDir is required to build CLI semantic index');
  }

  const harvested = await harvest({ projectRoot, skillsDir, catalog });
  const allowSemantic = Boolean(semantic);
  if (localOnly && !allowSemantic) throw Error('Local CLI index preparation requires semantic mode');
  const existing = loadCliSemanticIndex(derivedDir);
  if (localOnly) {
    return buildLocalCliIndex({ derivedDir, harvested, existing, force, provider: localProvider });
  }
  const existingMap = new Map();

  if (existing?.verbs && Array.isArray(existing.verbs)) {
    for (const item of existing.verbs) {
      if (item.id && Array.isArray(item.embedding) && item.embedding.length === 768) {
        existingMap.set(item.id, item);
      }
    }
  }

  let builtCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  const processedVerbs = [];

  // Process with bounded concurrency so CPU-bound local embedding runtimes are not saturated.
  const BATCH_SIZE = Math.max(1, Number(process.env.TR_CLI_INDEX_CONCURRENCY) || 2);
  for (let i = 0; i < harvested.length; i += BATCH_SIZE) {
    const batch = harvested.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map(async (verb) => {
      const prior = existingMap.get(verb.id);
      if (prior && prior.hash === verb.hash && (!force || !allowSemantic)) {
        processedVerbs.push({
          ...verb,
          embedding: prior.embedding,
          ...(prior.embeddingIdentity ? { embeddingIdentity: prior.embeddingIdentity } : {})
        });
        skippedCount++;
        return;
      }

      if (!allowSemantic) {
        processedVerbs.push({
          ...verb,
          embedding: null
        });
        skippedCount++;
        return;
      }

      try {
        const textToEmbed = `${verb.verb}: ${verb.description || ''} (usage: ${verb.usage || ''})`;
        const vec = await getEmbedding(textToEmbed);
        if (Array.isArray(vec) && vec.length === 768) {
          processedVerbs.push({
            ...verb,
            embedding: vec
          });
          builtCount++;
        } else {
          processedVerbs.push({
            ...verb,
            embedding: null
          });
          failedCount++;
        }
      } catch (err) {
        logger.warn('cli-index', `Failed embedding CLI verb ${verb.verb}: ${err.message}`);
        processedVerbs.push({
          ...verb,
          embedding: null
        });
        failedCount++;
      }
    }));
  }

  const indexPayload = {
    version: 1,
    generated_at: new Date().toISOString(),
    total_verbs: processedVerbs.length,
    stats: {
      built: builtCount,
      skipped: skippedCount,
      failed: failedCount
    },
    verbs: processedVerbs
  };

  const targetPath = path.join(derivedDir, 'cli-semantic-index.json');
  atomicWrite(targetPath, JSON.stringify(indexPayload, null, 2));

  return {
    total: processedVerbs.length,
    built: builtCount,
    skipped: skippedCount,
    failed: failedCount
  };
}

/** Build the same disposable canonical index with a checked local model revision.
 * Explicit preparation only: ordinary discovery never mutates the index.
 * A failed build leaves the previously published index intact.
 */
async function buildLocalCliIndex({derivedDir,harvested,existing,force,provider}) {
  const { resolveLocalCliModel,embedLocalCliBatch,cliEmbeddingText,cliVectorIdentity,matchesCliVector,sameCliModel,validCliVector } = await import('./cli-language-embeddings.mjs');
  const resolve=provider?.resolve??resolveLocalCliModel, embedBatch=provider?.embedBatch??embedLocalCliBatch;
  const model=await resolve();
  if(!model?.name||!model?.revision)throw Error('Local CLI model revision unavailable');
  const prior=new Map((Array.isArray(existing?.verbs)?existing.verbs:[]).map(v=>[v.id,v]));
  const rows=new Array(harvested.length), missing=[];
  let skipped=0;
  for(let i=0;i<harvested.length;i++){
    const verb=harvested[i], cached=prior.get(verb.id);
    if(!force&&matchesCliVector(cached,verb,model)){
      rows[i]={...verb,embedding:cached.embedding,embeddingIdentity:cliVectorIdentity(model,verb)};skipped++;
    }else missing.push(i);
  }
  for(let i=0;i<missing.length;i+=32){
    const positions=missing.slice(i,i+32), batch=positions.map(j=>harvested[j]);
    const vectors=await embedBatch(batch.map(cliEmbeddingText),model.name);
    if(!Array.isArray(vectors)||vectors.length!==batch.length||vectors.some(v=>!validCliVector(v)))throw Error('Invalid local CLI index vectors');
    if(!sameCliModel(model,await resolve()))throw Error('Embedding model changed during index build');
    for(let j=0;j<batch.length;j++)rows[positions[j]]={...batch[j],embedding:vectors[j],embeddingIdentity:cliVectorIdentity(model,batch[j])};
  }
  if(!sameCliModel(model,await resolve()))throw Error('Embedding model changed before index publication');
  const stats={built:missing.length,skipped,failed:0};
  atomicWrite(path.join(derivedDir,'cli-semantic-index.json'),JSON.stringify({version:1,generated_at:new Date().toISOString(),total_verbs:rows.length,stats,verbs:rows},null,2));
  return {total:rows.length,...stats};
}

/**
 * Query the CLI semantic index using hybrid vector similarity and token overlap.
 */
export async function queryCliSemanticIndex(query, {
  derivedDir = null,
  projectRoot = process.cwd(),
  limit = 5,
  minScore = 0.2,
  category = null,
  queryEmbedding,
  queryEmbeddingIdentity,
  localQueryProvider,
  actionableOnly = false,
  onUnavailable,
  onClarification,
  embed = getEmbedding,
  harvest = harvestAllCliVerbsWithProviders,
} = {}) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const indexData = loadCliSemanticIndex(derivedDir);
  const cached = new Map((Array.isArray(indexData?.verbs) ? indexData.verbs : []).map(verb => [verb.id, verb]));
  let verbs = (await harvest({ projectRoot })).map(verb => {
    const indexed = cached.get(verb.id);
    return indexed?.hash && indexed.hash === verb.hash ? { ...verb, embedding: indexed.embedding, embeddingIdentity: indexed.embeddingIdentity } : verb;
  });

  const readIntent = /^(?:(?:please|can you|could you|would you)\s+)*(?:show|list|enumerate|check|inspect|read|find|search|print|display|locate|look (?:up|for)|which|what|where|view|how (?:is|are)|(?:is|are) there|verify|validate)(?=\s|[?.!]|$)/.test(cleanQuery);
  if (actionableOnly) {
    // Resolve explicit owners before filtering. Otherwise an inactive operation
    // can turn into a plausible but unrelated command from the remaining rows.
    const request = cleanQuery.replace(/^(?:(?:please|can you|could you|would you)\s+)*/, '')
      .replace(/[?.!]+$/, '').trim();
    const target = request.replace(/^(?:show|check|inspect|display)(?: me)? (?:the )?/, '')
      .replace(/^total-recall\s+/, '');
    const [owner, operation] = target.split(/\s+/);
    const owners = verbs.filter(v => v.kind === 'cli' && (v.namespace === owner || v.cliAlias === owner));
    const exact = owners.filter(v => v.name === operation);
    const candidates = exact.length ? exact : owners;
    if (candidates.length && candidates.every(v => !v.callable || v.activation?.enabled === false)) {
      const row = candidates[0];
      onUnavailable?.({ name: exact.length ? row.verb : owner,
        state: row.activation?.enabled === false ? 'inactive' : row.state || 'unavailable', missing: [] });
      return [];
    }
    if (/^(?:show|check|inspect|display)(?: me)? (?:the )?status$/.test(request)
        || /^(?:list|search|find|show|check|inspect|display)(?: me)?$/.test(request)) {
      onClarification?.(request.endsWith('status')
        ? 'Which system or plugin should I check?' : 'What should I ' + request.split(' ')[0] + '?');
      return [];
    }
    const named = verbs.find(v => v.kind === 'composed' &&
      (v.name === owner || v.verb === cleanQuery));
    if (named && (!named.callable || named.activation?.enabled === false || missingComposedFields(named).length)) {
      onUnavailable?.({ name: named.name, state: named.callable && named.activation?.enabled !== false ? 'incomplete' : 'inactive',
        missing: missingComposedFields(named) });
      return [];
    }
    verbs = verbs.filter(v => v.callable === true && v.activation?.enabled !== false
      && ['core', 'cli', 'composed'].includes(v.kind)
      && (v.kind !== 'composed' || !missingComposedFields(v).length)
      && (!readIntent || v.effect === 'read'));
  }

  if (category) {
    verbs = verbs.filter(v => v.category === category);
  }

  if (!cleanQuery) {
    return verbs.slice(0, limit).map(v => ({
      ...v,
      embedding: undefined,
      id: v.id,
      verb: v.verb,
      name: v.name,
      category: v.category,
      namespace: v.namespace,
      description: v.description,
      usage: v.usage,
      effect: v.effect,
      score: 1.0,
      vectorScore: null,
      textScore: 1.0
    }));
  }

  // Tokenize query terms, filtering common English stop words so multi-word task
  // descriptions boost actual command/namespace tokens instead of drowning in filler.
  const CLI_STOP = new Set(['a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or', 'our', 'that', 'the', 'this', 'to', 'use', 'we', 'with']);
  const rawTerms = cleanQuery.match(/[\p{L}\p{N}_-]+/gu) || [];
  const filteredTerms = rawTerms.filter(t => t.length >= 2 && !CLI_STOP.has(t));
  const terms = filteredTerms.length ? filteredTerms : rawTerms;
  const intentFillers = new Set(['look', 'locate', 'matching', 'please', 'show', 'check', 'inspect', 'display', 'me', 'what', 'which', 'where', 'up', 'my', 'doing']);
  // Range bounds and prepositions describe arguments, not the operation.
  // Preserve the original terms for explicit commands and references to a commit.
  // In working-tree questions the last commit is the baseline, not the target.
  const coverageQuery = cleanQuery
    .replace(/^(?:how (?:is|are)|(?:is|are) there|enumerate)\s+/, '')
    .replace(/\b(edits|changes) (?:are )?waiting\b/g, 'pending $1')
    .replace(/\bsince (?:my |the )?last commit\b/g, 'uncommitted')
    .replace(/\bpart of (?:the )?mesh\b/g, 'mesh');
  const content = [...new Set((coverageQuery.match(/[\p{L}\p{N}_-]+/gu) || []).filter(term =>
    term.length >= 2 && !CLI_STOP.has(term) && !intentFillers.has(term)
    && !/^(?:any|have|through|across|inside|within|\d+)$/.test(term)))];

  // Generate query vector if available. There is no kill switch: when a vector
  // is absent the index is lexical-only by construction, and when the provider
  // fails the reason is logged and retrieval falls back to the labelled lexical
  // score below rather than silently returning nothing.
  let queryVec = null;
  let queryModel = null;
  // A revision-stamped catalog must never compare against unknown or hosted
  // query vectors. In a mixed catalog, unverified rows remain lexical-only.
  const stampedMode=verbs.some(verb=>verb.embeddingIdentity?.provider==='ollama');
  const local=stampedMode?await import('./cli-language-embeddings.mjs'):null;
  const vectorAvailable = verbs.some(verb => Array.isArray(verb.embedding) && verb.embedding.length === 768);
  if (vectorAvailable) {
    try {
      if(stampedMode){
        if(queryEmbedding!==undefined){
          queryVec=queryEmbedding;queryModel=queryEmbeddingIdentity;
        }else{
          const resolve=localQueryProvider?.resolve??local.resolveLocalCliModel;
          const batch=localQueryProvider?.embedBatch??local.embedLocalCliBatch;
          queryModel=await resolve();
          if(!queryModel?.name||!queryModel?.revision)throw Error('Local CLI query model revision unavailable');
          [queryVec]=await batch([cleanQuery],queryModel.name);
          if(!local.sameCliModel(queryModel,await resolve()))throw Error('Local CLI query model changed');
        }
        if(!queryModel?.revision||!local.validCliVector(queryVec))queryVec=null;
      }else queryVec = queryEmbedding === undefined ? await embed(cleanQuery) : queryEmbedding;
      if (!Array.isArray(queryVec) || queryVec.length !== 768) {
        queryVec = null;
        logger.debug('cli-index', 'Query embedding unavailable; using lexical fallback');
      }
    } catch (err) {
      queryVec = null;
      logger.debug('cli-index', `Query embedding unavailable; using lexical fallback: ${err.message}`);
    }
  } else {
    logger.debug('cli-index', 'No verb embeddings in the index; using lexical fallback');
  }

  const scored = [];

  for (const verb of verbs) {
    const verbText = verb.verb.toLowerCase();
    const nameText = (verb.name || '').toLowerCase();
    const nsText = (verb.namespace || '').toLowerCase();
    const descText = (verb.description || '').toLowerCase();
    const usageText = (verb.usage || '').toLowerCase();
    const aliases = [vocabulary.get(verb.verb), verb.cliAlias].filter(Boolean).join(' ').toLowerCase();

    // Check exact matches
    const aliasVerb = verb.cliAlias && verbText.replace(/^total-recall \S+/, 'total-recall ' + verb.cliAlias.toLowerCase());
    const exactVerb = [verbText, aliasVerb].some(v => v === cleanQuery || v === `total-recall ${cleanQuery}`);
    const exactName = nameText === cleanQuery;
    const exactNamespace = nsText === cleanQuery;

    // Token overlap
    let termMatches = 0;
    for (const term of terms) {
      if (verbText.includes(term) || descText.includes(term) || usageText.includes(term) || aliases.includes(term)) {
        termMatches++;
      }
    }
    const overlapRatio = terms.length > 0 ? termMatches / terms.length : 0;

    // Direct namespace/subcommand segment matches keep multi-word task queries anchored
    // to the actual owning CLI commands instead of drowning in semantic noise.
    const nsSegments = nsText ? nsText.split(/[-_\s]+/).filter(s => s.length >= 2) : [];
    const cmdSegments = verbText.replace(/^total-recall\s+/, '').split(/[-_\s]+/).filter(s => s.length >= 2);
    // Preserve short namespaces only as part of an explicit command pair.
    let nsHit = Boolean(nsText && rawTerms.some((term, i) =>
      (term === nsText || term === verb.cliAlias) && rawTerms[i + 1] === nameText));
    let cmdHit = false;
    for (const term of terms) {
      if (term.length < 3) continue;
      if (nsText && (nsText === term || nsSegments.includes(term))) nsHit = true;
      if (nameText === term || (cmdSegments.includes(term) && !nsSegments.includes(term))) cmdHit = true;
    }

    let textScore = overlapRatio * 0.5;
    if (exactVerb) textScore += 0.8;
    else if (exactName) textScore += 0.6;
    else if (exactNamespace) textScore += 0.5;
    else if (nsHit && cmdHit) textScore += 0.45;
    else if (nsHit) textScore += 0.3;
    else if (cmdHit) textScore += 0.25;

    // Prefer complete word coverage over namespace-only hits such as "git auth"
    // for status requests. Do not promote fragments or a single generic term.
    const words = new Set((verbText + ' ' + descText + ' ' + aliases).match(/[\p{L}\p{N}]+/gu));
    // Ignore conversational prefixes for coverage, but retain them above for
    // exact command matching and effect checks. Require multiple distinct words.
    let ownerMatch = false;
    if (content.length > 1 && content.every(term => words.has(term))) {
      // Prefer the named namespace over another client's local inventory.
      const vocabularyWords = new Set(vocabulary.get(verb.verb)?.split(' '));
      ownerMatch = nsHit || content.every(term => vocabularyWords.has(term));
      textScore = Math.max(textScore, (ownerMatch ? 0.93 : 0.82) + Math.min(0.12, content.length * 0.03));
    }
    if (terms.length > 1 && !exactVerb && !exactName && verb.category === 'core' && !nsText) textScore *= 0.9;
    if (/^(?:show|list|check|inspect|read|find|search)\b/.test(cleanQuery)
        && ['write', 'destructive'].includes(verb.effect) && !exactVerb) textScore *= 0.35;
    textScore = Math.min(1.0, textScore);

    // Vector cosine similarity
    let vecSim = 0;
    const usesVector = queryVec && Array.isArray(verb.embedding) && verb.embedding.length === 768
      && (!stampedMode || local.matchesCliVector(verb,verb,queryModel));
    if (usesVector) {
      vecSim = Math.max(0, cosineSimilarity(queryVec, verb.embedding));
    }

    // Give complete owner matches equal lexical and semantic weight.
    const vectorWeight = ownerMatch ? 0.5 : 0.65;
    const hybridScore = usesVector ? vectorWeight * vecSim + (1 - vectorWeight) * textScore : textScore;

    if (hybridScore >= minScore) {
      scored.push({
        ...verb,
        embedding: undefined,
        id: verb.id,
        verb: verb.verb,
        name: verb.name,
        category: verb.category,
        namespace: verb.namespace,
        description: verb.description,
        usage: verb.usage,
        effect: verb.effect,
        matchReason: exactVerb ? 'exact command' : exactName ? 'exact name'
          : nsHit && cmdHit ? 'namespace and operation' : usesVector && vecSim > textScore ? 'semantic similarity' : 'keyword overlap',
        score: Number(hybridScore.toFixed(3)),
        vectorScore: usesVector ? Number(vecSim.toFixed(3)) : null,
        textScore: Number(textScore.toFixed(3))
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
