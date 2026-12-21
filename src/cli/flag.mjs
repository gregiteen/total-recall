/**
 * total-recall flag "<problem>" [--fix "<how>"] [--json]
 *
 * Hand a problem found mid-task to the lesson reviewer's fix queue instead of derailing the
 * task (LESSON-FIX-04). The daemon dispatches it through Metaharness in this repository, where the
 * fix reads the project docs and commits, pushes and publishes through the repo's protocol.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { queueFix } from '../core/post-mortem.mjs';
import { resolveQueueDir } from '../core/task-envelope.mjs';
import { globalBrainDirFor } from '../core/brain-registry.mjs';
import { configuredDaemonPlacement } from '../core/startup-health.mjs';
import { loadPluginModule } from '../core/plugin-runtime.mjs';

const USAGE = `Usage: total-recall flag "<problem>" [--fix "<how>"] [--json]
  Queue a fix for a problem you found but are not fixing in this task. It runs in this repository
  through Metaharness, which records it in the project docs and lands it through the repo's protocol.`;

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

async function defaultForwardRemote({ ip, problem, fix, cwd }) {
  const mesh = await loadPluginModule('mesh', 'mesh', { activeRequired: true });
  const parts = ['total-recall', 'flag', '--json', shellQuote(problem)];
  if (fix) parts.push('--fix', shellQuote(fix));
  parts.push('--cwd', shellQuote(cwd));
  const res = await mesh.execMeshCommand(ip, parts.join(' '), { timeoutMs: 15_000 });
  if (!res?.success || res.exitCode !== 0) {
    throw new Error(res?.stderr || res?.error || `exit ${res?.exitCode ?? 'unknown'}`);
  }
  const line = String(res.stdout || '').trim().split('\n').reverse().find((l) => l.trim().startsWith('{'));
  if (!line) throw new Error('Remote flag returned no JSON result');
  return JSON.parse(line);
}

export function repositoryRoot(cwd = process.cwd(), run = spawnSync) {
  const top = run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return top.status === 0 && top.stdout.trim() ? top.stdout.trim() : path.resolve(cwd);
}

export function parseFlag(args) {
  const out = { problem: '', fix: '', cwd: '', json: args.includes('--json') };
  const words = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fix') { out.fix = args[++i] || ''; continue; }
    if (args[i] === '--cwd') { out.cwd = args[++i] || ''; continue; }
    if (args[i] === '--json') continue;
    words.push(args[i]);
  }
  out.problem = words.join(' ').trim();
  return out;
}

export default async function flag(args = [], options = {}) {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return; }
  const { problem, fix, cwd: cwdArg, json } = parseFlag(args);
  if (!problem) { console.error(USAGE); process.exitCode = 1; return; }
  const cwd = options.cwd ?? (cwdArg || repositoryRoot());
  const brainDir = options.brainDir ?? globalBrainDirFor();
  const explicitQueue = Object.hasOwn(options, 'queueDir');
  const queueDir = options.queueDir ?? resolveQueueDir(brainDir);

  if (!explicitQueue || typeof options.forwardRemote === 'function') {
    const placementFn = options.getPlacement ?? configuredDaemonPlacement;
    const forwardFn = options.forwardRemote ?? defaultForwardRemote;
    try {
      const placement = await placementFn(brainDir, { cwd });
      if (placement?.mode === 'remote' && placement.ip) {
        const remote = await forwardFn({ ip: placement.ip, port: placement.port, problem, fix, cwd });
        if (remote?.ok) {
          const payload = { ...remote, forwarded: true, node: placement.ip };
          if (json) { console.log(JSON.stringify(payload)); return; }
          console.log(remote.slug ? `  ✓ Flagged on ${placement.ip} for a fix in ${cwd} (${remote.slug}). Keep going with your task.` : `  ✓ Already queued on ${placement.ip} for ${cwd}. Keep going with your task.`);
          return;
        }
      }
    } catch (error) {
      if (!json) console.warn(`  ! Could not forward flag to cloud daemon (${error.message}); queueing locally.`);
    }
  }

  const slug = queueFix(queueDir, { problem, evidence: `Flagged by an agent: ${problem}`, fix, cwd, sourceSession: `flag:${new Date().toISOString()}` });
  if (json) { console.log(JSON.stringify({ ok: true, queued: Boolean(slug), slug, cwd, forwarded: false })); return; }
  console.log(slug ? `  ✓ Flagged for a fix in ${cwd} (${slug}). Keep going with your task.` : `  ✓ Already queued for ${cwd}. Keep going with your task.`);
}
