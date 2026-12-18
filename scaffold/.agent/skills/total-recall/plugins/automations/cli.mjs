import { meshAutomationInventory, filterInventory } from './inventory.mjs';
import { cancelAutomation, pruneQueues, SOURCES } from './adapters.mjs';
import { spawnSync } from 'node:child_process';
import { placeTasks } from './place.mjs';
import { manageBinding, RUN_ID } from './bindings.mjs';
import { runScheduledDream } from './dream-schedule.mjs';
import { loadCore, resumeScheduler } from './scheduler.mjs';

const bindingCommands = ['schedule', 'run', 'unschedule'];

export const HELP = `Usage: total-recall automations <command> [options]

Commands:
  list                 List automation records and source coverage across the mesh
  activity             Read current managed jobs, recent outcomes and schedules
  status               Report node/source coverage and observed automation states
  show <id>            Inspect one source-owned automation record
  cancel <id>          Cancel a pending local durable task through its owner
  queue prune          Plan durable-queue hygiene: dedupe, TTL expiry and depth bounds
                        Preview by default; --apply cancels the planned tasks
  dream --all-brains   Run dream, including decay, for every brain on this node
                        Add --scheduled to advance the saved scheduled cycle
  resume               Preview missed schedule slots and the planned resume action
                        --apply advances stale markers past those slots (skips them)
  schedule <command> --cron "<five fields>" [--timeout-ms <1000–585000>] [--reconcile <read-command>] [-- <command arguments>]
                                              Schedule a registered command in this workspace
  run <command|binding-id>                    Run a scheduled command now
  unschedule <command|binding-id>             Remove a schedule and keep its command
  place <plugin> (--node <hostname|self> | --off) [--task "<command>"]
                       Choose the mesh node that runs a plugin's selected-node tasks
                       (all of them, or one with --task); --off leaves them unplaced

Options:
  --local              Inspect this node only (also used by authenticated peers)
  --node <id|hostname>  Select one known mesh node
  --source <source>    Filter records by source
  --trigger <kind>     Filter records by trigger kind
  --state <state>      Filter records by observed state
  --receipt            Include a failed plugin task receipt (show --local, terminal only)
  --json               Machine-readable output (also the default)
  --help, -h           Show this help

Sources: ${SOURCES.join(', ')}
Declarations, runner availability and observed outcomes remain separate.
Unsupported or failed sources are reported explicitly; they are never empty success.`;

