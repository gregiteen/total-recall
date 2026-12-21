/**
 * `total-recall code-quality <verb>` for the repository you run it from.
 *
 *   report [view] [arg]      read the latest gate report; never starts a check
 *   run --tier fast|full    run the configured gates once
 *   snapshot --node <name>   put the exact source under test on the test node (git file list only)
 *   ensure [--all]           set up gates where there are none; never overwrites a list
 *   coverage [--json]        which registered repositories have gates, and how old their reports are
 *   status [--json]          this node's quality status and optional private findings
 *   gate-status --json       one-line check that `startup check` runs
 *   plugin-check [--json]    validate the plugin in this repository; exits 1 on a problem
 *   gate list|add|remove     edit the repo's gate list
 *   config get|set|…, detect [--apply], init
 *                            the rest of the repo-layer config verbs
 *
 * Config verbs are Total Recall's own `skill config code-quality …`: every
 * write is validated against core/config.schema.json and recorded in the
 * repo's project vault. Gates run once, in the background, through the
 * `code-quality-check` command or core/check.mjs.
 */
import fs from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CORE_DIR, findSkillDir, runCore } from './commands/run-core.mjs';
import { printCachedReport, wantsStructuredReport } from './core/report-data.mjs';
import { ensureGates, NEEDS_ATTENTION } from './core/ensure.mjs';
import { fleetCoverage, gateStatus, repoCoverage } from './core/coverage.mjs';
import { fleetStatus } from './core/fleet-status.mjs';
import { gateRunStore, globalFleetStores } from './core/fleet-io.mjs';
import { currentFleet, sampleNode, watchFleet } from './core/fleet-observations.mjs';
import { repairCase, watchRepairs } from './core/fleet-repair.mjs';
import { registeredProjects, DEFAULT_ACTIVE_DAYS } from './core/fleet.mjs';
import { checkPlugin, formatPluginCheck } from './core/plugin-check.mjs';
import { normalizeTier } from './core/tier.mjs';

/**
 * Start this same CLI command detached so a long test or gate run does not block the agent.
 * Prints { ok, pid, report } (the log path) and returns immediately; the caller keeps working.
 */
