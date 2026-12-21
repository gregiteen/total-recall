/**
 * Keep each harness on this machine current, with the harness's own update command.
 *
 * Nothing updated a harness before this: the upstream report compared versions for three of
 * them and changed nothing, and it reported Hermes as current because it had no way to ask.
 * A Hermes install sat a release behind until a person noticed.
 *
 * Every command here was read from the installed binary's own `--help` on 2026-11-16, never
 * guessed. A harness owns what an update does to its own services: `hermes update` drains and
 * restarts its gateway itself. DSH uses a custom build. No verified custom installer is configured, so
 * never replace it with the stock package.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findBinary, runProcess, harnessEnvironment, probeInstalledVersion, HARNESS_VERSION_TIMEOUT_MS } from './worker.mjs';

export const HARNESS_UPDATERS = Object.freeze({
  claude: { binary: 'claude', update: ['update'] },
  codex: { binary: 'codex', update: ['update'] },
  agy: { binary: 'agy', update: ['update'] },
  grok: { binary: 'grok', update: ['update'] },
  cursor: { binary: 'cursor-agent', update: ['update'] },
  // Hermes restarts its gateway on every update run, so it is asked first whether one is waiting.
  hermes: { binary: 'hermes', check: ['update', '--check'], pending: /Run `hermes update`/, update: ['update', '--yes'] },
  // These three rewrite the files a running copy has loaded, so they wait until none is running.
  pi: { binary: 'pi', update: ['update', '--self'], idleOnly: true },
  cline: { binary: 'cline', update: ['update'], idleOnly: true },
  openclaw: { binary: 'openclaw', update: ['update', '--yes'], idleOnly: true },
  // DSH is published to npm as @deepseek-ai/dsh and installed globally, so its own package
  // manages updates like the other npm-based harnesses. Only a global npm install is moved:
  // anything else (a local checkout, a pinned runtime) reports unsupported and is left alone.
  dsh: { binary: 'dsh', npm: '@deepseek-ai/dsh' },
  goose: { binary: 'goose', update: ['update'], standalone: true, idleOnly: true },
  aider: { binary: 'aider', uv: 'aider-chat', idleOnly: true },
  openhands: { binary: 'openhands', uv: 'openhands', idleOnly: true },
  muse: { binary: 'muse', owner: 'The Muse Code launcher checks for updates on normal launches.' },
  ollama: { binary: 'ollama', owner: 'The Ollama app or its installer owns updates for this CLI.' },
});

/** Under the ten minutes a plugin task may run, so the report is written before the runner stops it. */
export const UPDATE_BUDGET_MS = 9 * 60_000;
const CHECK_TIMEOUT_MS = 60_000;
const MAX_FLEET_HARNESS_MS = 120_000;

const firstLine = (text) => String(text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || null;
const tail = (result) => `${result.reason ? `${result.reason}: ` : ''}${String(result.stderr || result.stdout || '').trim().slice(-400)}`.trim() || `exit ${result.exitCode}`;
const failedRun = (result) => Boolean(result.reason) || result.exitCode !== 0;
/**
 * What identifies the installed build in a version line: its version numbers and commit ids.
 * The words around them can change without a new build: after its first run here, Grok's updater
 * added "[stable]" to the same version, which read as an update when whole lines were compared.
 */
export const buildOf = (line) => (String(line || '').match(/\b\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?\b|\b[0-9a-f]{7,40}\b/g) || [String(line || '')]).join(' ');
const real = (file) => { try { return fs.realpathSync(file); } catch { return file; } };

/** Order two versions. A release sorts after its own pre-releases; pre-release parts compare in turn. */
export function compareVersions(a, b) {
  const parse = (value) => {
    const match = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(value || ''));
    return match ? { core: match.slice(1, 4).map(Number), pre: match[4] ? match[4].split('.') : null } : null;
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i] < right.core[i] ? -1 : 1;
  if (!left.pre || !right.pre) return left.pre ? -1 : right.pre ? 1 : 0;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const numeric = /^\d+$/.test(x) && /^\d+$/.test(y);
    return (numeric ? Number(x) < Number(y) : x < y) ? -1 : 1;
  }
  return 0;
}

/** The npm prefix a global package is installed under, from its binary: `<prefix>/lib/node_modules/<package>/…`. */
export function npmPrefixOf(binary, name) {
  const parts = real(binary).split(path.sep);
  const tree = parts.lastIndexOf('node_modules');
  const expected = name.split('/');
  if (tree < 1 || parts[tree - 1] !== 'lib' || expected.some((part, i) => parts[tree + 1 + i] !== part)) return null;
  return { prefix: parts.slice(0, tree - 1).join(path.sep) || path.sep, packageDir: parts.slice(0, tree + 1 + expected.length).join(path.sep) };
}

