/**
 * Scheduled plugin tasks.
 *
 * A manifest task `{ intent, schedule: "<5-field cron>", command }` runs the
 * plugin's own CLI on that schedule, out of process. `command` is a subcommand
 * followed by its arguments ("cleanup --auto --json"). Tasks are per node by
 * default; selected-node tasks run only on the node named in
 * plugin_record.task_nodes[command].
 *
 * Scheduling runs against the global brain (the home installation), so run
 * records and plugin.task_run events land where `automations list` reads
 * them, whatever directory the daemon was started from.
 *
 * The last minute-slot each command ran in is kept in the plugin_record, so a
 * restart neither repeats a slot nor loses one: when the daemon was busy or
 * down, the most recent matching slot since the last run (within a day) runs
 * once. A task never runs just because it was installed: the first run is the
 * first matching slot after the scheduler first sees it.
 *
 * The daemon starts this module through the plugin's `runtime.daemon`
 * declaration; Total Recall core holds no scheduler of its own.
 */
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCron, cronMatches } from './cron.mjs';
import { asTasks, readBindings } from './bindings.mjs';
import { evaluateFinOpsGate, readFinOpsLedger, readFinOpsPolicy, recordFinOpsLlmRun, writeFinOpsLedger } from './finops-governor.mjs';

export { parseCron, cronMatches } from './cron.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_CATCHUP_MINUTES = 24 * 60;
const TAIL_BYTES = 2000;
const DEFAULT_SATURATED_LOAD_PER_CORE = 1.5;
const SATURATED_MIN_INTERVAL_MS = 15 * 60_000;
const MAX_FAILURE_BACKOFF_MINUTES = 60;
const pad = (n) => String(n).padStart(2, '0');

const CRITICAL_TASKS = new Set([
  'auth:*',
  'system-monitor:cleanup --auto --json',
  'meta-harness:usage-drain',
  'operator-alerts:telegram-replies --json',
  'operator-alerts:responder-reconcile --json',
]);

export function isCriticalTask(pluginId, command) {
  return CRITICAL_TASKS.has(`${pluginId}:*`) || CRITICAL_TASKS.has(`${pluginId}:${command}`);
}

export function currentLoadPerCore() {
  const cpus = Math.max(1, os.cpus()?.length || 1);
  return (os.loadavg?.()[0] || 0) / cpus;
}

/** Capped exponential backoff in minutes after 2+ consecutive failures (5, 10, 20, 40, 60). */
export function failureBackoffMinutes(failures) {
  if (!Number.isInteger(failures) || failures < 2) return 0;
  return Math.min(MAX_FAILURE_BACKOFF_MINUTES, 5 * (2 ** Math.min(failures - 2, 4)));
}

/** Core primitives the scheduler uses, loaded from the running Total Recall package. */
export async function loadCore(packageRoot = process.env.TR_PACKAGE_ROOT) {
  if (!packageRoot) throw new Error('TR_PACKAGE_ROOT is not set; the scheduler runs inside the Total Recall daemon');
  const load = (name) => import(pathToFileURL(path.join(packageRoot, 'src', 'core', `${name}.mjs`)).href);
  const [loader, store, state, runner, events, log, mesh] = await Promise.all([
    load('plugin-loader'), load('plugin-store'), load('plugin-state'), load('plugin-runner'),
    load('ssss-operation-service'), load('logger'), load('mesh'),
  ]);
  return {
    discoverPlugins: loader.discoverPlugins,
    vaultForPluginsDir: loader.vaultForPluginsDir,
    readPluginRecord: store.readPluginRecord,
    patchPluginRecord: store.patchPluginRecord,
    ensurePluginRecord: store.ensurePluginRecord,
    pluginExecutionEnabled: state.pluginExecutionEnabled,
    runPluginCommand: runner.runPluginCommand,
    appendVfsEvent: events.appendVfsEvent,
    logger: log.logger,
    getMeshSelf: mesh.getMeshSelf,
    meshNodeKey: mesh.meshNodeKey,
  };
}