export function parseArgs(argv) {
  const args = argv[2] === 'automations' ? argv.slice(3) : [...argv];
  const separator = args.indexOf('--');
  const flags = separator < 0 ? args : args.slice(0, separator);
  if (!args.length || flags.includes('--help') || flags.includes('-h')) return { help: true };
  const command = args.shift();
  if (bindingCommands.includes(command)) {
    const name = args.shift();
    if (!name || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error('A valid command or binding id is required');
    const boundary = args.indexOf('--');
    const options = (boundary < 0 ? args : args.slice(0, boundary)).filter(arg => arg !== '--json');
    if (command !== 'schedule') {
      if (command === 'run' && boundary < 0 && options.length === 2 && ['--scheduled-run-id', '--reconcile-run-id'].includes(options[0]) &&
          /^binding-[a-f0-9]{20}$/.test(name) && RUN_ID.test(options[1])) {
        return { command, name, [options[0] === '--scheduled-run-id' ? 'scheduled_run_id' : 'reconcile_run_id']: options[1] };
      }
      if (options.length || boundary >= 0) throw new Error(command + ' accepts only a name or binding id and --json');
      return { command, name, schedule: undefined };
    }
    const result = { command, name };
    for (let i = 0; i < options.length; i += 2) {
      const flag = options[i], value = options[i + 1];
      if (flag === '--cron' && value && result.schedule === undefined) result.schedule = value;
      else if (flag === '--timeout-ms' && result.timeout_ms === undefined && /^[0-9]+$/.test(value ?? '') &&
        Number(value) >= 1000 && Number(value) <= 585000) result.timeout_ms = Number(value);
      else if (flag === '--reconcile' && result.reconcile === undefined && /^[a-z][a-z0-9-]{0,63}$/.test(value ?? '') && value !== name) result.reconcile = value;
      else throw new Error('schedule requires --cron "<five fields>" and optional --timeout-ms 1000–585000');
    }
    if (!result.schedule) throw new Error('schedule requires --cron "<five fields>"');
    return { ...result, ...(boundary >= 0 ? { args: args.slice(boundary + 1) } : {}) };
  }
  if (command === 'queue') {
    const subcommand = args.shift();
    if (subcommand !== 'prune') throw new Error(`queue supports only: prune${subcommand ? `, not ${subcommand}` : ''}`);
    const result = { command, subcommand, apply: false, dryRun: false };
    while (args.length) {
      const flag = args.shift();
      if (flag === '--json') continue;
      if (flag === '--apply') { result.apply = true; continue; }
      if (flag === '--dry-run') { result.dryRun = true; continue; }
      throw new Error(`Unknown option: ${flag}`);
    }
    if (result.apply && result.dryRun) throw new Error('Choose --apply or --dry-run, not both');
    return result;
  }
  if (command === 'resume') {
    const result = { command, apply: false, latest: false };
    while (args.length) {
      const flag = args.shift();
      if (flag === '--json') continue;
      if (flag === '--apply') { result.apply = true; continue; }
      if (flag === '--latest') { result.latest = true; continue; }
      throw new Error(`Unknown option: ${flag}`);
    }
    return result;
  }
  if (!['list', 'activity', 'status', 'show', 'cancel', 'dream', 'place'].includes(command)) throw new Error(`Unknown command: ${command}`);
  if (command === 'place') {
    const plugin = args.shift();
    if (!plugin || !/^[a-z0-9][a-z0-9-]*$/.test(plugin)) throw new Error('place requires a plugin id');
    const result = { command, plugin, task: null, node: null, off: false };
    while (args.length) {
      const flag = args.shift();
      if (flag === '--json') continue;
      if (flag === '--off') { result.off = true; continue; }
      if (flag !== '--node' && flag !== '--task') throw new Error(`Unknown option: ${flag}`);
      const value = args.shift(); if (!value || value.startsWith('--')) throw new Error(`Missing value for ${flag}`);
      const key = flag.slice(2);
      if (result[key] !== null) throw new Error(`Duplicate option: ${flag}`);
      result[key] = value;
    }
    if (result.off === !!result.node) throw new Error('place requires exactly one of --node <hostname|self> or --off');
    return result;
  }
  if (command === 'dream') {
    if (args.filter(arg => arg === '--all-brains').length !== 1 || args.filter(arg => arg === '--scheduled').length > 1 ||
        args.some(arg => !['--all-brains', '--scheduled', '--json'].includes(arg))) {
      throw new Error('dream requires --all-brains and accepts --scheduled and --json');
    }
    return { command, scheduled: args.includes('--scheduled') };
  }
  const result = { command, filters: {}, localOnly: false };
  if (['show', 'cancel'].includes(command)) {
    result.id = args.shift(); if (!result.id || !/^[a-z-]+:[a-f0-9]{20}$/.test(result.id)) throw new Error('A valid automation id is required');
  }
  while (args.length) {
    const flag = args.shift();
    if (flag === '--json') continue;
    if (flag === '--local') { result.localOnly = true; continue; }
    if (flag === '--receipt') { result.receipt = true; continue; }
    const name = { '--node': 'node', '--source': 'source', '--trigger': 'trigger', '--state': 'state' }[flag];
    if (!name) throw new Error(`Unknown option: ${flag}`);
    const value = args.shift(); if (!value || value.startsWith('-')) throw new Error(`Missing value for ${flag}`);
    if (result.filters[name]) throw new Error(`Duplicate option: ${flag}`);
    result.filters[name] = value;
  }
  if (result.filters.source && !SOURCES.includes(result.filters.source)) throw new Error('Unknown source');
  if (result.receipt && (command !== 'show' || !result.localOnly || !result.id.startsWith('plugin-tasks:'))) {
    throw new Error('--receipt requires show <plugin-task-id> --local');
  }
  if (command === 'cancel' && (Object.keys(result.filters).length || result.localOnly)) throw new Error('cancel accepts only a local automation id and --json');
  return result;
}

/** Core owns dream execution. Check support before an old core can ignore the flag. */
export function runDream(spawn = spawnSync) {
  const options = { shell: false, encoding: 'utf8', timeout: 30000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
  const failure = (error, child = {}, results = []) => ({
    ok: false, exit_code: Number.isInteger(child.status) && child.status !== 0 ? child.status : 1,
    child_exit_code: child.status ?? null, signal: child.signal || null, results, error,
  });
  try {
    const help = spawn('total-recall', ['dream', '--help'], options);
    if (help.error || help.signal || help.status !== 0) return failure(`Cannot check core dream support: ${help.error?.message || help.stderr || help.signal || 'help failed'}`, help);
    if (!String(help.stdout).includes('--all-brains')) return failure('Core dream does not support --all-brains. Update Total Recall before this task can run.', help);
    const child = spawn('total-recall', ['dream', '--all-brains', '--json'], { ...options, timeout: 1800000 });
    if (child.error || child.signal) return failure(`Core dream did not complete: ${child.error?.message || child.signal}`, child);
    let report;
    try {
      report = JSON.parse(child.stdout);
    } catch {
      // Core log lines may surround one JSON report.
      const reports = String(child.stdout || '').split('\n').flatMap(line => {
        try { const value = JSON.parse(line); return Array.isArray(value) || Array.isArray(value?.results) || Array.isArray(value?.brains) ? [value] : []; } catch { return []; }
      });
      if (reports.length === 1) report = reports[0];
    }
    const results = Array.isArray(report) ? report : report?.results ?? report?.brains;
    if (!Array.isArray(results) || !results.length || results.some(result => !result || typeof result !== 'object' || Array.isArray(result)
      || !(typeof result.ok === 'boolean' || typeof result.success === 'boolean' || ['ok', 'success', 'completed', 'failed', 'error', 'skipped'].includes(result.status) || ['ok', 'success', 'completed', 'failed', 'error', 'skipped'].includes(result.state)))) {
      return failure(`Core dream returned no per-brain results (exit ${child.status}). Update Total Recall if --all-brains is unavailable. ${String(child.stderr || '').trim()}`.trim(), child);
    }
    if (child.status !== 0 || report?.ok === false || report?.success === false || results.some(result => result.ok === false || result.success === false || result.error
      || (Number.isInteger(result.exit_code) && result.exit_code !== 0) || ['failed', 'error'].includes(result.status) || ['failed', 'error'].includes(result.state))) {
      return failure(`Core dream failed (exit ${child.status}). ${String(child.stderr || '').trim()}`.trim(), child, results);
    }
    return { ok: true, exit_code: 0, child_exit_code: 0, results };
  } catch (error) {
    return failure(`Cannot run core dream: ${error.message}`);
  }
}

export async function run(argv = [], dependencies = {}) {
  const parsed = parseArgs(argv), write = dependencies.write || (output => process.stdout.write(output));
  if (parsed.help) { write(`${HELP}\n`); return; }
  if (parsed.command === 'dream') {
    const result = parsed.scheduled
      ? await (dependencies.scheduledDream || runScheduledDream)(dependencies.packageRoot || process.env.TR_PACKAGE_ROOT)
      : runDream(dependencies.spawnSync);
    write(`${JSON.stringify(result)}\n`);
    if (!result.ok) (dependencies.setExitCode || (code => { process.exitCode = code; }))(result.exit_code || 1);
    return result;
  }
  if (parsed.receipt && !process.stdin.isTTY) throw new Error('--receipt requires a local terminal');
  const root = dependencies.packageRoot || process.env.TR_PACKAGE_ROOT;
  if (!root) throw new Error('TR_PACKAGE_ROOT is required');
  if (parsed.command === 'queue') {
    const result = await (dependencies.pruneQueues || pruneQueues)(root, { apply: parsed.apply });
    write(`${JSON.stringify(result)}\n`);
    if (result.ok !== true) (dependencies.setExitCode || (code => { process.exitCode = code; }))(1);
    return result;
  }
  if (parsed.command === 'resume') {
    const core = dependencies.core || await (dependencies.loadCore || loadCore)(root);
    const result = await (dependencies.resume || resumeScheduler)({
      core, projectRoot: dependencies.projectRoot || process.env.TR_PROJECT_ROOT || undefined,
      apply: parsed.apply, latest: parsed.latest,
    });
    write(`${JSON.stringify(result)}\n`);
    if (result.ok !== true) (dependencies.setExitCode || (code => { process.exitCode = code; }))(1);
    return result;
  }
  if (bindingCommands.includes(parsed.command)) {
    const result = await (dependencies.binding || manageBinding)(root, parsed);
    write(`${JSON.stringify(result)}\n`);
    if (!result.ok) (dependencies.setExitCode || (code => { process.exitCode = code; }))(result.exit_code || 1);
    return result;
  }
  if (parsed.command === 'place') {
    const result = await (dependencies.place || placeTasks)(root, parsed);
    write(`${JSON.stringify(result)}\n`); return result;
  }
  if (parsed.command === 'cancel') {
    const result = await (dependencies.cancel || cancelAutomation)(root, parsed.id);
    write(`${JSON.stringify(result)}\n`); return result;
  }
  const recordSource = parsed.command === 'show' ? parsed.id.split(':', 1)[0] : undefined;
  let inventory = await (dependencies.inventory || meshAutomationInventory)(root, {
    localOnly: parsed.localOnly,
    ...(parsed.command === 'activity' ? { activity: true } : {}),
    ...(parsed.filters.node ? { node: parsed.filters.node } : {}),
    source: parsed.filters.source ?? (SOURCES.includes(recordSource) ? recordSource : undefined),
    ...(parsed.receipt ? { receiptId: parsed.id } : {}),
  });
  inventory = filterInventory(inventory, parsed.filters);
  if ((parsed.command === 'status' || parsed.command === 'list') && inventory && typeof inventory === 'object') {
    const records = Array.isArray(inventory.records) ? inventory.records
      : (Array.isArray(inventory.nodes) ? inventory.nodes.flatMap(node => node.automations || []) : []);
    const pendingCount = records.filter(r => ['task-queue', 'research-queue'].includes(r.source) &&
      ['pending', 'queued'].includes(r.state)).length;
    inventory.pendingCount = pendingCount;
    inventory.queueDepthThreshold = 100;
    inventory.queueDepthWarning = pendingCount > 100;
  }
  let result = inventory;
  if (parsed.command === 'show') {
    const records = inventory.nodes.flatMap(node => node.automations).filter(record => record.id === parsed.id);
    if (records.length !== 1) throw new Error(records.length ? 'Automation id is ambiguous' : 'Automation not found');
    result = { schema_version: 1, checked_at: inventory.checked_at, automation: records[0] };
  }
  if (parsed.command === 'status') result = { ...inventory, nodes: inventory.nodes.map(node => ({ ...node, counts: node.automations.reduce((counts, record) => ({ ...counts, [record.state]: (counts[record.state] || 0) + 1 }), {}), automations: undefined })) };
  write(`${JSON.stringify(result)}\n`); return result;
}
export default run;