/** Command lines of every other process on this machine, for telling whether a harness is in use. */
async function otherCommandLines(run) {
  const listed = await run('ps', ['-axo', 'pid=,command='], { timeoutMs: 15_000, env: harnessEnvironment() });
  if (failedRun(listed)) throw new Error(`could not list processes: ${tail(listed)}`);
  return listed.stdout.split('\n').map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .filter((match) => Number(match[1]) !== process.pid && Number(match[1]) !== process.ppid).map((match) => match[2]);
}

/** A running copy of this harness: a process started from its binary, or from the files behind it. */
function runningCopy(lines, binary, directories = [], entrypoints = []) {
  const files = [...new Set([binary, real(binary)])];
  return lines.some((line) => files.some((file) => ` ${line} `.includes(` ${file} `))
    || entrypoints.includes(path.basename(line.trim().split(/\s+/, 1)[0]))
    || directories.some((directory) => line.includes(`${directory}${path.sep}`)));
}

async function reinstallGate(id) {
  const { get, install } = await import('./gate-adapters/index.mjs');
  if (!get(id)) return false;
  await install(id);
}

/**
 * Update every listed harness that is installed, one at a time. A harness that fails is
 * reported and the rest still run. Never throws.
 * @param {{ only?: string, dryRun?: boolean, env?: object, run?: Function, find?: Function, gates?: Function, processes?: Function, now?: () => number, budgetMs?: number }} [options]
 */