/** Split a manifest task command into its subcommand and arguments. */
export function splitTaskCommand(command) {
  const [subcommand = '', ...args] = String(command || '').trim().split(/\s+/).filter(Boolean);
  return { subcommand, args };
}

/** Task timeout: the task's own, else the subcommand's declared one, else 60 s. */
export function taskTimeoutMs(task, manifest) {
  if (Number.isInteger(task.timeout_ms)) return task.timeout_ms;
  const { subcommand } = splitTaskCommand(task.command);
  const declared = manifest?.cli?.subcommands?.find((s) => s.name === subcommand);
  const value = declared?.timeout_ms ?? declared?.timeoutMs;
  return Number.isInteger(value) ? value : DEFAULT_TIMEOUT_MS;
}

/** A selected-node task stays idle until this node's plugin record selects it. */
export function taskRunsOnNode(task, record, self, meshNodeKey = (v) => String(v).toLowerCase()) {
  if (task.placement !== 'selected-node') return true;
  const selected = String(record?.task_nodes?.[task.command] || '').trim();
  if (!selected || !self?.hostname) return false;
  return selected === self.ip || meshNodeKey(selected) === meshNodeKey(self.hostname);
}

/** Local minute-slot key, e.g. 2026-09-22T14:05. */
export function minuteSlot(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function slotToDate(slot) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(slot || ''));
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) : null;
}

/** The most recent slot matching `cron` in (lastSlot, now], or null. */
export function latestDueSlot(cron, lastSlot, now = new Date()) {
  const floorNow = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes());
  const last = slotToDate(lastSlot);
  for (let i = 0; i < MAX_CATCHUP_MINUTES; i++) {
    const candidate = new Date(floorNow.getTime() - i * 60_000);
    if (last && candidate <= last) return null;
    if (cronMatches(cron, candidate)) return minuteSlot(candidate);
  }
  return null;
}

/** How late a due slot may run before the scheduler treats it as a historical missed slot. */
export const MISSED_SLOT_GRACE_MINUTES = 15;

/**
 * A due slot is historical when the scheduler did not reach it within the grace window:
 * the daemon was down or blocked. Historical slots are skipped by default so an archived
 * backlog never replays automatically; an operator can opt in with `missedSlots: 'latest'`.
 */
export function isMissedSlot(slot, now = new Date()) {
  const at = slotToDate(slot);
  return !at || now.getTime() - at.getTime() > MISSED_SLOT_GRACE_MINUTES * 60_000;
}

export const MISSED_SLOT_POLICIES = Object.freeze(['skip', 'latest']);

/** Operator policy for missed slots: skip by default, or run the latest missed slot once. */
export function missedSlotPolicy(record, override) {
  if (MISSED_SLOT_POLICIES.includes(override)) return override;
  return record?.task_policy?.missedSlots === 'latest' ? 'latest' : 'skip';
}

/** Last non-empty lines of a run's output, bounded for logs and alerts. */
export function outputTail(output, maxChars = 400) {
  const lines = String(output || '').trim().split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-3).join(' | ');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

export const TASK_TIMEOUT_EXIT_CODE = 124;

function responseBody(result) {
  if (result.timedOut || result.truncated) return null;
  try { return JSON.parse(result.stdout || result.output); } catch { return null; }
}

/** An owner can explicitly request one safe replay. Unclassified writes wait for their next slot. */
async function runTask(core, plugin, options, allowRetry = true) {
  const run = () => core.runPluginCommand(plugin, options)
    .catch(error => ({ ok: false, exitCode: null, output: error.message, durationMs: 0, timedOut: false }));
  const first = await run();
  if (!allowRetry || first.ok || responseBody(first)?.error?.retryable !== true) return { result: first, attempts: 1 };
  return { result: await run(), attempts: 2, first };
}