function runInBackground(argv, { json = false } = {}) {
  const self = path.resolve(process.argv[1]);
  const isPluginChild = path.basename(self) === 'plugin-runner-child.mjs';
  const trBin = process.env.TR_PACKAGE_ROOT
    ? path.join(process.env.TR_PACKAGE_ROOT, 'bin', 'total-recall.mjs')
    : null;
  const target = (isPluginChild && trBin && fs.existsSync(trBin))
    ? [trBin, 'code-quality', ...argv]
    : [self, ...argv];
  const dir = path.join(process.cwd(), '.agent', 'skills', 'code-quality', 'reports');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const report = path.join(dir, 'background-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.log');
  const fd = fs.openSync(report, 'wx', 0o600);
  const child = spawn(process.execPath, target, { detached: true, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  child.unref();
  const status = { ok: true, pid: child.pid, report };
  if (json) console.log(JSON.stringify(status));
  else console.log('Started in background (pid ' + child.pid + '); log: ' + report + '. Continue working; check the log or total-recall code-quality report for the result.');
  return status;
}

const SHORTHAND = new Set(['get', 'set', 'unset', 'validate', 'schema', 'rebuild', 'import', 'check']);

// The Total Recall install running this plugin: the bin on the command line,
// or the package root the plugin runner passes to dashboard runs.
function skillConfigModule() {
  const roots = [];
  try {
    const bin = fs.realpathSync(process.argv[1]);
    if (path.basename(bin) === 'total-recall.mjs') roots.push(path.dirname(path.dirname(bin)));
  } catch { /* not started from the bin */ }
  if (process.env.TR_PACKAGE_ROOT) roots.push(process.env.TR_PACKAGE_ROOT);
  for (const root of roots) {
    const candidate = path.join(root, 'src', 'cli', 'skill-config.mjs');
    if (fs.existsSync(candidate)) return pathToFileURL(candidate).href;
  }
  return null;
}

const RUN_USAGE = 'Usage: total-recall code-quality run [--tier fast|full] [--repo <path>] [--no-global-lock] [--backend cloudroom --node <mesh-node> --image sha256:<digest> --include-path <path>... [--exclude-path <path>...] [--committed]] | [--route auto|mesh|cloudroom|local [--node <mesh-node>] [--image sha256:<digest>] [--include-path <path>]... [--exclude-path <path>]... [--wait <seconds>]] [--json]';

const EARLY_HELP = new Map([
  ['cloudroom-check', 'cloudroom-check [--json]'],
  ['cloudroom-prepare', 'cloudroom-prepare --node <mesh-node> --image sha256:<base-image> [--repo <path>] [--json]'],
  ['snapshot', 'snapshot (--node <name> | --host <user@host>) [--port N] [--identity <file>] [--name <dir>] [--install] [--source-only] [--omit-env] [--include-path <path>]... [--exclude-path <path>]... [--dry-run] [--json]'],
  ['gate-status', 'gate-status [--json]'],
  ['config', 'config get|set|unset|validate|rebuild|import|check|schema [arguments] [--json]\n  get [path], set <path> <value>, unset <path>'],
  ['gate', 'gate list|add|remove [arguments] [--json]'],
  ['detect', 'detect [--apply] [--force] [--json]'],
  ['init', 'init [--yes] [--force] [--json]'],
]);

/** Value after a flag, or undefined. */
const valueOf = (args, flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const valuesOf = (args, flag) => args.flatMap((arg, i) => (arg === flag && args[i + 1] ? [args[i + 1]] : []));

/** The project root the caller works in: the nearest repository that carries gate state. */
function currentRepo() {
  return path.resolve(findSkillDir(), '..', '..', '..');
}

/** `ensure [--repo <path>]… | --all [--active-days N] [--dry-run] [--json]` */
async function ensureVerb(args) {
  const dryRun = args.includes('--dry-run');
  const json = args.includes('--json');
  const days = Number(valueOf(args, '--active-days') ?? DEFAULT_ACTIVE_DAYS);
  if (!Number.isInteger(days) || days < 0) throw Object.assign(new Error('--active-days must be a whole number'), { exitCode: 2 });
  const repos = valuesOf(args, '--repo').map((repo) => path.resolve(repo));
  const skipped = [];
  if (args.includes('--all')) {
    for (const project of await registeredProjects({ activeDays: days })) {
      if (project.active) repos.push(project.path);
      else skipped.push({ repo: project.path, reason: project.worktree ? 'worktree' : !project.exists ? 'missing path' : !project.git ? 'no git history' : `no commit for ${project.idleDays} days` });
    }
  }
  if (!repos.length) repos.push(currentRepo());
  const results = [];
  for (const repo of [...new Set(repos)]) results.push(await ensureGates(repo, { dryRun }));
  const failed = results.filter((r) => NEEDS_ATTENTION.has(r.state));
  if (json) console.log(JSON.stringify({ ok: failed.length === 0, dryRun, results, skipped }, null, 2));
  else {
    for (const r of results) console.log(`${r.action === 'none' ? r.state.padEnd(13) : r.action.padEnd(13)} ${r.repo}${r.gates.length ? `  [${r.gates.join(', ')}]` : ''}${r.error ? `\n              ${r.error}` : ''}`);
    if (skipped.length) console.log(`\nSkipped ${skipped.length} inactive: ${skipped.map((s) => path.basename(s.repo)).join(', ')}`);
  }
  if (failed.length) process.exitCode = 1;
}

/** `coverage [--active-days N] [--json]` */
async function coverageVerb(args) {
  const days = Number(valueOf(args, '--active-days') ?? DEFAULT_ACTIVE_DAYS);
  const view = args.includes('--all') || !args.includes('--here')
    ? await fleetCoverage({ activeDays: days })
    : { projects: [await repoCoverage(currentRepo())] };
  if (args.includes('--json')) { console.log(JSON.stringify(view, null, 2)); return; }
  for (const p of view.projects) {
    const mark = p.covered ? 'ok  ' : p.active === false ? 'idle' : 'MISS';
    console.log(`${mark} ${(p.name || p.path || p.repo || '').padEnd(30)} ${String(p.state).padEnd(12)} gates=${p.gates?.length ?? 0} report=${p.report ? `${p.report.status}${p.report.ageDays === null ? '' : ` ${p.report.ageDays}d`}` : '-'}`);
  }
  if (view.total !== undefined) console.log(`\n${view.active} active of ${view.total}; ${view.uncovered} without gates, active without gates: ${view.uncoveredActive.length ? view.uncoveredActive.join(', ') : 'none'}`);
}

function fail(message, exitCode) {
  console.error(message);
  process.exitCode = exitCode;
}

export async function run(argv = []) {
  const args = argv.slice(3);
  const [verb, ...rest] = args;

  if (!verb || verb === 'help' || verb === '--help' || verb === '-h') {
    const { cli } = JSON.parse(fs.readFileSync(new URL('./plugin.json', import.meta.url), 'utf8'));
    console.log('Usage: total-recall code-quality <command>');
    console.log('\nCommands:');
    for (const { name, description } of cli.subcommands) console.log(`  ${name}  ${description}`);
    return;
  }

  const helpCommand = SHORTHAND.has(verb) ? 'config' : verb;
  if (EARLY_HELP.has(helpCommand) && (rest.includes('--help') || rest.includes('-h'))) {
    console.log(`Usage: total-recall code-quality ${EARLY_HELP.get(helpCommand)}`);
    return;
  }

  if (verb === 'cloudroom-prepare') {
    try {
      const { prepareCloudroom } = await import('./commands/cloudroom-prepare.mjs');
      const result = await prepareCloudroom(rest);
      console.log(JSON.stringify(result, null, rest.includes('--json') ? 0 : 2));
      if (!result.ok) process.exitCode = 2;
    } catch(error) {
      if (rest.includes('--json')) console.log(JSON.stringify({ok:false,error:error.message}));
      else console.error(error.message);
      process.exitCode=2;
    }
    return;
  }

  if (verb === 'cloudroom-check') {
    try {
      if (rest.some(arg => arg !== '--json')) throw new Error('Use cloudroom-check [--json].');
      const { checkCloudroom } = await import('./commands/cloudroom-check.mjs');
      const result = await checkCloudroom();
      console.log(JSON.stringify(result, null, rest.includes('--json') ? 0 : 2));
      if (!result.ok) process.exitCode = 2;
    } catch (error) { fail(error.message, 2); }
    return;
  }

  if (verb === 'snapshot') {
    try {
      const { default: snapshot } = await import('./commands/snapshot.mjs');
      const r = snapshot(rest);
      console.log(rest.includes('--json') ? JSON.stringify(r) : `${r.dryRun ? 'Would copy' : 'Copied'} ${r.files} files${r.node ? ` to ${r.node}:${r.dest} (manifest sha256 ${r.manifestSha256})` : ''}${r.warnings.length ? `\n  ${r.warnings.join('\n  ')}` : ''}`);
    } catch (err) {
      fail(err.message, 1);
    }
    return;
  }

  if (verb === 'report') {
    try {
      if (rest.includes('--help') || rest.includes('-h')) {
        console.log('Usage: total-recall code-quality report [worst|type|file|count|raw|json|--json|--review-diagnostics [--json]|--runs [--json]|--release-receipt ID --json]');
        return;
      }
      if (rest.includes('--release-receipt')) {
        if (rest.length !== 3 || rest[0] !== '--release-receipt' || rest[2] !== '--json') {
          console.log(JSON.stringify({ok:false,error:'Use report --release-receipt ID --json'}));
          process.exitCode = 2;
          return;
        }
        try {
          const { verifyRecordedReleaseReceipt } = await import('./core/release-evidence.mjs');
          console.log(JSON.stringify(await verifyRecordedReleaseReceipt(rest[1])));
        } catch (error) {
          console.log(JSON.stringify({ok:false,releaseQualified:false,error:error.message}));
          process.exitCode=1;
        }
        return;
      }
      if (rest.includes('--runs')) {
        if (rest.some(arg => !['--runs', '--json'].includes(arg))) { fail('Use report --runs [--json].', 2); return; }
        const store = await gateRunStore(path.join(findSkillDir(), 'reports'));
        const runs = store.readTail(20).map(run => ({ ...run, tier: normalizeTier(run.tier) ?? run.tier }));
        console.log(JSON.stringify({ runs }, null, 2));
        return;
      }
      if (wantsStructuredReport(rest)) {
        process.exitCode = (await printCachedReport(rest, path.join(findSkillDir(), 'reports', 'latest.json'))) || undefined;
        return;
      }
      const { exitCode } = runCore('report.mjs', rest);
      if (exitCode) process.exitCode = exitCode;
    } catch (err) {
      fail(err.message, err.exitCode || 1);
    }
    return;
  }

  if (verb === 'ensure') {
    if (rest.includes('--help') || rest.includes('-h')) { console.log('Usage: total-recall code-quality ensure [--repo <path>]… [--all [--active-days N]] [--dry-run] [--json]\nSets up gates where there are none. Never overwrites a list. --all covers registered active project brains.'); return; }
    try { await ensureVerb(rest); } catch (err) { fail(err.message, err.exitCode || 1); }
    return;
  }

  if (verb === 'coverage') {
    if (rest.includes('--help') || rest.includes('-h')) { console.log('Usage: total-recall code-quality coverage [--all | --here] [--active-days N] [--json]\nWhich repositories have gates and how old their last reports are.'); return; }
    try { await coverageVerb(rest); } catch (err) { fail(err.message, err.exitCode || 1); }
    return;
  }

  if (verb === 'gate-status') {
    try {
      const status = await gateStatus(currentRepo());
      console.log(rest.includes('--json') ? JSON.stringify(status) : status.summary);
    } catch (err) {
      const status = { ok: false, outstanding: 0, summary: `gate status unavailable: ${err.message}` };
      console.log(rest.includes('--json') ? JSON.stringify(status) : status.summary);
    }
    return;
  }

  if (verb === 'status') {
    const usage = 'Usage: total-recall code-quality status [--findings | --inventory [--probe]] [--json]';
    if (rest.includes('--help') || rest.includes('-h')) { console.log(usage); return; }
    if (rest.some(arg => !['--inventory', '--probe', '--findings', '--json'].includes(arg)) ||
        (rest.includes('--inventory') && rest.includes('--findings')) ||
        (rest.includes('--probe') && !rest.includes('--inventory'))) { fail(usage, 2); return; }
    try {
      if (rest.includes('--inventory')) { console.log(JSON.stringify(await sampleNode({ probe: rest.includes('--probe') }))); return; }
      const result = await fleetStatus({ includeFindings: rest.includes('--findings') });
      if (rest.includes('--json')) { console.log(JSON.stringify(result, null, 2)); return; }
      const { counts, anomalies, findings = [] } = result;
      console.log(`Code Quality on this node is ${result.status}. ${counts.affected} of ${counts.active} active repositories need attention. ${counts.registered} registered, ${counts.missingPaths} missing paths.`);
      for (const [kind, count] of Object.entries(anomalies)) if (count) console.log(`  ${kind}: ${count}`);
      for (const finding of findings) console.log(`  ${finding.project}: ${finding.kinds.join(', ')} (${finding.report.verdict})`);
    } catch (err) { fail(err.message, err.exitCode || 1); }
    return;
  }

  if (verb === 'fleet-report' || verb === 'fleet-watch') {
    const watch = verb === 'fleet-watch';
    const usage = watch ? 'Usage: total-recall code-quality fleet-watch [--expect <host[,host]>] [--notify] [--dry-run] [--json]'
      : 'Usage: total-recall code-quality fleet-report [--json]';
    if (rest.includes('--help') || rest.includes('-h')) { console.log(usage); return; }
    const expected = valueOf(rest, '--expect');
    const extras = rest.filter((arg, index) => arg !== '--json' &&
      (!watch || (!['--expect', '--notify', '--dry-run'].includes(arg) && rest[index - 1] !== '--expect')));
    if (extras.length || (rest.includes('--expect') && (expected === undefined || expected.startsWith('--')))) {
      fail(usage, 2); return;
    }
    try {
      const stores = await globalFleetStores();
      const report = watch ? await watchFleet(stores, { expect: expected === undefined ? undefined : [...new Set(expected.split(',').filter(Boolean))],
        notify: rest.includes('--notify'), dryRun: rest.includes('--dry-run') }) : currentFleet(stores);
      if (rest.includes('--json')) { console.log(JSON.stringify(report, null, 2)); return; }
      console.log(report.at ? `Fleet quality observed at ${report.at} on ${report.nodes.length} Mesh nodes.` : 'No fleet status has been collected on this brain.');
      for (const node of report.nodes) console.log(`  ${node.node}: ${node.transport}, heartbeat ${node.heartbeat}${node.transport === 'observed' ? `, quality ${node.sample.status}` : ''}`);
    } catch (error) { fail(error.message, 1); }
    return;
  }

  if (verb === 'repair') {
    const usage = 'Usage: total-recall code-quality repair [--repo <path> [--execute] | --verify <case-id>] [--json]';
    if (rest.includes('--help') || rest.includes('-h')) { console.log(usage); return; }
    const repository = valueOf(rest, '--repo');
    const verify = valueOf(rest, '--verify');
    const execute = rest.includes('--execute');
    if (rest.some((arg, i) => !['--repo', '--verify', '--execute', '--json'].includes(arg) &&
        rest[i - 1] !== '--repo' && rest[i - 1] !== '--verify') ||
        ['--repo', '--verify'].some(flag => rest.includes(flag) && (!valueOf(rest, flag) || valueOf(rest, flag).startsWith('--'))) ||
        (verify && (repository || execute)) || (!verify && !repository)) { fail(usage, 2); return; }
    try {
      const result = await repairCase(await globalFleetStores(), { repository, verify, execute });
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2));
      else console.log(`Quality repair case ${result.id} for ${result.project} is ${result.state}.`);
      if (result.state.endsWith('-failed') || result.state === 'dispatch-unconfirmed') process.exitCode = 1;
    } catch (error) { fail(error.message, 1); }
    return;
  }

  if (verb === 'repair-watch') {
    const usage = 'Usage: total-recall code-quality repair-watch [--allow <path[,path]>] [--notify] [--json]';
    if (rest.includes('--help') || rest.includes('-h')) { console.log(usage); return; }
    const allowed = valueOf(rest, '--allow');
    if (rest.some((arg, i) => !['--allow', '--notify', '--json'].includes(arg) && rest[i - 1] !== '--allow') ||
        (rest.includes('--allow') && (allowed === undefined || allowed.startsWith('--')))) { fail(usage, 2); return; }
    try {
      const result = await watchRepairs(await globalFleetStores(), { allow: allowed?.split(',').filter(Boolean), notify: rest.includes('--notify') });
      if (rest.includes('--json')) console.log(JSON.stringify(result, null, 2));
      else console.log(`Code Quality automatic repair is ${result.status}.`);
    } catch (error) { fail(error.message, 1); }
    return;
  }

  if (verb === 'plugin-check') {
    if (rest.includes('--help') || rest.includes('-h')) { console.log('Usage: total-recall code-quality plugin-check [--json]\nValidate the plugin in this repository: manifest, referenced files, UI blocks and versions.'); return; }
    try {
      const result = await checkPlugin(process.cwd());
      if (rest.includes('--json')) console.log(JSON.stringify(result));
      else console.log(formatPluginCheck(result) || 'Plugin check passed.');
      if (!result.ok) process.exitCode = 1;
    } catch (err) { fail(err.message, err.exitCode || 2); }
    return;
  }

  if (verb === 'test') {
    if (rest.includes('--background')) return runInBackground([verb, ...rest.filter(a => a !== '--background')], { json: rest.includes('--json') });
    const usage = 'Usage: total-recall code-quality test [--repo <path>] [--only <id>] [--json] [--background] [-- <test args>]\n' +
      'Run the repository test command (the configured test check) with optional extra args, e.g. a spec path. ' +
      'Use this instead of npx/npm/vitest: it is the owning CLI for tests.';
    const cut = rest.indexOf('--');
    const flagArgs = cut >= 0 ? rest.slice(0, cut) : rest;
    const extraArgs = cut >= 0 ? rest.slice(cut + 1) : [];
    if (flagArgs.includes('--help') || flagArgs.includes('-h')) { console.log(usage); return; }
    const valueOf = (name) => { const i = flagArgs.indexOf(name); return i >= 0 ? flagArgs[i + 1] : undefined; };
    const repo = valueOf('--repo') ? path.resolve(valueOf('--repo')) : process.cwd();
    const only = valueOf('--only');
    const json = flagArgs.includes('--json');
    const skillDir = path.join(repo, '.agent', 'skills', 'code-quality');
    const cfgPath = path.join(skillDir, 'config.json');
    try {
      if (!fs.existsSync(cfgPath)) throw new Error('No code-quality config at ' + cfgPath + '. Set up gates: total-recall code-quality ensure');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const checks = (cfg.checks || []).filter(c => (only ? c.id === only : c.id === 'test'));
      if (!checks.length) throw new Error(only ? 'No check matches --only ' + only : 'No "test" check configured. Add one: total-recall code-quality gate add');
      let exitCode = 0;
      const results = [];
      for (const check of checks) {
        if (!Array.isArray(check.cmd) || !check.cmd.length) throw new Error('Check ' + check.id + ' has no cmd');
        const [cmd, ...baseArgs] = check.cmd;
        // npm/pnpm/yarn scripts only forward args after `--` (npm test <path> would be read as an npm flag).
        const needsDashes = extraArgs.length && ['npm', 'pnpm', 'yarn', 'bun'].includes(path.basename(cmd)) && !baseArgs.includes('--');
        const args = [...baseArgs, ...(needsDashes ? ['--'] : []), ...extraArgs];
        const cwd = path.resolve(repo, check.cwd || '.');
        if (!json) console.error('[code-quality test] ' + check.id + ': ' + cmd + ' ' + args.join(' '));
        const started = Date.now();
        // Do not leak the plugin runner's host TR_PACKAGE_ROOT/TR_DAEMON_MODE into the repo's tests.
        const testEnv = { ...process.env };
        delete testEnv.TR_PACKAGE_ROOT;
        delete testEnv.TR_DAEMON_MODE;
        const out = spawnSync(cmd, args, { cwd, stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: testEnv, encoding: 'utf8', timeout: ((check.timeoutSeconds ?? 3600) * 1000), maxBuffer: 64 * 1024 * 1024 });
        const code = out.status ?? 1;
        results.push({ id: check.id, cmd: [cmd, ...args], cwd, exitCode: code, durationMs: Date.now() - started, ...(json ? { stdout: out.stdout || '', stderr: out.stderr || '' } : {}) });
        if (json) { if (out.stdout) process.stdout.write(out.stdout); if (out.stderr) process.stderr.write(out.stderr); }
        if (code !== 0) { exitCode = code; break; }
      }
      if (json) console.log(JSON.stringify({ ok: exitCode === 0, exitCode, results }, null, 2));
      if (exitCode) process.exitCode = exitCode;
    } catch (error) { fail(error.message, 2); }
    return;
  }

  if (verb === 'run') {
    const usage = RUN_USAGE;
    if (rest.includes('--background')) return runInBackground([verb, ...rest.filter(a => a !== '--background')], { json: rest.includes('--json') });
    if (rest.includes('--help') || rest.includes('-h')) { console.log(usage); return; }
    let routePolicy = null;
    if (!rest.includes('--route') && !rest.includes('--node') && !rest.includes('--image')) {
      try {
        const { readRoutePolicy } = await import('./commands/route.mjs');
        routePolicy = readRoutePolicy(process.cwd()).route;
      } catch { routePolicy = null; }
    }
    if (rest.includes('--route') || rest.includes('--node') || rest.includes('--image') || routePolicy) {
      try {
        const { routeRun } = await import('./commands/route.mjs');
        const evidence = await routeRun(rest);
        const json = rest.includes('--json');
        if (evidence.ok && evidence.local) {
          // Local target: run the configured gates in place through the core runner.
          const { runCore } = await import('./commands/run-core.mjs');
          const tier = evidence.args?.[1] || 'fast';
          const checkArgs = ['--tier', tier, ...(evidence.repo ? ['--repo', evidence.repo] : [])];
          const { exitCode } = runCore('check.mjs', checkArgs, { quiet: json, ...(evidence.repo ? { cwd: evidence.repo } : {}) });
          if (json) console.log(JSON.stringify({ ok: exitCode === 0, exitCode, tier, routed: evidence }, null, 2));
          if (exitCode) process.exitCode = exitCode;
          return;
        }
        console.log(JSON.stringify(evidence, null, json ? 0 : 2));
        if (!evidence.ok) process.exitCode = evidence.exitCode || 2;
      } catch (error) {
        if (rest.includes('--json')) console.log(JSON.stringify({ ok: false, exitCode: 2, error: error.message }));
        else console.error(error.message);
        process.exitCode = 2;
      }
      return;
    }
    try {
      const { runCloudroom, savedCloudroomArgs } = await import('./commands/cloudroom-run.mjs');
      const remoteArgs = rest.includes('--backend') ? rest : savedCloudroomArgs(rest);
      if (remoteArgs) {
        const result = await runCloudroom(remoteArgs);
        if (result.releaseQualified === true) {
          const { recordReleaseReceipt } = await import('./core/release-evidence.mjs');
          try {
            result.releaseEvidence = await recordReleaseReceipt(result.runId,{cwd:result.repoRoot});
          } catch(error) {
            result.ok=false; result.releaseQualified=false; result.exitCode=2;
            result.releaseEvidence={ok:false,error:error.message};
          }
        }
        console.log(JSON.stringify(result, null, rest.includes('--json') ? 0 : 2));
        if (!result.ok) process.exitCode = result.exitCode || 2;
        return;
      }
    } catch (error) {
      if (rest.includes('--json')) console.log(JSON.stringify({ok:false,exitCode:2,error:error.message}));
      else console.error(error.message);
      process.exitCode=2;
      return;
    }
    const json = rest.includes('--json');
    const repoArg = valueOf(rest, '--repo');
    const noGlobalLock = rest.includes('--no-global-lock');
    const options = rest.filter((arg, i) => arg !== '--json' && arg !== '--repo' && arg !== '--no-global-lock' && rest[i - 1] !== '--repo');
    const tier = normalizeTier(options.length ? options[1] : 'fast');
    const emitFailure = (exitCode, error) => {
      if (json) console.log(JSON.stringify({ ok: false, exitCode, error }));
      else console.error(error);
      process.exitCode = exitCode;
    };
    if ((options.length && (options.length !== 2 || options[0] !== '--tier')) || !tier) {
      return emitFailure(2, usage);
    }
    try {
      const checkArgs = ['--tier', tier, ...(noGlobalLock ? ['--no-global-lock'] : [])];
      const { exitCode } = runCore('check.mjs', checkArgs, { quiet: json, ...(repoArg ? { cwd: path.resolve(repoArg) } : {}) });
      if (json) console.log(JSON.stringify({ ok: exitCode === 0, exitCode, tier, ...(repoArg ? { repo: path.resolve(repoArg) } : {}) }));
      if (exitCode) process.exitCode = exitCode;
    } catch (error) { emitFailure(error.exitCode || 1, error.message); }
    return;
  }

  const moduleUrl = skillConfigModule();
  if (!moduleUrl) {
    return fail('Run this through the total-recall CLI: config verbs need a Total Recall install with skill config support.', 2);
  }
  const skillDir = findSkillDir();
  const repoRoot = path.resolve(skillDir, '..', '..', '..');
  const { runSkillConfig } = await import(moduleUrl);
  const configArgs = SHORTHAND.has(verb) ? ['config', ...args] : args;
  return runSkillConfig('code-quality', configArgs, { repoRoot, prefix: 'total-recall code-quality', coreDir: CORE_DIR });
}
