import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { collectSources } from './capability/index.mjs';
import { asTasks, readBindings } from './bindings.mjs';
import { TASK_TIMEOUT_EXIT_CODE } from './scheduler.mjs';
import { redactCredentialDiagnostics } from './diagnostics.mjs';

const exec = promisify(execFile);
export const SOURCES = Object.freeze(['plugin-tasks', 'task-queue', 'research-queue', 'daemon', 'workflows', 'composed-commands', 'operating-system', 'agent-platforms']);
export function inventorySources(source) {
  if (source === undefined) return SOURCES;
  if (!SOURCES.includes(source)) throw new Error('Unknown source');
  return [source];
}
export const coreModule = (root, name) => import(pathToFileURL(path.join(root, 'src/core', `${name}.mjs`)).href);
const digest = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 20);
export const recordId = (node, source, key) => `${source}:${digest(`${node}\0${key}`)}`;
const text = (value, max = 240) => typeof value === 'string' ? value.slice(0, max) : '';
function failureReceipt(event) {
  const output = redactCredentialDiagnostics(text(event.output_tail, 2000));
  return {
    timed_out: Boolean(event.timed_out),
    ...(event.timed_out
      ? { child_exit_code: Object.hasOwn(event, 'child_exit_code') ? event.child_exit_code : event.exit_code ?? null }
      : {}),
    duration_ms: Number.isFinite(event.duration_ms) ? event.duration_ms : null,
    output_tail: output || null,
  };
}
const canCancelPending = async (tasks, queueDir) =>
  tasks.TASK_CANCELLATION_SUPPORTS_EXPECTED_STATUS === true
  && typeof tasks.supportsPendingTaskCancellation === 'function'
  && await tasks.supportsPendingTaskCancellation(queueDir) === true;

const processStates = new Set(['starting', 'running', 'stopped', 'completed', 'failed', 'cancelled']);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

async function managedAgentProcesses(ctx, load) {
  const { getPlugin } = await load('plugin-loader');
  const plugin = getPlugin('meta-harness', ctx.projectRoot);
  if (!plugin?.manifest?.runtime?.modules?.['process-manager']) {
    return { status: 'unsupported', records: [], error: 'MetaHarness managed process inventory is unavailable' };
  }
  const { pluginActivation } = await load('plugin-state');
  if (!pluginActivation(plugin, { projectRoot: ctx.projectRoot }).enabled) {
    return { status: 'disabled', records: [] };
  }
  const { loadPluginModule } = await load('plugin-runtime');
  const { listAgents } = await loadPluginModule('meta-harness', 'process-manager', {
    projectRoot: ctx.projectRoot, activeRequired: true,
  });
  const records = (await listAgents()).filter(record => !record.remote).map(record => {
    const state = processStates.has(record.status) ? record.status : 'unknown';
    const harness = /^[a-z][a-z0-9-]{0,63}$/.test(record.harness) ? record.harness : 'unknown';
    const ended = date(record.endedAt);
    return automation(ctx, 'agent-platforms', record.id, {
      name: `MetaHarness ${harness} process`, origin: 'meta-harness:process-manager',
      trigger: { kind: 'manual', summary: 'Managed agent process' },
      harness, state, started_at: date(record.startedAt),
      last_run: ended ? { at: ended, state, exit_code: Number.isInteger(record.exitCode) ? record.exitCode : null } : null,
    });
  });
  return { status: 'partial', records, error: 'Includes managed MetaHarness processes. Other agent activity is not reported by this source.' };
}
export function automation(ctx, source, key, data) {
  return { id: recordId(ctx.node_id, source, key), node_id: ctx.node_id, source,
    name: key, origin: source, trigger: { kind: 'unknown', summary: 'Not reported' },
    enabled: null, state: 'unknown', runner_available: null, last_run: null, actions: [], ...data };
}
export function scheduledTasks(plugins = [], ctx = { node_id: 'local' }) {
  return plugins.flatMap(plugin => (Array.isArray(plugin.tasks) ? plugin.tasks : []).map(task => {
    const selected_node = typeof plugin.task_nodes?.[task.command] === 'string' ? plugin.task_nodes[task.command].trim() || null : null;
    const placement_state = task.placement !== 'selected-node' ? 'per-node'
      : !Object.hasOwn(plugin, 'task_nodes') ? 'unknown' : selected_node ? 'selected' : 'unplaced';
    return automation(ctx, 'plugin-tasks', `${plugin.id}:${task.command}`, {
      name: text(task.intent || `${plugin.name || plugin.id} · ${task.command}`), origin: `plugin:${plugin.id}`,
      plugin_id: plugin.id, plugin_name: plugin.name, command: task.command, intent: text(task.intent), schedule: task.schedule,
      trigger: { kind: 'cron', summary: text(task.schedule) }, placement: task.placement || 'per-node',
      selected_node, placement_state,
      enabled: plugin.activation?.enabled ?? null, state: plugin.valid === false ? 'invalid' : plugin.activation?.enabled === false ? 'disabled' : placement_state === 'unplaced' ? 'unplaced' : 'declared',
      runner_available: placement_state === 'unplaced' ? false : null,
      valid: plugin.valid, last_handled_slot: task.last_run || null,
      last_handled_outcome: task.last_run ? { slot: task.last_run, state: 'unknown' } : null,
      ...(task.binding_id ? { binding_id: task.binding_id, composed_command: task.composed_command } : {}),
    });
  }));
}