/** Escalate a persistent incident with a stable id and keep raw receipts local. */
async function alertFailure(core, { plugin, command, slot, result, incident, hostname, projectRoot }) {
  const owner = core.discoverPlugins(projectRoot).find((p) => p.id === 'operator-alerts' && p.valid);
  if (!owner) return { sent: false, error: 'operator-alerts is not installed' };
  const reason = result.timedOut ? 'timed out' : `exit ${result.exitCode}`;
  const args = [
    '--title', `Scheduled task failed: ${plugin.id} ${command}`,
    '--message', `${plugin.id} "${command}" on ${hostname} failed in ${incident.failures} consecutive scheduled runs. Latest at ${slot} (${reason}). See Automations for the failure receipt.`,
    '--source', 'automations',
    '--event-id', `plugin-task-${hostname}-${plugin.id}-${command}-${incident.firstSlot}`.replace(/[^a-z0-9-]+/gi, '-'),
  ];
  try {
    const sent = await core.runPluginCommand(owner, { subcommand: 'send', args, cwd: projectRoot, timeoutMs: 30_000 });
    return { sent: sent.ok, error: sent.ok ? null : outputTail(sent.output) };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}

/**
 * Run every task that is due. Tasks run sequentially so a slow plugin cannot
 * multiply into concurrent processes on a constrained host.
 * @param {{ core: object, projectRoot?: string, now?: Date, selfNode?: object, alert?: Function }} options
 */
export async function runDuePluginTasks(options) {
  const { core, projectRoot = os.homedir(), now = new Date() } = options;
  const alert = options.alert || ((info) => alertFailure(core, info));
  const selfNode = options.selfNode === undefined ? core.getMeshSelf() : options.selfNode;
  const hostname = selfNode?.hostname || os.hostname();
  const loadPerCore = typeof options.loadPerCore === 'number' ? options.loadPerCore
    : (options.respectLoad === true ? currentLoadPerCore() : 0);
  const maxLoadPerCore = typeof options.maxLoadPerCore === 'number' ? options.maxLoadPerCore : DEFAULT_SATURATED_LOAD_PER_CORE;
  const results = [];

  pluginLoop: for (const plugin of core.discoverPlugins(projectRoot)) {
    if (!plugin.valid || !Array.isArray(plugin.manifest.tasks) || plugin.manifest.tasks.length === 0) continue;

    let record = core.readPluginRecord(plugin);
    if (!record) record = await core.ensurePluginRecord(plugin);
    if (!core.pluginExecutionEnabled(plugin, { projectRoot })) continue;
    const runs = { ...(record?.task_runs || {}) };
    const incidents = { ...(record?.task_incidents || {}) };
    const outcomes = { ...(record?.task_outcomes || {}) };
    let changed = false;

    let tasks = plugin.manifest.tasks;
    if (plugin.id === 'automations') {
      try { tasks = [...tasks, ...asTasks((options.bindings || readBindings)())]; }
      catch (error) { core.logger.warn('plugin-tasks', `Cannot read composed schedules: ${error.message}`); }
    }
    for (const task of tasks) {
      if (!taskRunsOnNode(task, record, selfNode, core.meshNodeKey)) continue;
      // Recovery is a separate approved read command, not a replay. Until
      // reconciliation confirms the original execution, preserve its slot.
      const unresolved = outcomes[task.command]?.handled;
      if (task.binding_id && unresolved?.recovery_revision && ['review', 'failed'].includes(unresolved.state)) {
        const nodeId = selfNode?.ip || hostname;
        if (outcomes[task.command]?.node_id !== nodeId || unresolved.recovery_revision !== task.recovery_revision) continue;
        const lastCheck = Date.parse(unresolved.recovery_checked_at ?? '');
        if (Number.isFinite(lastCheck) && now.getTime() - lastCheck < 5 * 60_000) continue;
        let evidence = { state: 'unavailable' };
        try {
          const result = await core.runPluginCommand(plugin, { subcommand: 'run', args: [task.binding_id, '--reconcile-run-id', unresolved.run_id], cwd: projectRoot, timeoutMs: taskTimeoutMs(task, plugin.manifest) });
          const body = responseBody(result);
          const value = body?.reconciliation;
          if (result.ok && !result.timedOut && body.run_id === unresolved.run_id && body.run_month === unresolved.run_month) {
            if (value?.state === 'recorded' && value.count === 1 && typeof value.activity_id === 'string' && /^[a-f0-9]{32}$/.test(value.activity_id) && Number.isInteger(value.http_status) && value.http_status >= 200 && value.http_status < 300) {
              evidence = { state: 'recorded', count: 1, activity_id: value.activity_id, http_status: value.http_status };
            } else if ((value?.state === 'not_observed' && value.count === 0) || (value?.state === 'multiple' && Number.isInteger(value.count) && value.count > 1) || (value?.state === 'failed_receipt' && value.count === 1)) {
              evidence = { state: value.state, count: value.count };
            }
          }
        } catch { /* Unavailable owner evidence is inconclusive. */ }
        const recovered = evidence.state === 'recorded';
        try {
          await core.appendVfsEvent(`plugins/${plugin.id}/reconcile-${unresolved.run_id}-${now.getTime()}`, {
            kind: 'plugin.task_reconciliation', plugin_id: plugin.id, command: task.command, binding_id: task.binding_id,
            node_id: nodeId, slot: unresolved.slot, run_id: unresolved.run_id, run_month: unresolved.run_month,
            recovery_revision: unresolved.recovery_revision, evidence,
          }, { actorRole: 'system', intent: 'Record owner receipt reconciliation', vaultRoot: core.vaultForPluginsDir(plugin.pluginsDir) });
          const handled = { ...unresolved, state: recovered ? 'success' : 'review', recovery_checked_at: now.toISOString(), reconciliation: evidence };
          const updated = { ...outcomes[task.command], handled, latest: handled };
          const nextIncidents = { ...incidents };
          if (recovered) delete nextIncidents[task.command];
          await core.patchPluginRecord(plugin, { task_outcomes: { ...outcomes, [task.command]: updated }, task_runs: runs, task_incidents: nextIncidents });
          const saved = core.readPluginRecord(plugin)?.task_outcomes?.[task.command]?.handled;
          if (saved?.run_id !== unresolved.run_id || saved?.recovery_checked_at !== handled.recovery_checked_at || saved?.state !== handled.state) throw new Error('Recovery checkpoint not confirmed');
          outcomes[task.command] = updated;
          if (recovered) delete incidents[task.command];
          results.push({ plugin: plugin.id, command: task.command, slot: unresolved.slot, run_id: unresolved.run_id, run_month: unresolved.run_month, ok: recovered, needsReview: !recovered, reconciliation: evidence, outcome: recovered ? 'reconciled' : 'review' });
        } catch (error) {
          core.logger.warn('plugin-tasks', `Cannot record recovery for ${plugin.id}:${task.command}: ${error.message}`);
          continue pluginLoop;
        }
        continue;
      }
      let cron;
      try {
        cron = parseCron(task.schedule);
      } catch (err) {
        core.logger.warn('plugin-tasks', `Skipping ${plugin.id}:${task.command} — ${err.message}`);
        continue;
      }

      const boundary = task.not_before ? minuteSlot(new Date(task.not_before)) : null;
      if (!runs[task.command] && !boundary) {
        // First sighting: mark the present so the first run is the next real slot.
        runs[task.command] = minuteSlot(now);
        changed = true;
        continue;
      }

      const previous = runs[task.command];
      const last = boundary && (!previous || boundary > previous) ? boundary : previous;
      const slot = latestDueSlot(cron, last, now);
      if (!slot) continue;

      // Skip a historical missed slot by default instead of replaying an archived
      // backlog. Advance the handled marker and record the skip so the slot stays
      // observable; `missedSlots: 'latest'` (or `--latest` at resume) runs it once.
      if (isMissedSlot(slot, now) && missedSlotPolicy(record, options.missedSlots) !== 'latest') {
        runs[task.command] = slot;
        changed = true;
        const skipped = { at: now.toISOString(), slot, state: 'skipped', exit_code: 0 };
        outcomes[task.command] = { node_id: selfNode?.ip || hostname, handled: skipped, latest: skipped };
        results.push({ plugin: plugin.id, command: task.command, slot, ok: true, skipped: true, skipReason: 'missed-slot' });
        try {
          await core.appendVfsEvent(`plugins/${plugin.id}/task-skip-${Date.now()}`, {
            kind: 'plugin.task_run', plugin_id: plugin.id, command: task.command, intent: task.intent,
            slot, ok: true, exit_code: 0, timed_out: false, duration_ms: 0, output_tail: '',
            outcome: 'skipped', skip_reason: 'missed-slot',
          }, { actorRole: 'system', intent: 'Record skipped missed plugin task slot', vaultRoot: core.vaultForPluginsDir(plugin.pluginsDir) });
        } catch (err) {
          core.logger.warn('plugin-tasks', `Could not record skipped slot for ${plugin.id}: ${err.message}`);
        }
        continue;
      }

      const previousIncident = incidents[task.command];
      // Consecutive-failure backoff: avoid hammering chronically broken tasks every slot.
      if (options.enableBackoff !== false && previousIncident?.failures >= 2 && previousIncident?.lastFailedAt) {
        const backoffMs = failureBackoffMinutes(previousIncident.failures) * 60_000;
        const elapsedMs = now.getTime() - Date.parse(previousIncident.lastFailedAt);
        if (Number.isFinite(elapsedMs) && elapsedMs < backoffMs) {
          runs[task.command] = slot;
          changed = true;
          continue;
        }
      }

      // Load-aware throttling: defer non-critical high-frequency tasks while host is saturated.
      if (loadPerCore >= maxLoadPerCore && !isCriticalTask(plugin.id, task.command) && previous) {
        const lastDate = slotToDate(previous);
        if (lastDate && (now.getTime() - lastDate.getTime()) < SATURATED_MIN_INTERVAL_MS) {
          runs[task.command] = slot;
          changed = true;
          continue;
        }
      }

      // Token FinOps gate: separates Lane 0 (zero-token hygiene) from Lane 1 (governed LLM background).
      if (options.finops) {
        const policy = options.finops.policy || readFinOpsPolicy(options.finops.policyPath);
        const ledger = options.finops.ledger || readFinOpsLedger(options.finops.ledgerPath);
        const verdict = evaluateFinOpsGate({ pluginId: plugin.id, task, now, policy, ledger });
        if (!verdict.allow) {
          runs[task.command] = slot;
          changed = true;
          results.push({ plugin: plugin.id, command: task.command, slot, ok: true, skipped: true, costTier: verdict.tier, skipReason: verdict.reason });
          continue;
        }
      }

      // Consume a composed slot before dispatch. A crash can leave the
      // provisional review state, but must not automatically replay that slot.
      // This is a single-scheduler checkpoint, not a distributed CAS claim.
      const runContext = task.binding_id ? { run_id: randomUUID(), run_month: now.toISOString().slice(0, 7), ...(task.recovery_revision ? { recovery_revision: task.recovery_revision } : {}) } : null;
      if (task.binding_id) {
        const nodeId = selfNode?.ip || hostname;
        const prior = outcomes[task.command]?.node_id === nodeId ? outcomes[task.command] : null;
        const provisional = {
          node_id: nodeId,
          handled: { at: now.toISOString(), slot, state: 'review', exit_code: null, ...runContext },
          latest: prior?.latest || null,
        };
        try {
          await core.patchPluginRecord(plugin, {
            task_runs: { ...runs, [task.command]: slot },
            task_outcomes: { ...outcomes, [task.command]: provisional },
            task_incidents: incidents,
          });
          const saved = core.readPluginRecord(plugin);
          const savedOutcome = saved?.task_outcomes?.[task.command];
          if (saved?.task_runs?.[task.command] !== slot ||
              savedOutcome?.node_id !== nodeId || savedOutcome?.handled?.slot !== slot ||
              savedOutcome?.handled?.state !== 'review' ||
              savedOutcome?.handled?.run_id !== runContext.run_id ||
              savedOutcome?.handled?.run_month !== runContext.run_month || savedOutcome?.handled?.recovery_revision !== runContext.recovery_revision) {
            throw new Error('Composed slot checkpoint was not confirmed');
          }
          runs[task.command] = slot;
          outcomes[task.command] = provisional;
          await core.appendVfsEvent(`plugins/${plugin.id}/claim-${runContext.run_id}`, {
            kind: 'plugin.task_claim', plugin_id: plugin.id, command: task.command,
            binding_id: task.binding_id, node_id: nodeId, slot, ...runContext,
          }, { actorRole: 'system', intent: 'Record composed task pre-dispatch claim', vaultRoot: core.vaultForPluginsDir(plugin.pluginsDir) });
        } catch (error) {
          core.logger.warn('plugin-tasks', `Cannot checkpoint ${plugin.id}:${task.command}; dispatch refused: ${error.message}`);
          results.push({ plugin: plugin.id, command: task.command, slot, ok: false,
            exitCode: 1, timedOut: false, tail: 'Composed slot checkpoint unavailable; no dispatch' });
          // A partial save must not be overwritten by our stale snapshot.
          continue pluginLoop;
        }
      }

      const { subcommand, args } = splitTaskCommand(task.command);
      if (runContext) args.push('--scheduled-run-id', runContext.run_id);
      const { result, attempts, first } = await runTask(core, plugin, { subcommand, args, cwd: projectRoot, timeoutMs: taskTimeoutMs(task, plugin.manifest) }, !runContext);
      if (options.finops) {
        const policy = options.finops.policy || readFinOpsPolicy(options.finops.policyPath);
        const ledger = options.finops.ledger || readFinOpsLedger(options.finops.ledgerPath);
        const tier = evaluateFinOpsGate({ pluginId: plugin.id, task, now, policy: { ...policy, llmBackgroundEnabled: true }, ledger: { runs: [], cooldowns: {} } }).tier;
        if (tier !== 'zero') {
          const updated = recordFinOpsLlmRun(ledger, { pluginId: plugin.id, command: task.command, now, ok: !result.timedOut && result.ok, policy });
          if (options.finops.ledger) {
            options.finops.ledger.runs = updated.runs;
            options.finops.ledger.cooldowns = updated.cooldowns;
          } else {
            writeFinOpsLedger(updated, options.finops.ledgerPath);
          }
        }
      }
      const response = responseBody(result);
      const declaredStatus = response?.status;
      const review = !result.timedOut && declaredStatus === 'review' && (result.ok || result.exitCode === 2);
      const reviewSummary = review && typeof response.reviewSummary === 'string' ? response.reviewSummary.slice(0, 300) : null;
      const inProgress = result.ok && ['in-progress', 'idle'].includes(declaredStatus);
      const ok = !result.timedOut && (result.ok || review);
      const exitCode = result.timedOut ? TASK_TIMEOUT_EXIT_CODE : result.exitCode;
      const incident = inProgress ? previousIncident : ok ? null : {
        firstSlot: previousIncident?.firstSlot || slot,
        failures: (previousIncident?.failures || 0) + 1,
        alerted: previousIncident?.alerted === true,
        lastFailedAt: now.toISOString(),
      };
      if (incident) incidents[task.command] = incident;
      else delete incidents[task.command];
      runs[task.command] = slot;
      changed = true;
      const output = task.binding_id && typeof response?.error === 'string'
        ? [response.error, response.stderr_tail].filter(Boolean).join('\n')
        : result.output;
      const entry = { plugin: plugin.id, command: task.command, slot, ok, exitCode, timedOut: !!result.timedOut, tail: ok ? '' : outputTail(output) };
      if (runContext) Object.assign(entry, runContext);
      if (review) entry.needsReview = true;
      if (reviewSummary) entry.reviewSummary = reviewSummary;
      if (inProgress) entry.outcome = declaredStatus;
      if (attempts > 1) entry.attempts = attempts;
      results.push(entry);

      const state = result.timedOut ? 'failed' : inProgress ? declaredStatus : review ? 'review' : ok ? 'success' : 'failed';
      const handled = { at: new Date().toISOString(), slot, state, exit_code: exitCode, ...(runContext || {}), ...(task.recovery_revision && response?.receipt?.status === 'recorded' && /^[a-f0-9]{32}$/.test(response.receipt.activity_id || '') ? { receipt: { activity_id: response.receipt.activity_id, status: 'recorded' } } : {}) };
      const nodeId = selfNode?.ip || hostname;
      const previousOutcome = outcomes[task.command]?.node_id === nodeId ? outcomes[task.command] : null;
      outcomes[task.command] = {
        node_id: nodeId, handled,
        latest: state === 'idle' ? previousOutcome?.latest || null : handled,
      };

      try {
        await core.appendVfsEvent(
          `plugins/${plugin.id}/task-${Date.now()}`,
          {
            kind: 'plugin.task_run',
            plugin_id: plugin.id,
            command: task.command,
            intent: task.intent,
            slot,
            ...(runContext || {}),
            ok,
            exit_code: exitCode,
            ...(result.timedOut ? { child_exit_code: result.exitCode ?? null } : {}),
            timed_out: !!result.timedOut,
            duration_ms: result.durationMs,
            output_tail: String(output || '').slice(-TAIL_BYTES),
            outcome: inProgress ? declaredStatus : review ? 'review' : ok ? 'success' : 'failed',
            ...(reviewSummary && { review_summary: reviewSummary }),
            attempts,
            ...(first ? { first_attempt: { exit_code: first.exitCode, output_tail: String(first.output || '').slice(-TAIL_BYTES) } } : {}),
            ...(previousIncident && !incident ? { recovered_from: previousIncident.firstSlot } : {}),
          },
          { actorRole: 'system', intent: 'Record plugin task run', vaultRoot: core.vaultForPluginsDir(plugin.pluginsDir) }
        );
      } catch (err) {
        core.logger.warn('plugin-tasks', `Could not record task run for ${plugin.id}: ${err.message}`);
      }
      const alertConfig = plugin.manifest.alerts;
      const monitoringFailed = alertConfig?.command === subcommand;
      if (!ok && incident && !incident.alerted && alertConfig?.on_task_failure !== false && (monitoringFailed || incident.failures >= 2)) {
        entry.alert = await alert({ plugin, command: task.command, slot, result, incident, hostname, projectRoot });
        incident.alerted = entry.alert.sent === true;
      }
    }

    if (changed) {
      try {
        await core.patchPluginRecord(plugin, { task_runs: runs, task_incidents: incidents, task_outcomes: outcomes });
      } catch (err) {
        core.logger.warn('plugin-tasks', `Could not update task runs for ${plugin.id}: ${err.message}`);
      }
    }
  }

  return results;
}

/**
 * Preview or apply the operator-approved scheduler resume.
 *
 * A preview lists every task whose handled marker leaves a scheduled slot in the
 * past (a slot missed while the scheduler was off). `apply` advances those markers
 * past the missed slot and clears their failure incidents, so the next tick resumes
 * from the next future slot and never replays the archived backlog. Nothing runs
 * during a plain resume. With `latest: true`, the missed slot is not skipped: the
 * latest missed slot runs once, now, through the normal task runner.
 */
export async function resumeScheduler(options = {}) {
  const { core, projectRoot = os.homedir(), now = new Date() } = options;
  const apply = options.apply === true;
  const latest = options.latest === true;
  const tasks = [];
  let catchup = false;
  for (const plugin of core.discoverPlugins(projectRoot)) {
    if (!plugin.valid || !Array.isArray(plugin.manifest.tasks) || plugin.manifest.tasks.length === 0) continue;
    let record = core.readPluginRecord(plugin);
    if (!record && !apply) continue;
    if (!record) record = await core.ensurePluginRecord(plugin);
    if (!core.pluginExecutionEnabled(plugin, { projectRoot })) continue;
    const runs = { ...(record?.task_runs || {}) };
    const incidents = { ...(record?.task_incidents || {}) };
    let changed = false;
    for (const task of plugin.manifest.tasks) {
      let cron;
      try { cron = parseCron(task.schedule); } catch { continue; }
      const previous = runs[task.command];
      if (!previous) continue;
      const slot = latestDueSlot(cron, previous, now);
      if (!slot) continue;
      const missed = isMissedSlot(slot, now);
      if (!missed) continue;
      tasks.push({ plugin: plugin.id, command: task.command, last_slot: previous, missed_slot: slot, action: latest ? 'run' : 'skip' });
      if (apply) {
        if (latest) {
          // Let the normal runner dispatch this one missed slot; clear the failure
          // incident so backoff does not hold it, and keep the marker so it is due.
          if (Object.hasOwn(incidents, task.command)) { delete incidents[task.command]; changed = true; }
          catchup = true;
        } else {
          runs[task.command] = slot;
          if (Object.hasOwn(incidents, task.command)) delete incidents[task.command];
          changed = true;
        }
      }
    }
    if (apply && changed) {
      await core.patchPluginRecord(plugin, { task_runs: runs, task_incidents: incidents });
    }
  }
  if (apply && latest && catchup) {
    const runs = await runDuePluginTasks({ core, projectRoot, now, missedSlots: 'latest' });
    return { ok: true, applied: true, tasks, runs };
  }
  return { ok: true, applied: apply, tasks };
}

/** One log line per run; failures carry the reason and the output tail. */
export function describeRun(r) {
  if (r.skipped) return `${r.plugin}:${r.command} slot ${r.slot} skipped (${r.skipReason || 'skipped'})`;
  if (r.outcome) return `${r.plugin}:${r.command} slot ${r.slot} ${r.outcome}`;
  if (r.needsReview) return `${r.plugin}:${r.command} slot ${r.slot} requires review`;
  if (r.ok) return `${r.plugin}:${r.command} slot ${r.slot} ok`;
  const reason = r.timedOut ? 'timed out' : `exit ${r.exitCode}`;
  const alert = r.alert ? (r.alert.sent ? '; operator alerted' : `; alert not sent (${r.alert.error})`) : '';
  return `${r.plugin}:${r.command} slot ${r.slot} failed (${reason}): ${r.tail || 'no output'}${alert}`;
}

/**
 * Daemon service entry point: check for due tasks once a minute.
 * @returns {Promise<Function>} stop function
 */
export async function start(options = {}) {
  const core = options.core || await loadCore();
  const projectRoot = options.projectRoot || os.homedir();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      for (const r of await runDuePluginTasks({ core, projectRoot, respectLoad: true, finops: options.finops ?? {} })) {
        core.logger[r.ok ? 'info' : 'warn']('plugin-tasks', describeRun(r));
      }
    } catch (err) {
      core.logger.warn('plugin-tasks', `Scheduler tick failed: ${err.message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  tick();
  core.logger.info('plugin-tasks', `Plugin task scheduler started (automations) for ${projectRoot}`);
  return () => clearInterval(timer);
}
