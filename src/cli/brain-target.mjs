/**
 * `--brain <name|path>` for the commands that write memory: remember, edit and
 * forget.
 *
 * Those commands already know how to act on "the project brain of the working
 * directory" and on the global brain: validation, duplicate guard, event log,
 * project attribution and compile all follow from that. So a write to a named
 * brain runs the same command from that brain's repository, one brain at a
 * time. There is no second write path, and nothing is copied between brains:
 * each one receives its own validated write of what the caller typed.
 */
import fs from 'node:fs';
import { getBothBrains, getGlobalBrainDir } from './agent-dir.mjs';

/** Split `--brain <value>` pairs out of an argument list. */
export function takeBrainFlags(args) {
  const named = [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--brain') { rest.push(args[i]); continue; }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error('--brain needs a brain name or path. Run `total-recall brain list` to see them.');
    named.push(value);
  }
  return { named, rest };
}

const real = (dir) => { try { return fs.realpathSync(dir); } catch { return null; } };

/**
 * Run a memory-writing command in every brain named with `--brain`, or
 * unchanged when none is named.
 *
 * @param {string[]} args - The command's arguments.
 * @param {(args: string[]) => Promise<unknown>} run - The command itself.
 */
export async function withTargetBrains(args, run) {
  if (!args.includes('--brain') || args.includes('--help') || args.includes('-h')) return run(args);
  const fail = (message) => { console.error(`  ❌ ${message}`); process.exit(1); };
  let targets, rest;
  try {
    const taken = takeBrainFlags(args);
    rest = taken.rest;
    if (rest.includes('--global') || rest.includes('--project')) {
      throw new Error('Use --brain on its own. For the global brain: --brain global.');
    }
    if (process.env.AGENT_DIR || process.env._TR_TEST_AGENT_DIR) {
      throw new Error('--brain is not available while AGENT_DIR pins the brain.');
    }
    const { resolveWriteBrains } = await import('../core/brain-selection.mjs');
    targets = resolveWriteBrains(taken.named, { globalBrainDir: getGlobalBrainDir(), project: getBothBrains().project });
  } catch (err) {
    return fail(err.message);
  }

  const start = process.cwd();
  const done = [];
  process.on('exit', (code) => {
    if (code && done.length && done.length < targets.length) console.error(`  Already written before the failure: ${done.join(', ')}`);
  });
  try {
    for (const target of targets) {
      if (target.cwd) {
        process.chdir(target.cwd);
        const found = getBothBrains().project;
        if (!found || real(found.brainDir) !== real(target.brainDir)) {
          fail(`${target.cwd} does not resolve to the ${target.name} brain (${target.brainDir}); nothing was written there.`);
        }
      }
      console.log(`  🧠 ${target.name} brain: ${target.brainDir}`);
      await run([...rest, target.layer === 'global' ? '--global' : '--project']);
      if (process.exitCode) return;
      done.push(target.name);
    }
  } finally {
    process.chdir(start);
  }
}