export async function updateHarnesses({ only = null, dryRun = false, env = process.env, run = runProcess, find = findBinary,
  gates = reinstallGate, processes = () => otherCommandLines(run),
  now = Date.now, budgetMs = UPDATE_BUDGET_MS } = {}) {
  if (only && !Object.hasOwn(HARNESS_UPDATERS, only)) {
    return { ok: false, rows: [{ harness: only, status: 'unsupported', detail: 'No update command is recorded for this harness, so it is not updated here.' }] };
  }
  const started = now();
  const rows = [];
  const commandEnv = harnessEnvironment(env);
  const home = commandEnv.HOME || commandEnv.USERPROFILE || os.homedir();
  const plan = Object.entries(HARNESS_UPDATERS).filter(([harness]) => !only || harness === only);
  for (const [index, [harness, spec]] of plan.entries()) {
    const row = { harness };
    rows.push(row);
    try {
      const binary = find(spec.binary, env);
      if (!binary) { row.status = 'not-present'; continue; }
      const begin = now();
      const reserved = (plan.length - index - 1) * HARNESS_VERSION_TIMEOUT_MS;
      const left = budgetMs - (begin - started) - reserved;
      if (left < HARNESS_VERSION_TIMEOUT_MS) { row.status = 'not-run'; row.detail = 'The time allowed for one run was used up by the harnesses before this one.'; continue; }
      const deadline = begin + (only ? left : Math.min(left, MAX_FLEET_HARNESS_MS));
      const options = (limit) => {
        const timeoutMs = Math.min(limit, deadline - now());
        if (timeoutMs < 1) throw new Error('The harness maintenance deadline expired.');
        return { cwd: home, env: commandEnv, timeoutMs };
      };
      // A runtime pinned in a versioned folder belongs to whatever installed it there.
      if (real(binary).split(path.sep).includes('tr-harness-runtimes')) {
        row.status = 'managed';
        row.detail = 'Installed as a pinned runtime, which its installer moves. An update from inside it would leave the pin wrong.';
        continue;
      }
      if (spec.noVersionProbe) {
        row.status = 'failed';
        row.detail = spec.owner;
        continue;
      }
      const version = async ({ noCache = false } = {}) => {
        const { timeoutMs } = options(HARNESS_VERSION_TIMEOUT_MS);
        const result = await probeInstalledVersion(harness, binary, { run, env, timeoutMs, now, noCache });
        if (result.failure) throw new Error(`Could not verify the installed harness version (${result.failure}).`);
        return result.line;
      };
      row.before = await version();
      if (spec.owner || (spec.standalone && real(binary) !== path.join(real(home), '.local/bin', spec.binary))) {
        row.status = 'managed';
        row.detail = spec.owner || 'The Goose installer or package manager owns this installation outside the standalone CLI location.';
        continue;
      }

      let command = spec.update ? [binary, spec.update] : null;
      let packageDir = null;
      let uvEnv;
      if (spec.uv) {
        packageDir = path.dirname(path.dirname(real(binary)));
        if (path.basename(packageDir) !== spec.uv || !fs.existsSync(path.join(packageDir, 'uv-receipt.toml'))) {
          row.status = 'managed';
          row.detail = `No uv receipt for ${spec.uv} owns this executable. Its installer owns updates.`;
          continue;
        }
        const uv = find('uv', env);
        if (!uv) throw new Error('The uv tool owner is unavailable.');
        uvEnv = { ...commandEnv };
        for (const key of ['UV_TOOL_DIR', 'UV_TOOL_BIN_DIR']) {
          if (env[key]) uvEnv[key] = env[key];
        }
        const roots = await run(uv, ['tool', 'dir'], { ...options(CHECK_TIMEOUT_MS), env: uvEnv });
        const toolDir = firstLine(roots.stdout);
        if (failedRun(roots) || !toolDir || real(toolDir) !== path.dirname(packageDir)) {
          throw new Error(`uv could not verify the tool directory for ${spec.uv}.`);
        }
        command = [uv, ['tool', 'upgrade', spec.uv]];
      }
      if (spec.npm) {
        const installed = npmPrefixOf(binary, spec.npm);
        if (!installed) { row.status = 'unsupported'; row.detail = `Not an npm global install of ${spec.npm}, so npm is not used to move it.`; continue; }
        packageDir = installed.packageDir;
        const npm = find('npm', env);
        if (!npm) { row.status = 'failed'; row.detail = 'npm is not on PATH.'; continue; }
        const asked = await run(npm, ['view', spec.npm, 'dist-tags.latest'], options(CHECK_TIMEOUT_MS));
        if (failedRun(asked)) { row.status = 'failed'; row.detail = `check: ${tail(asked)}`; continue; }
        const latest = firstLine(asked.stdout);
        const order = compareVersions(row.before, latest);
        if (order === null) { row.status = 'failed'; row.detail = `check: could not compare ${row.before} with ${latest}.`; continue; }
        // Only forward: a `latest` tag behind the installed pre-release must never downgrade it.
        if (order >= 0) { row.status = 'current'; continue; }
        row.pending = latest;
        command = [npm, ['install', '-g', '--prefix', installed.prefix, `${spec.npm}@${latest}`]];
      }
      if (spec.check) {
        const checked = await run(binary, spec.check, options(CHECK_TIMEOUT_MS));
        if (failedRun(checked)) { row.status = 'failed'; row.detail = `check: ${tail(checked)}`; continue; }
        if (!spec.pending.test(`${checked.stdout}\n${checked.stderr}`)) { row.status = 'current'; continue; }
        row.pending = firstLine(String(checked.stdout).split(/\r?\n/).filter((line) => /available/i.test(line)).join('\n'));
      }
      if (spec.idleOnly) {
        const entrypoints = spec.uv || spec.standalone ? [spec.binary] : [];
        if (harness === 'openhands') entrypoints.push('openhands-acp');
        const busy = runningCopy(await processes(), binary, packageDir ? [packageDir] : [], entrypoints);
        if (busy) { row.status = 'busy'; row.detail = 'In use, so it was left alone. The next run tries again.'; continue; }
      }
      if (dryRun) { row.status = row.pending ? 'would-update' : 'would-run'; continue; }
      const updateMs = deadline - now() - HARNESS_VERSION_TIMEOUT_MS;
      if (updateMs < 1) throw new Error('The harness deadline leaves no time for an update and version verification.');
      const updated = await run(command[0], command[1], { ...options(updateMs), ...(uvEnv ? { env: uvEnv } : {}) });
      if (failedRun(updated)) {
        row.status = 'failed'; row.detail = tail(updated);
        row.after = await version({ noCache: true }).catch(() => null);
        continue;
      }
      row.after = await version({ noCache: true });
      row.status = buildOf(row.after) !== buildOf(row.before) ? 'updated' : 'current';
      if (row.status === 'updated') {
        // A new release can rewrite the file its hooks live in, so the gate is put back at once.
        try { if (await gates(harness) !== false) row.gate = 'reinstalled'; }
        catch (error) { row.gate = `not reinstalled: ${error.message}`; row.status = 'failed'; row.detail = 'Updated, but the Total Recall gate could not be put back.'; }
      }
    } catch (error) {
      row.status = 'failed';
      row.detail = error.message;
    }
  }
  return { ok: rows.every((row) => !['failed', 'not-run'].includes(row.status)), rows };
}