export async function boundedCommand(file, args, { timeout = 4000, signal, ...options } = {}) {
  const deadline = timeout > 0 ? AbortSignal.timeout(timeout) : undefined;
  const abort = deadline && signal ? AbortSignal.any([deadline, signal]) : deadline || signal;
  try {
    const result = await exec(file, args, { maxBuffer: 2 * 1024 * 1024, encoding: 'utf8', windowsHide: true, ...options, signal: abort });
    return result.stdout;
  } catch (error) {
    const timeoutExpired = error.code === 'ABORT_ERR' && abort?.reason === deadline?.reason && deadline?.aborted;
    const failure = new Error(error.code === 'ENOENT' ? `${file} is unavailable`
      : `${file} inventory failed (${timeoutExpired ? 'timeout' : error.code || 'error'})`);
    failure.code = timeoutExpired ? 'ETIMEDOUT' : error.code;
    throw failure;
  }
}

/** Read only scheduler facts; never return commands, environments or secret-bearing arguments. */
export async function operatingSystem(ctx) {
  const run = ctx.runCommand || boundedCommand;
  const records = [], warnings = [];
  if (ctx.platform === 'darwin') {
    const dirs = [path.join(ctx.home, 'Library/LaunchAgents'), '/Library/LaunchAgents', '/Library/LaunchDaemons', '/System/Library/LaunchAgents', '/System/Library/LaunchDaemons'];
    let loaded = new Map();
    try { loaded = new Map((await run('/bin/launchctl', ['list'])).split('\n').slice(1).map(line => line.trim().split(/\s+/)).filter(parts => parts.length >= 3).map(([pid, exit, label]) => [label, { pid, exit }])); }
    catch (error) { warnings.push(error.message); }
    for (const dir of dirs) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { if (error.code !== 'ENOENT') warnings.push(`Cannot inspect ${dir}`); continue; }
      const jobs = entries.filter(item => item.isFile() && item.name.endsWith('.plist'));
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => { while (cursor < jobs.length) {
        const entry = jobs[cursor++];
        const file = path.join(dir, entry.name);
        try {
          if (fs.statSync(file).size > 1024 * 1024) throw new Error('Job definition exceeds size limit');
          const job = JSON.parse(await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file]));
          const label = text(job.Label || entry.name), runtime = loaded.get(label);
          const kinds = [job.StartCalendarInterval && 'calendar', job.StartInterval && 'interval', job.WatchPaths && 'file-change', job.QueueDirectories && 'directory', job.KeepAlive && 'keep-alive', job.RunAtLoad && 'boot'].filter(Boolean);
          // Socket/on-demand jobs are automations too; absence of a timer is not absence of a job.
          records.push(automation(ctx, 'operating-system', file, { name: label, origin: `launchd:${label}`,
            trigger: { kind: kinds[0] || 'on-demand', summary: job.StartInterval ? `Every ${Number(job.StartInterval)} seconds${kinds.length > 1 ? `; ${kinds.filter(kind => kind !== 'interval').join(', ')}` : ''}` : kinds.length ? kinds.join(', ') : 'On demand' },
            enabled: job.Disabled === true ? false : null, state: runtime?.pid !== '-' && runtime?.pid ? 'running' : runtime ? 'loaded' : 'declared',
            runner_available: runtime ? true : null, last_exit_code: runtime && runtime.exit !== '-' ? Number(runtime.exit) : null }));
        } catch { warnings.push(`Cannot inspect launchd definition ${entry.name}`); }
      } }));
    }
  } else if (ctx.platform === 'linux') {
    const env = ctx.env || process.env;
    const userScope = env.DBUS_SESSION_BUS_ADDRESS || env.XDG_RUNTIME_DIR
      ? ['--user'] : ['--user', '--machine=@.host'];
    for (const [scope, scopeArgs] of [['system', []], ['user', userScope]]) {
      try {
        const [installed, loaded] = await Promise.all([
          run('systemctl', [...scopeArgs, 'list-unit-files', '--type=timer', '--no-legend', '--no-pager']),
          run('systemctl', [...scopeArgs, 'list-units', '--type=timer', '--all', '--no-legend', '--no-pager', '--plain']),
        ]);
        const active = new Map(loaded.trim().split('\n').map(line => line.trim().split(/\s+/)).filter(parts => parts[0]?.endsWith('.timer')).map(parts => [parts[0], parts[2]]));
        for (const line of installed.trim().split('\n')) {
          const [name, state] = line.trim().split(/\s+/); if (!name?.endsWith('.timer')) continue;
          records.push(automation(ctx, 'operating-system', `${scope}:${name}`, { name, origin: `systemd:${scope}:${name}`, trigger: { kind: 'timer', summary: 'System timer' }, enabled: ['enabled', 'enabled-runtime', 'linked', 'linked-runtime'].includes(state) ? true : ['disabled', 'masked'].includes(state) ? false : null, state: active.get(name) || state, runner_available: active.has(name) ? true : null }));
        }
      } catch (error) { warnings.push(`${scope}: ${error.message}`); }
    }
  } else return { status: 'unsupported', records: [], error: `No operating-system adapter for ${ctx.platform}` };
  try {
    const cron = await run('crontab', ['-l']);
    for (const [index, line] of cron.split('\n').entries()) {
      const clean = line.trim(); if (!clean || clean.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(clean)) continue;
      const match = clean.match(/^(@\w+|(?:\S+\s+){4}\S+)\s+.+$/); if (!match) { warnings.push(`Unrecognized crontab line ${index + 1}`); continue; }
      records.push(automation(ctx, 'operating-system', `crontab:${digest(clean)}`, { name: `Crontab job ${index + 1}`, origin: 'crontab:current-user', trigger: { kind: 'cron', summary: match[1] }, enabled: true, state: 'declared' }));
    }
  } catch (error) {
    // Exit 1 means either no crontab or an access error; never claim empty coverage without evidence.
    warnings.push(error.message);
  }
  records.sort((left, right) => left.id.localeCompare(right.id));
  return { records, status: warnings.length ? 'partial' : 'ok', ...(warnings.length ? { error: [...new Set(warnings)].slice(0, 12).join('; ') } : {}) };
}

