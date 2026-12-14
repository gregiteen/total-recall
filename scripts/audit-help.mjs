#!/usr/bin/env node
/**
 * Checks that `--help` does no work, on macOS, in a sandbox that denies network, file writes and
 * other programs. The sandbox matters: a command that ignores the flag does its real work, and
 * these include commands that send messages and spend money.
 *
 * Core answers for most plugins from their manifests. This proves that holds, that every plugin
 * marked `cli.answers_help` really answers from each of its commands, and that built-in commands do.
 *
 * Usage: node scripts/audit-help.mjs [--builtins | --bundled] [--json]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_COMMANDS } from '../src/core/cli-commands.mjs';
import { DEFAULT_PLUGIN_IDS } from '../src/core/default-plugins.mjs';
import { discoverPlugins } from '../src/core/plugin-loader.mjs';
import { exitAfterFlush } from '../src/core/stdio-flush.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(repo, 'bin', 'total-recall.mjs');
const args = process.argv.slice(2);
const bundled = args.includes('--bundled');
const builtins = args.includes('--builtins');
const sandbox = '/usr/bin/sandbox-exec';

function probe(argv, profile, env) {
  return new Promise((resolve) => {
    const child = spawn(sandbox, ['-f', profile, process.execPath, BIN, ...argv, '--help'], {
      cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    const take = (chunk) => { if (out.length < 20000) out += chunk; };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: 'timeout', out }); }, 15000);
    child.once('error', (error) => { clearTimeout(timer); resolve({ code: 'spawn-error', out: error.message }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

const printedHelp = ({ code, out }) => {
  const text = out.split('\n').filter((line) => !line.startsWith('{"timestamp"')).join('\n').trim().slice(0, 1200);
  return { help: code === 0 && /\busage\b|^commands:|\boptions:|^\s*(npx\s+)?total-recall\s+[\w-]/im.test(text), first: text.split('\n').find(Boolean)?.slice(0, 100) || '' };
};

async function runAll(jobs, profile, env, workers = 2) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index];
      results[index] = { ...job, ...printedHelp(await probe(job.argv, profile, env)) };
    }
  }));
  return results;
}

function collectJobs() {
  const jobs = [];
  if (!builtins) {
    const plugins = discoverPlugins(repo).filter((plugin) => plugin.valid && plugin.manifest.cli?.handler);
    if (bundled) {
      const missing = DEFAULT_PLUGIN_IDS.filter((id) => !plugins.some((plugin) => plugin.id === id));
      if (missing.length) throw new Error(`Bundled CLI defaults missing or invalid: ${missing.join(', ')}`);
    }
    for (const plugin of plugins) {
      const { command, subcommands, answers_help } = plugin.manifest.cli;
      jobs.push({ plugin: plugin.id, verified: answers_help === true, argv: [command] });
      for (const sub of subcommands || []) jobs.push({ plugin: plugin.id, verified: answers_help === true, argv: [command, sub.name] });
    }
  }
  // The help command accepts search input and is covered by its own tests.
  for (const name of Object.keys(CLI_COMMANDS)) if (name !== 'help') jobs.push({ builtin: name, argv: [name] });
  return jobs;
}

async function audit() {
  if (builtins && bundled) throw new Error('Choose either --builtins or --bundled');
  if (process.platform !== 'darwin' || !fs.existsSync(sandbox)) {
    const reason = 'the help audit requires sandbox-exec on macOS';
    if (bundled) throw new Error(reason);
    console.log(`Skipped: ${reason}.`);
    return 0;
  }

  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-help-audit-')));
  try {
    const profile = path.join(work, 'deny.sb');
    const env = bundled ? {
      HOME: work,
      AGENT_DIR: path.join(work, '.agent'),
      TR_RUNTIME_PLUGINS_DIR: path.join(work, 'plugins'),
      TMPDIR: work,
    } : { ...process.env, TMPDIR: work };
    // Parent discovery and child invocations must see the same empty plugin store.
    if (bundled) process.env.TR_RUNTIME_PLUGINS_DIR = env.TR_RUNTIME_PLUGINS_DIR;
    const execs = bundled ? [process.execPath] : [process.execPath, '/usr/bin/security'];
    const allowedExecutables = execs.map((file) => `(literal ${JSON.stringify(file)})`).join(' ');
    const scratchWrites = bundled ? '' : ` (subpath ${JSON.stringify(work)})`;
    fs.writeFileSync(profile, `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (regex #"^/dev/")${scratchWrites})
(deny process-exec)
(allow process-exec ${allowedExecutables})
`);
    const results = await runAll(collectJobs(), profile, env);
    const failing = results.filter((row) => !row.help);
    if (args.includes('--json')) console.log(JSON.stringify({ ok: failing.length === 0, checked: results.length, failing, results }, null, 2));
    else {
      console.log(`Checked ${results.length} commands: ${results.length - failing.length} printed help.`);
      for (const row of failing) console.log(`✖ ${row.argv.join(' ')} (exit status unclear or work attempted): ${row.first}`);
    }
    return failing.length ? 1 : 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

try {
  await exitAfterFlush(await audit());
} catch (error) {
  if (args.includes('--json')) console.log(JSON.stringify({ ok: false, checked: 0, error: error.message }));
  else console.error(error.message);
  await exitAfterFlush(1);
}
