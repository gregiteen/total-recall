/**
 * total-recall task — enqueue / list / show / cancel daemon tasks.
 *
 * Agents use this to set durable work for the daemon (open envelope).
 *
 * Usage:
 *   npx total-recall task add "<intent>" [options]
 *   npx total-recall task list [--status pending|all|completed|failed|cancelled]
 *   npx total-recall task show <slug>
 *   npx total-recall task cancel <slug>
 *   npx total-recall task priority <slug> <value>
 *   npx total-recall task executors
 */

import path from 'node:path';
import {
  addTask,
  listTasks,
  getTask,
  cancelTask,
  retryTask,
  setTaskPriority,
  resolveQueueDir,
} from '../core/task-envelope.mjs';

/** Default batch for `task retry --failed`, so a backlog cannot flood the daemon at once. */
export const RETRY_BATCH = 5;
import { listExecutorIds } from '../core/task-executors.mjs';
import { resolveBrainDir, parseLayerFlag } from './agent-dir.mjs';

function printHelp() {
  console.log(`
  total-recall task — Daemon task queue (open envelope)

  Usage: total-recall task <command> [options]

  Commands:
    add "<intent>"     Enqueue a task for the daemon
    list               List tasks (default: pending + in-progress)
    show <slug>        Show one task
    cancel <slug>      Cancel a task, optionally with --expected-status pending
    retry <slug>       Put a failed task back in the queue with a fresh retry count
    retry --failed [--executor <id>] [--limit N]
                       Retry failed tasks, oldest first, at most N (default 5) per run
    executors          List registered executor ids
    prune [--dry-run|--apply] [--json]
                       Dedupe, expire and bound the pending queue (default: --dry-run)
    health [--json]    Report pendingCount and queueDepthWarning
    idle               Enqueue leader maintenance from an automations manifest task

  add options:
    --kind <k>         memory | maintenance | system | custom (default: custom)
    --executor <id>    dream | custom | legacy
    --priority <p>     high | normal | low | absolute | 0-100 (default: normal)
    --cap <list>       Comma-separated capabilities (default: vault:read)
                       Use vault:write to draft results into memory-inbox
    --payload <json>   JSON object string for structured inputs
    --land <where>     inbox | log | vault (default: inbox)
    --agent <name>     Origin agent id (default: cli)
    --slug <slug>      Custom task slug
    --body <text>      Longer body (defaults to intent)

  list options:
    --status <s>       pending | completed | failed | cancelled | all

  Examples:
    npx total-recall task add "Extract decisions from last session" --cap vault:write --priority high
    npx total-recall task add "Run dream cycle" --executor dream --kind system --priority high
    npx total-recall task list
    npx total-recall task cancel task-custom-abc123

  Policy:
    shell / net:post capabilities are denied by default.
    Empty queues stay empty. Automations owns the idle schedule.
`);
}

function parseArgs(args) {
  const out = {
    command: null,
    intent: null,
    slug: null,
    kind: 'custom',
    executor: null,
    priority: 'normal',
    cap: 'vault:read',
    payload: null,
    land: 'inbox',
    agent: 'cli',
    body: null,
    status: 'pending',
    help: false,
    rest: [],
  };

  if (!args.length || args[0] === '--help' || args[0] === '-h') {
    out.help = true;
    return out;
  }

  out.command = args[0];
  let i = 1;

  // positional after command
  if (out.command === 'add' && args[i] && !args[i].startsWith('--')) {
    out.intent = args[i++];
  } else if (
    (out.command === 'show' || out.command === 'cancel' || out.command === 'retry' || out.command === 'priority') &&
    args[i] &&
    !args[i].startsWith('--')
  ) {
    out.slug = args[i++];
    // `task priority <slug> <value>` takes the new priority as a second positional.
    if (out.command === 'priority' && args[i] && !args[i].startsWith('--')) out.priority = args[i++];
  }

  while (i < args.length) {
    const a = args[i];
    switch (a) {
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--kind':
        out.kind = args[++i];
        break;
      case '--executor':
        out.executor = args[++i];
        break;
      case '--priority':
      case '-p':
        out.priority = args[++i];
        break;
      case '--cap':
      case '--capabilities':
        out.cap = args[++i];
        break;
      case '--payload':
        out.payload = args[++i];
        break;
      case '--land':
        out.land = args[++i];
        break;
      case '--agent':
        out.agent = args[++i];
        break;
      case '--slug':
        out.slug = args[++i];
        break;
      case '--body':
        out.body = args[++i];
        break;
      case '--status':
        out.status = args[++i];
        break;
      case '--expected-status':
        out.expectedStatus = args[++i] || '';
        break;
      case '--failed':
        out.failed = true;
        break;
      case '--apply':
        out.apply = true;
        break;
      case '--dry-run':
        out.dryRun = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--limit':
        out.limit = Number(args[++i]);
        break;
      default:
        if (!a.startsWith('--') && !out.intent && out.command === 'add') {
          out.intent = a;
        } else if (!a.startsWith('--') && !out.slug) {
          out.slug = a;
        } else {
          out.rest.push(a);
        }
    }
    i++;
  }

  return out;
}