export async function createContext(packageRoot, options = {}) {
  const config = options.config || await coreModule(packageRoot, 'config');
  const active = config.getActiveBrains(options.projectRoot || process.cwd());
  const brains = [active.global, active.project].filter(Boolean);
  const unique = [...new Map(brains.map(brain => [path.resolve(brain.brainDir), brain])).values()];
  return { packageRoot, projectRoot: options.projectRoot || process.cwd(), node_id: options.node_id || os.hostname(), home: options.home || os.homedir(), platform: options.platform || process.platform, brains: unique, config, ...options };
}

export async function sourceAdapters(ctx) {
  const load = name => ctx.modules?.[name] || coreModule(ctx.packageRoot, name);
  return {
    'plugin-tasks': async () => {
      const store = await load('plugin-store');
      const plugins = store.listInstalledPlugins(ctx.projectRoot).map(plugin => ({ ...plugin }));
      if (plugins.some(plugin => plugin.tasks?.some(task => task.placement === 'selected-node'))) {
        const loader = await load('plugin-loader');
        const discovered = new Map(loader.discoverPlugins(ctx.projectRoot).map(plugin => [plugin.id, plugin]));
        for (const plugin of plugins) {
          if (!plugin.tasks?.some(task => task.placement === 'selected-node')) continue;
          const source = discovered.get(plugin.id);
          if (source) plugin.task_nodes = store.readPluginRecord(source)?.task_nodes || {};
        }
      }
      const automationOwner = plugins.find(plugin => plugin.id === 'automations');
      const bindings = automationOwner ? readBindings(ctx.home) : [];
      if (bindings.length) {
        const storeOwner = (await load('plugin-loader')).getPlugin('automations', ctx.projectRoot);
        const lastSlots = storeOwner ? store.readPluginRecord(storeOwner)?.task_runs || {} : {};
        automationOwner.tasks = [...(automationOwner.tasks || []), ...asTasks(bindings)
          .map(task => ({ ...task, last_run: lastSlots[task.command] ?? null }))];
      }
      const records = scheduledTasks(plugins, ctx);
      const events = await load('ssss-operation-service');
      const payloads = [];
      for (const brain of ctx.brains) for (const event of await events.listVfsEvents({ vaultRoot: path.join(brain.brainDir, 'memory-vault') })) {
        let payload = event?.payload || event?.content; if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { continue; } }
        if (payload?.kind === 'plugin.task_run' && (!payload.node_id || payload.node_id === ctx.node_id)) payloads.push({ ...payload, at: event.timestamp || event.created_at || payload.at || null });
      }
      const eventTime = event => Date.parse(event.at || event.slot || '') || 0;
      const outcome = event => ({ at: event.at || event.slot || null, slot: event.slot || null,
        state: event.timed_out ? 'failed' : ['review', 'in-progress', 'idle'].includes(event.outcome) ? event.outcome : event.ok === true ? 'success' : event.ok === false ? 'failed' : 'unknown',
        exit_code: event.timed_out ? TASK_TIMEOUT_EXIT_CODE : event.exit_code ?? null,
        ...(typeof event.review_summary === 'string' ? { review_summary: text(event.review_summary) } : {}),
        ...(Number.isInteger(event.attempts) ? { attempts: event.attempts } : {}),
        ...(event.recovered_from ? { recovered_from: event.recovered_from } : {}),
      });
      for (const record of records) {
        const matching = payloads.filter(event => event.plugin_id === record.plugin_id && event.command === record.command)
          .sort((a, b) => eventTime(a) - eventTime(b));
        const last = matching.findLast(event => event.outcome !== 'idle');
        if (last) {
          record.last_run = outcome(last);
          // The failure receipt is shown only for the record the operator asked about.
          if (last.ok === false && ctx.receiptId === record.id) record.last_run.receipt = failureReceipt(last);
        }
        const handled = record.last_handled_slot && matching.filter(event => event.slot === record.last_handled_slot).at(-1);
        if (handled) record.last_handled_outcome = outcome(handled);
      }
      return records;
    },
    'task-queue': async () => {
      const tasks = await load('task-envelope');
      const queues = await Promise.all(ctx.brains.map(async (brain) => {
        const queueDir = tasks.resolveQueueDir(brain.brainDir);
        const canCancel = await canCancelPending(tasks, queueDir);
        return tasks.listTasks(queueDir, { status: 'all' }).map((task) => {
          const record = automation(ctx, 'task-queue', `${brain.layer}:${task.slug}`, { name: text(task.intent || task.slug), origin: `task:${brain.layer}:${task.slug}`, trigger: { kind: 'queue', summary: 'Queued work' }, enabled: !['completed', 'cancelled'].includes(task.status), state: task.status, owner_ref: { layer: brain.layer, slug: task.slug }, last_run: task.completed_at || task.failed_at ? { at: task.completed_at || task.failed_at, state: task.status, exit_code: null } : null });
          if (canCancel && task.status === 'pending') record.actions = [{ command: 'cancel', label: 'Cancel task', args: [record.id], effect: 'write' }];
          return record;
        });
      }));
      return queues.flat();
    },
    'research-queue': async () => {
      const research = await load('research-queue');
      const records = [];
      for (const brain of ctx.brains) {
        let offset = 0;
        while (true) {
          const page = research.listQueue({ brainDir: brain.brainDir, limit: 500, offset });
          if (!Array.isArray(page.items)) throw new Error('Invalid research queue response');
          records.push(...page.items.map(task => automation(ctx, 'research-queue', `${brain.layer}:${task.id}`, { name: text(task.topic), origin: `research:${brain.layer}:${task.id}`, trigger: { kind: 'queue', summary: task.research_phase || 'Research queue' }, enabled: ['pending', 'in_progress'].includes(task.status), state: task.status, last_run: task.completed_at ? { at: task.completed_at, state: task.status, exit_code: null } : null })));
          offset += page.items.length;
          if (offset >= page.total) break;
          if (!page.items.length) throw new Error('Research pagination made no progress');
          if (records.length >= 10000) return { records, status: 'partial', error: 'Research queue exceeded 10000 records' };
        }
      }
      return records;
    },
    daemon: async () => {
      const [health, update] = await Promise.all([load('startup-health'), load('automatic-brain-updates')]);
      return ctx.brains.flatMap(brain => {
        const observation = health.observeDaemon(brain.brainDir), running = observation.status === 'running';
        const maintenance = update.automaticUpdateStatus(brain.brainDir);
        return [automation(ctx, 'daemon', `${brain.layer}:daemon`, { name: `${brain.layer} background worker`, origin: `daemon:${brain.layer}`, trigger: { kind: 'queue', summary: 'Durable queue and maintenance loop' }, state: observation.status, runner_available: running, enabled: null }),
          automation(ctx, 'daemon', `${brain.layer}:package-updates`, { name: `${brain.layer} package maintenance`, origin: `automatic-brain-updates:${brain.layer}`, trigger: { kind: 'interval', summary: `Every ${maintenance.intervalMs / 60000} minutes; failed checks retry` }, enabled: maintenance.enabled, state: maintenance.enabled ? 'configured' : 'disabled', runner_available: running, last_run: maintenance.last ? { at: maintenance.last.checkedAt ? new Date(maintenance.last.checkedAt).toISOString() : null, state: maintenance.last.failed ? 'failed' : 'success', exit_code: null } : null }),
          ...['vault-watch', 'source-watch', 'session-ingest', 'cli-surfaces', 'repo-sync', 'github-sync', 'obsidian-watch'].map(name => automation(ctx, 'daemon', `${brain.layer}:${name}`, { name: `${brain.layer} ${name}`, origin: `daemon:${brain.layer}:${name}`, trigger: { kind: name.includes('watch') ? 'file-change' : name === 'session-ingest' ? 'boot' : 'maintenance', summary: 'Daemon-managed; individual registration is not reported by owner' }, state: 'unknown', runner_available: running }))];
      });
    },
    workflows: async () => {
      const vfs = await load('vfs-documents');
      return ctx.brains.flatMap(brain => vfs.listVfsDocuments(path.join(brain.brainDir, 'memory-vault')).filter(doc => ['workflow', 'trigger'].includes(doc.type)).flatMap(doc => {
        const triggers = doc.type === 'trigger' ? [{ ...doc, type: doc.source }] : Array.isArray(doc.triggers) && doc.triggers.length ? doc.triggers : [{ type: 'manual' }];
        return triggers.map((trigger, index) => automation(ctx, 'workflows', `${brain.layer}:${doc.vfs_path}:${trigger.id || trigger.trigger_id || index}`, { name: text(doc.title || doc.name || doc.id || doc.slug), origin: `vfs:${brain.layer}:${doc.vfs_path}`, trigger: { kind: text(trigger.type), summary: text(trigger.cron || trigger.interval || trigger.event_type || trigger.type || 'Unknown trigger'), ...(trigger.timezone ? { timezone: text(trigger.timezone) } : {}) }, enabled: doc.type === 'trigger' ? doc.status === 'active' ? true : ['disabled', 'paused'].includes(doc.status) ? false : null : typeof doc.isActive === 'boolean' ? doc.isActive : null, state: 'declared', runner_available: null }));
      }));
    },
    'composed-commands': async () => {
      const commands = await load('command-surface');
      const dirs = commands.commandScopeDirectories(ctx.projectRoot, ctx.config.globalAgentDir);
      const workspace = fs.realpathSync(ctx.projectRoot);
      const bindings = new Map(readBindings(ctx.home).filter(binding => binding.cwd === workspace)
        .map(binding => [binding.name, binding]));
      return commands.listSurfaceCommands(dirs).map(command => {
        const binding = bindings.get(command.name);
        return automation(ctx, 'composed-commands', `${command.scope}:${command.name}`, {
          name: command.name, origin: `composable-cli:${command.scope}:${command.name}`,
          trigger: binding ? { kind: 'cron', summary: binding.schedule } : { kind: 'manual', summary: 'Reusable command available on demand' },
          state: binding ? 'bound' : 'definition', enabled: null,
          ...(binding ? { binding_id: binding.id, automation_id: recordId(ctx.node_id, 'plugin-tasks', `automations:run ${binding.id}`) } : {}),
        });
      });
    },
    'operating-system': () => operatingSystem(ctx),
    'agent-platforms': () => managedAgentProcesses(ctx, load),
  };
}

