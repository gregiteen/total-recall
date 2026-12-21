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
const ACTIVITY_SOURCES = Object.freeze(['agent-platforms', 'daemon', 'plugin-tasks']);
export function inventorySources(source, activity = false) {
  if (activity && source === undefined) return ACTIVITY_SOURCES;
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

const processStates = new Set(['starting', 'running', 'stalled', 'queued', 'stopped', 'completed', 'failed', 'cancelled']);
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;

export function managedJobRecord(ctx, id, row, { lifecycle, role } = {}) {
  if (typeof id !== 'string' || !id) return;
  const ended = date(row.finishedAt || row.endedAt);
  let state = processStates.has(row.status) ? row.status : 'unknown';
  // A finished lifecycle record with a stale `queued` status is no longer waiting to run.
  if (state === 'queued' && ended) state = 'failed';
  const harness = /^[a-z][a-z0-9-]{0,63}$/.test(row.harness) ? row.harness : null;
  return automation(ctx, 'agent-platforms', id, {
    name: lifecycle ? text(row.title) || 'Managed job' : `Managed ${harness || 'agent'} process`,
    origin: lifecycle ? 'meta-harness:lifecycle' : 'meta-harness:process-manager',
    trigger: { kind: row.operation === 'usage-retry' ? 'queue' : 'manual', summary: row.operation === 'usage-retry' ? 'Usage retry worker' : 'Managed job' },
    harness, state, started_at: date(row.startedAt), observed_at: date(row.observedAt),
    ...(lifecycle ? { owner_ref: { job: id, repo: text(row.repo), operation: text(row.operation), role: role ||
      (row.operation === 'usage-retry' ? 'retry-worker' : row.operation === 'orchestrate' ? 'orchestration' : 'worker') },
    ...(row.verifiedActive ? { owner_control: { cancel: true } } :
      row.canResume && ['failed', 'cancelled'].includes(state) ? { owner_control: { resume: true } } : {}) } : {}),
    last_run: ended ? { at: ended, state, exit_code: Number.isInteger(row.exitCode) ? row.exitCode : null,
      ...(row.error ? { error: redactCredentialDiagnostics(text(row.error)) } : {}) } : null,
  });
}

async function managedAgentProcesses(ctx, load) {
  const { getPlugin } = await load('plugin-loader');
  const plugin = getPlugin('meta-harness', ctx.projectRoot);
  const modules = plugin?.manifest?.runtime?.modules;
  if (!modules?.['process-manager'] && !modules?.['background-dispatch']) {
    return { status: 'unsupported', records: [], error: 'Managed job inventory is unavailable' };
  }
  const { pluginActivation } = await load('plugin-state');
  if (!pluginActivation(plugin, { projectRoot: ctx.projectRoot }).enabled) {
    return { status: 'disabled', records: [] };
  }
  const { loadPluginModule } = await load('plugin-runtime');
  const ownerModule = name => loadPluginModule('meta-harness', name, { projectRoot: ctx.projectRoot, activeRequired: true });
  const records = new Map();
  const covered = [];
  const missing = [];
  const put = (id, row, lifecycle, role) => {
    const record = managedJobRecord(ctx, id, row, { lifecycle, role });
    if (record) records.set(id, record);
  };
  try {
    if (!modules['process-manager']) throw new Error();
    const { listAgents } = await ownerModule('process-manager');
    for (const record of await listAgents()) if (!record.remote) put(record.id, record, false);
    covered.push('managed processes');
  } catch { missing.push('Process Manager'); }
  let exactJobFn = null;
  try {
    if (!modules['background-dispatch']) throw new Error();
    const { activeSessions, exactJob, recentJobs, redactSecrets } = await ownerModule('background-dispatch');
    exactJobFn = exactJob;
    const snapshot = activeSessions({ recentLimit: 0 });
    if (!snapshot?.ok || !Array.isArray(snapshot.sessions)) throw new Error();
    const activeIds = new Set();
    for (const row of snapshot.sessions) {
      const receipt = exactJob(row.job);
      if (!receipt) continue;
      if (receipt.result) {
        put(row.job, { ...row, status: receipt.result.cancelled ? 'cancelled' : receipt.result.ok ? 'completed' : receipt.result.queued ? 'queued' : 'failed',
          error: redactSecrets(receipt.result.error || '') }, true);
        continue;
      }
      activeIds.add(row.job);
      put(row.job, { ...row, verifiedActive: true }, true);
    }
    for (const row of recentJobs({ activeIds })) put(row.job, row, true);
    covered.push('managed lifecycle');
  } catch { missing.push('managed lifecycle'); }
  if (plugin.manifest.cli?.subcommands?.some(command => command.name === 'usage-queue' && command.effect === 'read')) {
    try {
      const { runPluginCommand } = await load('plugin-runner');
      const response = await runPluginCommand(plugin, { subcommand: 'usage-queue', args: ['--json'],
        cwd: ctx.projectRoot, projectRoot: ctx.projectRoot, timeoutMs: 3000, maxOutputBytes: 4 * 1024 * 1024 });
      const report = response.ok && !response.truncated && JSON.parse(response.stdout ?? response.output);
      if (!report?.ok || !Array.isArray(report.jobs)) throw new Error();
      const terminalStates = new Set(['completed', 'failed', 'cancelled', 'stopped']);
      for (const job of report.jobs) {
        const existing = records.get(job.id);
        // The queue's running/waiting state records a claim. Only the lifecycle source
        // can identify a live worker or confirm that a claimed orchestration ran.
        if (!existing && !['waiting', 'running'].includes(job.status)) continue;
        if (existing && (job.status === 'running' || (job.status === 'waiting' && terminalStates.has(existing.state)))) continue;
        if (!existing && ['waiting', 'running'].includes(job.status)) {
          const receipt = exactJobFn?.(job.id);
          if (receipt?.result && !receipt.result.queued) {
            const state = receipt.result.cancelled ? 'cancelled' : receipt.result.ok ? 'completed' : 'failed';
            put(job.id, { title: job.role === 'Orchestrator' ? 'Orchestration retry' : 'Usage retry',
              operation: job.role === 'Orchestrator' ? 'orchestrate' : 'usage-queue', status: state,
              startedAt: job.startedAt, finishedAt: job.finishedAt, harness: job.agent }, true, 'retry-parent');
            continue;
          }
          if (job.finishedAt) continue;
        }
        const state = { waiting: 'queued', running: 'queued' }[job.status] || job.status;
        put(job.id, { title: existing?.name || (job.role === 'Orchestrator' ? 'Orchestration retry' : 'Usage retry'),
          operation: job.role === 'Orchestrator' ? 'orchestrate' : 'usage-queue', status: state,
          startedAt: job.startedAt, finishedAt: job.finishedAt, harness: job.agent }, true, 'retry-parent');
      }
      covered.push('retry queue');
    } catch { missing.push('retry parents'); }
  } else if (modules['background-dispatch']) missing.push('retry parents');
  return { status: covered.length ? 'partial' : 'error', records: [...records.values()], sources: covered,
    error: `Other agent activity is outside this source.${missing.length ? ` Unavailable: ${missing.join(', ')}.` : ''}` };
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
      // Both read paths need declarations, activation, placement and scheduler
      // receipts, not a byte hash of the entire installed plugin fleet. Keep
      // full event replay below for historical outcome and receipt fidelity.
      const [{ discoverPlugins, getPlugin }, { pluginActivation }] = await Promise.all([load('plugin-loader'), load('plugin-state')]);
      const plugins = discoverPlugins(ctx.projectRoot).filter(plugin => plugin.manifest?.tasks?.length).map(plugin => {
        const record = store.readPluginRecord(plugin);
        return { id: plugin.id, name: plugin.manifest.name, valid: plugin.valid,
          activation: pluginActivation(plugin, { projectRoot: ctx.projectRoot }),
          task_nodes: record?.task_nodes || {}, task_outcomes: record?.task_outcomes || {}, tasks: plugin.manifest.tasks.map(task => ({
            ...task, last_run: record?.task_runs?.[task.command] ?? null,
          })) };
      });
      let automationOwner = plugins.find(plugin => plugin.id === 'automations');
      // Composed bindings can exist even when the owner has no static tasks.
      const bindings = readBindings(ctx.home);
      if (bindings.length) {
        const storeOwner = getPlugin('automations', ctx.projectRoot);
        if (storeOwner) {
          if (!automationOwner) {
            automationOwner = { id: 'automations', name: storeOwner.manifest.name, valid: storeOwner.valid, tasks: [] };
            plugins.push(automationOwner);
          }
          const lastSlots = store.readPluginRecord(storeOwner)?.task_runs || {};
          automationOwner.tasks = [...(automationOwner.tasks || []), ...asTasks(bindings)
            .map(task => ({ ...task, last_run: lastSlots[task.command] ?? null }))];
        }
      }
      const records = scheduledTasks(plugins, ctx);
      if (ctx.activity) {
        const byPlugin = new Map(plugins.map(plugin => [plugin.id, plugin]));
        let historical = false;
        for (const record of records) {
          const receipt = byPlugin.get(record.plugin_id)?.task_outcomes?.[record.command];
          if (receipt?.node_id === ctx.node_id) {
            record.last_run = receipt.latest ?? null;
            if (receipt.handled?.slot === record.last_handled_slot) record.last_handled_outcome = receipt.handled;
          } else if (record.last_handled_slot) historical = true;
        }
        return { records, status: historical ? 'partial' : 'ok',
          ...(historical ? { error: 'Older schedule outcomes are available in the full inventory.' } : {}) };
      }
      const events = await load('ssss-operation-service');
      const payloads = [];
      for (const brain of ctx.brains) for (const event of await events.listVfsEvents({ vaultRoot: path.join(brain.brainDir, 'memory-vault') })) {
        let payload = event?.payload || event?.content; if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { continue; } }
        if (payload?.kind === 'plugin.task_run' && (!payload.node_id || payload.node_id === ctx.node_id)) payloads.push({ ...payload, at: event.timestamp || event.created_at || payload.at || null });
      }
      const eventTime = event => Date.parse(event.at || event.slot || '') || 0;
      const outcome = event => ({ at: event.at || event.slot || null, slot: event.slot || null,
        state: event.timed_out ? 'failed' : ['review', 'in-progress', 'idle', 'skipped'].includes(event.outcome) ? event.outcome : event.ok === true ? 'success' : event.ok === false ? 'failed' : 'unknown',
        exit_code: event.timed_out ? TASK_TIMEOUT_EXIT_CODE : event.exit_code ?? null,
        ...(typeof event.review_summary === 'string' ? { review_summary: text(event.review_summary) } : {}),
        ...(Number.isInteger(event.attempts) ? { attempts: event.attempts } : {}),
        ...(event.recovered_from ? { recovered_from: event.recovered_from } : {}),
        ...(event.skip_reason ? { skip_reason: event.skip_reason } : {}),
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
          if (['lesson-review', 'lesson-fix'].includes(task.executor)) {
            record.execution = { executor: task.executor, job_id: task.execution_job || null,
              retry_at: date(task.retry_at), retry_count: task.retry_count ?? 0,
              last_error: task.last_error ? redactCredentialDiagnostics(text(task.last_error)) : null };
          }
          if (canCancel && task.status === 'pending') record.actions = [{ command: 'cancel', label: 'Cancel task', args: [record.id], effect: 'write' }];
          return record;
        });
      }));
      return queues.flat();
    },
    'research-queue': async () => {
      // Core 3.52.21 retired background Research. Retain the wire source ID
      // and the adapter for older peers; never claim a failed older queue is
      // empty. Only the positively identified retired module is disabled.
      if (!ctx.modules?.['research-queue'] && ctx.packageRoot) {
        const file = path.join(ctx.packageRoot, 'src/core/research-queue.mjs');
        if (!fs.existsSync(file)) {
          const manifest = JSON.parse(fs.readFileSync(path.join(ctx.packageRoot, 'package.json'), 'utf8'));
          const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(manifest.version);
          const version = match?.slice(1).map(Number);
          const retired = version && (version[0] > 3 || (version[0] === 3 &&
            (version[1] > 52 || (version[1] === 52 && version[2] >= 21))));
          if (manifest.name === 'total-recall-brain' && retired) {
            return { status: 'disabled', records: [], reason: 'Background Research was retired in Core 3.52.21' };
          }
        }
      }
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
      const lessons = ctx.activity ? await load('internal-sessions') : null;
      return ctx.brains.flatMap(brain => {
        const observation = health.observeDaemon(brain.brainDir), running = observation.status === 'running';
        const maintenance = update.automaticUpdateStatus(brain.brainDir);
        return [automation(ctx, 'daemon', `${brain.layer}:daemon`, { name: `${brain.layer} background worker`, origin: `daemon:${brain.layer}`, trigger: { kind: 'queue', summary: 'Durable queue and maintenance loop' }, state: observation.status, runner_available: running, enabled: null }),
          automation(ctx, 'daemon', `${brain.layer}:package-updates`, { name: `${brain.layer} package maintenance`, origin: `automatic-brain-updates:${brain.layer}`, trigger: { kind: 'interval', summary: `Every ${maintenance.intervalMs / 60000} minutes; failed checks retry` }, enabled: maintenance.enabled, state: maintenance.enabled ? 'configured' : 'disabled', runner_available: running, last_run: maintenance.last ? { at: maintenance.last.checkedAt ? new Date(maintenance.last.checkedAt).toISOString() : null, state: maintenance.last.failed ? 'failed' : 'success', exit_code: null } : null }),
          ...(lessons ? [lessonReviewControl(lessons, ctx, brain)] : []),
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

function lessonReviewControl(lessons, ctx, brain) {
  const control = lessons.readLessonControl(brain.brainDir);
  const heldUntil = lessons.lessonsHeldUntil(brain.brainDir);
  const state = control.enabled === false ? 'disabled' : control.paused === true ? 'paused' : heldUntil ? 'held' : 'configured';
  return automation(ctx, 'daemon', `${brain.layer}:lesson-review`, {
    name: 'Lesson Review', origin: 'daemon:lesson-review', trigger: { kind: 'queue', summary: 'Durable Lesson Review queue' },
    enabled: control.enabled !== false && control.paused !== true, state,
    control: { layer: brain.layer, held_until: heldUntil, fix_holds: control.fixHoldPaths?.length || 0 },
  });
}

export async function collectLocalAutomations(packageRoot, options = {}) {
  const sources = inventorySources(options.source, options.activity);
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

async function loadQueueOwners(ctx) {
  return {
    tasks: ctx.modules?.['task-envelope'] || await coreModule(ctx.packageRoot, 'task-envelope'),
    hygiene: ctx.modules?.['queue-hygiene'] || await coreModule(ctx.packageRoot, 'queue-hygiene'),
  };
}

/**
 * Queue depth and hygiene for every active brain, read through the core queue owner.
 * Depth policy and per-kind bounds stay in Core so every caller reports the same numbers.
 */
export async function queueStatus(packageRoot, options = {}) {
  const ctx = await createContext(packageRoot, options);
  const { tasks, hygiene } = await loadQueueOwners(ctx);
  const brains = ctx.brains.map(brain => {
    const queueDir = tasks.resolveQueueDir(brain.brainDir);
    return { layer: brain.layer, brainDir: brain.brainDir, ...hygiene.queueHealth(queueDir) };
  });
  return {
    schema_version: 1,
    node_id: ctx.node_id,
    pendingCount: brains.reduce((sum, brain) => sum + brain.pendingCount, 0),
    queueDepthThreshold: brains.length ? brains[0].queueDepthThreshold : null,
    queueDepthWarning: brains.some(brain => brain.queueDepthWarning),
    brains,
  };
}

/**
 * Prune the durable queue of every active brain through the core queue owner.
 * Previews by default; `apply` cancels planned duplicates, expired and over-depth
 * tasks while never touching active work. A cancel failure makes `ok` false.
 */
export async function pruneQueues(packageRoot, options = {}) {
  const ctx = await createContext(packageRoot, options);
  const { tasks, hygiene } = await loadQueueOwners(ctx);
  const apply = options.apply === true;
  if (apply && hygiene.QUEUE_HYGIENE_AUDIT_OWNER !== 'lesson-staleness') {
    return { schema_version:1, node_id:ctx.node_id, ok:false, applied:false, brains:[],
      failures:[{error:'Core queue owner does not yet preserve repository-bound lesson archives; update Core before applying'}] };
  }
  const brains = [];
  for (const brain of ctx.brains) {
    const queueDir = tasks.resolveQueueDir(brain.brainDir);
    brains.push({ layer: brain.layer, brainDir: brain.brainDir, ...await hygiene.pruneQueue(queueDir, { apply }) });
  }
  const failures = brains.flatMap(brain => brain.failures || []);
  return { schema_version: 1, node_id: ctx.node_id, ok: failures.length === 0, applied: apply, brains, failures };
}

export async function cancelAutomation(packageRoot, id, options = {}) {
  const ctx = await createContext(packageRoot, options);
  const tasks = ctx.modules?.['task-envelope'] || await coreModule(packageRoot, 'task-envelope');
  const localIds = new Set([ctx.node_id]);
  if (!options.node_id) {
    try {
      const { loadPluginModule } = await coreModule(packageRoot, 'plugin-runtime');
      const mesh = await loadPluginModule('mesh', 'mesh', { activeRequired: true });
      await mesh.ensureMeshStatus();
      const self = mesh.getMeshSelf();
      if (self?.ip || self?.hostname) localIds.add(self.ip || self.hostname);
    } catch {
      // Legacy hostname IDs are still valid while Mesh identity is unobserved.
    }
  }
  for (const brain of ctx.brains) {
    const queueDir = tasks.resolveQueueDir(brain.brainDir);
    const task = tasks.listTasks(queueDir, { status: 'all' })
      .find(candidate => [...localIds].some(nodeId => recordId(nodeId, 'task-queue', `${brain.layer}:${candidate.slug}`) === id));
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
