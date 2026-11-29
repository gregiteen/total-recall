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

const USAGE = `Usage: total-recall flag "<problem>" [--fix "<how>"] [--json]
  Queue a fix for a problem you found but are not fixing in this task. It runs in this repository
  through Metaharness, which records it in the project docs and lands it through the repo's protocol.`;

export function repositoryRoot(cwd = process.cwd(), run = spawnSync) {
  const top = run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  return top.status === 0 && top.stdout.trim() ? top.stdout.trim() : path.resolve(cwd);
}

export function parseFlag(args) {
  const out = { problem: '', fix: '', json: args.includes('--json') };
  const words = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--fix') { out.fix = args[++i] || ''; continue; }
    if (args[i] === '--json') continue;
    words.push(args[i]);
  }
  out.problem = words.join(' ').trim();
  return out;
}

export default async function flag(args = [], { queueDir = resolveQueueDir(globalBrainDirFor()), cwd = repositoryRoot() } = {}) {
  if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); return; }
  const { problem, fix, json } = parseFlag(args);
  if (!problem) { console.error(USAGE); process.exitCode = 1; return; }
  const slug = queueFix(queueDir, { problem, evidence: `Flagged by an agent: ${problem}`, fix, cwd, sourceSession: `flag:${new Date().toISOString()}` });
  if (json) { console.log(JSON.stringify({ ok: true, queued: Boolean(slug), slug, cwd })); return; }
  console.log(slug ? `  ✓ Flagged for a fix in ${cwd} (${slug}). Keep going with your task.` : `  ✓ Already queued for ${cwd}. Keep going with your task.`);
}