export async function collectLocalAutomations(packageRoot, options = {}) {
  const sources = inventorySources(options.source);
  const ctx = await createContext(packageRoot, options), checked_at = new Date().toISOString();
  let adapters = options.adapters || await sourceAdapters(ctx);
  const osInventory = adapters['operating-system'];
  const pluginTasks = adapters['plugin-tasks'];
  if (!options.source && osInventory && pluginTasks) {
    // The plugin catalog scan can block the event loop while command output is pending.
    const osResult = Promise.resolve().then(osInventory);
    adapters = {
      ...adapters,
      'operating-system': () => osResult,
      'plugin-tasks': async () => {
        await osResult.catch(() => {});
        return pluginTasks();
      },
    };
  }
  return { node_id: ctx.node_id, ...await collectSources({ sources, adapters, checkedAt: checked_at }) };
}

/** Core owns the queue files and their hygiene rules; the plugin runs them for every local brain. */
export async function pruneQueues(packageRoot, { apply = false, ...options } = {}) {
  const ctx = await createContext(packageRoot, options);
  const tasks = ctx.modules?.['task-envelope'] || await coreModule(packageRoot, 'task-envelope');
  const hygiene = ctx.modules?.['queue-hygiene'] || await coreModule(packageRoot, 'queue-hygiene');
  const brains = [];
  for (const brain of ctx.brains) brains.push({ layer: brain.layer, ...await hygiene.pruneQueue(tasks.resolveQueueDir(brain.brainDir), { apply }) });
  return { ok: brains.every(brain => !brain.failures.length), applied: apply, brains };
}