export default async function taskCli(argv) {
  const { layer, remainingArgs } = parseLayerFlag(argv);
  const opts = parseArgs(remainingArgs);

  if (opts.help || !opts.command) {
    printHelp();
    return;
  }

  const brainDir = resolveBrainDir(layer);
  const queueDir = resolveQueueDir(brainDir);

  if (opts.command === 'idle') {
    const { enqueueScheduledIdleTasks } = await import('../core/scheduler.mjs');
    console.log(JSON.stringify(await enqueueScheduledIdleTasks({ queueDir, vaultDir: path.join(brainDir, 'memory-vault') })));
    return;
  }

  if (opts.command === 'prune' || opts.command === 'health') {
    const hygiene = await import('../core/queue-hygiene.mjs');
    if (opts.rest.length || (opts.command === 'health' && (opts.apply || opts.dryRun))) {
      console.error(`  Error: unknown option for ${opts.command}: ${opts.rest.join(' ') || '--apply/--dry-run'}`);
      process.exitCode = 1;
      return;
    }
    if (opts.apply && opts.dryRun) {
      console.error('  Error: choose --apply or --dry-run, not both');
      process.exitCode = 1;
      return;
    }
    const result = opts.command === 'health'
      ? hygiene.queueHealth(queueDir)
      : await hygiene.pruneQueue(queueDir, { apply: Boolean(opts.apply) });
    console.log(JSON.stringify(result, null, opts.json ? 0 : 2));
    if (result.failures?.length) process.exitCode = 1;
    return;
  }

  if (opts.command === 'executors') {
    console.log('\n  Registered executors:\n');
    for (const id of listExecutorIds()) {
      console.log(`    • ${id}`);
    }
    console.log('');
    return;
  }

  if (opts.command === 'list') {
    const tasks = listTasks(queueDir, { status: opts.status });
    if (!tasks.length) {
      console.log(`\n  No tasks (status=${opts.status}) in ${queueDir}\n`);
      return;
    }
    console.log(`\n  Tasks (${opts.status}) — ${queueDir}\n`);
    for (const t of tasks) {
      const caps = (t.capabilities || []).join(',') || '-';
      console.log(
        `  [${t.status}] p${t.priority} ${t.slug}\n` +
          `      kind=${t.kind || '-'} exec=${t.executor || t.category || '-'} caps=${caps}\n` +
          `      ${(t.intent || t.reason || '').slice(0, 100)}`,
      );
    }
    console.log('');
    return;
  }

  if (opts.command === 'show') {
    if (!opts.slug) {
      console.error('  Error: show requires <slug>');
      process.exitCode = 1;
      return;
    }
    const t = getTask(queueDir, opts.slug);
    if (!t) {
      console.error(`  Task not found: ${opts.slug}`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(t, null, 2));
    return;
  }

  if (opts.command === 'cancel') {
    if (!opts.slug) {
      console.error('  Error: cancel requires <slug>');
      process.exitCode = 1;
      return;
    }
    if (opts.rest.length || (opts.expectedStatus !== undefined && opts.expectedStatus !== 'pending')) {
      console.error('  Error: cancel supports only --expected-status pending');
      process.exitCode = 1;
      return;
    }
    const result = await cancelTask(queueDir, opts.slug, { expectedStatus: opts.expectedStatus, reason: 'Task cancelled by task cancel' });
    if (!result.success) {
      console.error(`  ${result.error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`  Cancelled: ${opts.slug}`);
    return;
  }

  if (opts.command === 'priority') {
    if (!opts.slug || opts.priority === undefined) {
      console.error('  Error: priority requires <slug> <value> (high | normal | low | absolute | 0-100)');
      process.exitCode = 1;
      return;
    }
    const result = await setTaskPriority(queueDir, opts.slug, opts.priority);
    if (!result.success) {
      console.error(`  ${result.error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`  Priority ${result.task.priority}: ${opts.slug}`);
    return;
  }

  if (opts.command === 'retry') {
    if (Boolean(opts.slug) === Boolean(opts.failed)) {
      console.error('  Error: retry takes <slug> or --failed');
      process.exitCode = 1;
      return;
    }
    const limit = opts.limit === undefined ? RETRY_BATCH : opts.limit;
    if (!Number.isInteger(limit) || limit < 1) {
      console.error('  Error: --limit must be a positive whole number');
      process.exitCode = 1;
      return;
    }
    const slugs = opts.slug ? [opts.slug] : listTasks(queueDir, { status: 'failed' })
      .filter(t => !opts.executor || t.executor === opts.executor || t.category === opts.executor)
      .sort((a, b) => String(a.updated_at || a.created_at || '').localeCompare(String(b.updated_at || b.created_at || '')))
      .slice(0, limit).map(t => t.slug);
    let failures = 0;
    for (const slug of slugs) {
      const result = await retryTask(queueDir, slug);
      if (result.success) console.log(`  Requeued: ${slug}`);
      else { failures++; console.error(`  ${result.error}`); }
    }
    if (!slugs.length) console.log('  No failed tasks to retry.');
    if (opts.failed) {
      const left = listTasks(queueDir, { status: 'failed' }).filter(t => !opts.executor || t.executor === opts.executor || t.category === opts.executor).length;
      if (left) console.log(`  ${left} failed task(s) left; run again for the next batch.`);
    }
    if (failures) process.exitCode = 1;
    return;
  }

  if (opts.command === 'add') {
    if (!opts.intent && !opts.body) {
      console.error('  Error: add requires "<intent>"');
      process.exitCode = 1;
      return;
    }

    let payload = {};
    if (opts.payload) {
      try {
        payload = JSON.parse(opts.payload);
      } catch (err) {
        console.error(`  Invalid --payload JSON: ${err.message}`);
        process.exitCode = 1;
        return;
      }
    }

    const capabilities = String(opts.cap)
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);

    // vault:write convenience when landing to inbox
    if (opts.land === 'inbox' && !capabilities.includes('vault:write') && opts.kind === 'custom') {
      // keep default read-only unless user asked vault:write — intentional
    }

    try {
      const task = addTask(
        {
          intent: opts.intent,
          body: opts.body || opts.intent,
          kind: opts.kind,
          executor: opts.executor,
          priority: opts.priority,
          capabilities,
          payload,
          slug: opts.slug || undefined,
          origin: { agent: opts.agent, created_by: opts.agent },
          result: { land: opts.land },
          system: opts.kind === 'system',
        },
        queueDir,
      );
      console.log(`\n  ✅ Enqueued: ${task.slug}`);
      console.log(`     queue: ${path.relative(process.cwd(), queueDir) || queueDir}`);
      console.log(`     kind=${task.kind} priority=${task.priority} caps=${task.capabilities.join(',')}`);
      console.log(`     Run daemon: npx total-recall daemon start\n`);
    } catch (err) {
      console.error(`  Error: ${err.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.error(`  Unknown task command: ${opts.command}`);
  printHelp();
  process.exitCode = 1;
}