/** Pending count and depth warning across the local brains, from the core hygiene module. */
export async function queueStatus(packageRoot, options = {}) {
  const ctx = await createContext(packageRoot, options);
  const tasks = ctx.modules?.['task-envelope'] || await coreModule(packageRoot, 'task-envelope');
  const hygiene = ctx.modules?.['queue-hygiene'] || await coreModule(packageRoot, 'queue-hygiene');
  const healths = ctx.brains.map(brain => hygiene.queueHealth(tasks.resolveQueueDir(brain.brainDir)));
  return {
    pendingCount: healths.reduce((sum, h) => sum + h.pendingCount, 0),
    queueDepthThreshold: Math.min(...healths.map(h => h.queueDepthThreshold)),
    queueDepthWarning: healths.some(h => h.queueDepthWarning),
  };
}

export async function cancelAutomation(packageRoot, id, options = {}) {
  const ctx = await createContext(packageRoot, options);
  const tasks = ctx.modules?.['task-envelope'] || await coreModule(packageRoot, 'task-envelope');
  for (const brain of ctx.brains) {
    const queueDir = tasks.resolveQueueDir(brain.brainDir);
    const task = tasks.listTasks(queueDir, { status: 'all' })
      .find((candidate) => recordId(ctx.node_id, 'task-queue', `${brain.layer}:${candidate.slug}`) === id);
    if (!task) continue;
    if (task.status !== 'pending') throw new Error('Task is no longer pending');
    if (!await canCancelPending(tasks, queueDir)) throw new Error('This host cannot safely cancel a pending task');
    const result = await tasks.cancelTask(queueDir, task.slug, { expectedStatus: 'pending', reason: 'Task cancelled by automations cancel' });
    if (!result.success) throw new Error(result.error || 'Task cancellation failed');
    if (tasks.getTask(queueDir, task.slug)?.status !== 'cancelled') throw new Error('Task owner did not confirm cancellation');
    return { success: true, id, state: 'cancelled' };
  }
  throw new Error('Cancellable local automation not found');
}
