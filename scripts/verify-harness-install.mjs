#!/usr/bin/env node
/**
 * Proves a fresh install sets up every harness and that installing never damages a vault. It stages
 * the npm package with the checkout's locked dependencies, runs `init` on an empty home with
 * each harness's command present, and checks through the staged gate that a hook is in place
 * and answers. It then adds memories, edits a seeded one, runs every install path again, and
 * compares every vault file byte for byte. The dependency tree is used for module resolution only.
 *
 * Usage: node scripts/verify-harness-install.mjs [--tarball <file>] [--keep] [--storage-only] [--storage-browser-test <path>]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stageHarnessPackage } from './stage-harness-package.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const tarballOption = args.indexOf('--tarball');
const keep = args.includes('--keep');
const storageOnly = args.includes('--storage-only');
const browserOption = args.indexOf('--storage-browser-test');
const browserTest = browserOption === -1 ? null : args[browserOption + 1];
if (browserOption !== -1 && (!browserTest || browserTest.startsWith('--'))) throw new Error('Expected browser test path');

const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tr-harness-install-'));
const home = path.join(root, 'home');
const prefix = path.join(root, 'prefix');
const prefixBin = path.join(prefix, 'bin');
const fakeBin = path.join(root, 'bin');
const project = path.join(root, 'project');

// Only what a fresh machine would have: no inherited Total Recall state, keys or harness homes.
const env = {
  HOME: home,
  TMPDIR: path.join(root, 'tmp'),
  PATH: [prefixBin, fakeBin, path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
  npm_config_cache: path.join(root, 'npm-cache'),
  npm_config_audit: 'false',
  npm_config_fund: 'false',
};

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? `: ${detail}` : ''}`);
  if (!ok) failures.push(name);
};
function run(command, argv, options = {}) {
  const result = spawnSync(command, argv, { encoding: 'utf8', env, maxBuffer: 256 * 1024 * 1024, timeout: 600000, ...options });
  return { code: result.status, out: result.stdout || '', err: result.stderr || '' };
}

/** A stand-in for each harness's command. The installer only needs to find it. */
function fakeHarnesses() {
  for (const name of ['claude', 'codex', 'agy', 'hermes', 'pi', 'cursor-agent', 'devin', 'grok']) {
    fs.writeFileSync(path.join(fakeBin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  // dsh is laid out like its command-line install, with the hook bridge inside.
  const dsh = path.join(root, 'dsh-install', '@deepseek-ai', 'dsh');
  const bridge = path.join(dsh, 'node_modules', '@deepseek-ai', 'dsh-hooks-claude-code', 'lib', 'index.js');
  fs.mkdirSync(path.dirname(bridge), { recursive: true });
  fs.writeFileSync(bridge, '');
  fs.mkdirSync(path.join(dsh, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(dsh, 'lib', 'bin.js'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(path.join(dsh, 'lib', 'bin.js'), path.join(fakeBin, 'dsh'));
}

/** Every file in a folder and the hash of its bytes. */
function snapshot(dir, base = dir, into = new Map()) {
  if (!fs.existsSync(dir)) return into;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) snapshot(file, base, into);
    else if (entry.isFile()) into.set(path.relative(base, file), crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  }
  return into;
}

/** Runs every install path over existing vaults. A changed or missing vault file fails the check. */
function verifyVaultsSurvive(bin) {
  const vaults = {
    machine: path.join(home, '.agent', 'skills', 'total-recall', 'memory-vault'),
    project: path.join(project, '.agent', 'skills', 'total-recall', 'memory-vault'),
  };
  const projectInit = run(bin, ['init', '--project', '--yes'], { cwd: project });
  check('project init finished', projectInit.code === 0, projectInit.code === 0 ? '' : (projectInit.err || projectInit.out).trim().split('\n').slice(-3).join(' | '));

  // Real memories, written the supported way, and a seeded rule the owner has edited.
  const stored = run(bin, ['remember', 'fact', 'Vault survival check: the owner wrote this machine memory.', '--global'], { cwd: project });
  check('machine memory stored', stored.code === 0);
  const storedProject = run(bin, ['remember', 'fact', 'Vault survival check: the owner wrote this project memory.', '--project'], { cwd: project });
  check('project memory stored', storedProject.code === 0);
  const seeded = path.join(vaults.machine, 'invariants', 'operating-instructions.md');
  check('a seeded rule exists to edit', fs.existsSync(seeded));
  if (fs.existsSync(seeded)) fs.appendFileSync(seeded, '\nThe owner edited this rule.\n');
  const seededProject = path.join(vaults.project, 'invariants', 'operating-instructions.md');
  if (fs.existsSync(seededProject)) fs.appendFileSync(seededProject, '\nThe owner edited this project rule.\n');
  fs.mkdirSync(path.join(vaults.machine, 'owner-notes'), { recursive: true });
  fs.writeFileSync(path.join(vaults.machine, 'owner-notes', 'not-a-standard-folder.md'), 'Nothing should touch this.\n');

  // Retired Research records are private per-brain state outside the vault tree.
  const legacyResearch = Object.values(vaults).flatMap(dir =>
    ['research-queue.jsonl', 'research-queue.jsonl.bak', 'research-agenda.jsonl', 'research-agenda.jsonl.bak'].map(file => path.join(dir, '..', file)));
  const legacyHistory = Buffer.from('{"id":"legacy-fixture","status":"pending"}\n');
  for (const file of legacyResearch) fs.writeFileSync(file, legacyHistory);

  // Keep default refresh and hook setup in the update check. The fixture plugins already
  // use the shared tree, and package maintenance would replace their links with local installs.
  const updateEnv = {
    ...env,
    TR_UPDATE_EXCLUDED_ROOTS: JSON.stringify(Object.values(vaults).map((dir) => path.join(dir, '..', 'plugins'))),
  };
  const paths = [
    ['init again', ['init', '--yes']],
    ['project init again', ['init', '--project', '--yes']],
    ['init --force', ['init', '--yes', '--force']],
    ['project init --force', ['init', '--project', '--yes', '--force']],
    ['hook install', ['preflight', 'install', '--all']],
    ['update', ['update', '--all-brains', '--apply'], { env: updateEnv }],
  ];
  for (const [label, argv, options] of paths) {
    const before = Object.fromEntries(Object.entries(vaults).map(([name, dir]) => [name, snapshot(dir)]));
    const done = run(bin, argv, { cwd: project, ...options });
    const detail = done.code === 0 ? '' : `exit ${done.code}: ${(done.err || done.out).trim().split('\n').slice(-2).join(' | ').slice(0, 200)}`;
    check(`${label} preserves retired Research records`, legacyResearch.every(file => fs.existsSync(file) && fs.readFileSync(file).equals(legacyHistory)));
    if (label === 'update') check('update finished', done.code === 0, detail);
    else if (detail) console.log(`  note: ${label}: ${detail}`);
    for (const [name, dir] of Object.entries(vaults)) {
      const after = snapshot(dir);
      const changed = [...before[name]].filter(([file, hash]) => after.get(file) !== hash).map(([file]) => file);
      const added = [...after.keys()].filter((file) => !before[name].has(file));
      check(`${label} leaves the ${name} vault intact`, changed.length === 0, changed.length ? `changed or removed: ${changed.slice(0, 5).join(', ')}` : `${after.size} files${added.length ? `, ${added.length} added` : ''}`);
    }
  }
  check('the edited rule kept its edit', !fs.existsSync(seeded) || fs.readFileSync(seeded, 'utf8').includes('The owner edited this rule.'));
}

let exitCode = 1;
try {
  const dependencyDir = path.join(repo, 'node_modules');
  if (!fs.statSync(dependencyDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Missing locked Core dependencies at ${dependencyDir}`);
  }
  const dependencies = fs.realpathSync(dependencyDir);
  for (const dir of [home, prefixBin, fakeBin, project, env.TMPDIR]) fs.mkdirSync(dir, { recursive: true });

  let tarball = tarballOption === -1 ? undefined : args[tarballOption + 1];
  if (!tarball) {
    const packed = run('npm', ['pack', '--silent', '--pack-destination', root, '--ignore-scripts'], { cwd: repo });
    if (packed.code !== 0) throw new Error(`npm pack failed: ${packed.err.trim().split('\n').slice(-3).join(' | ')}`);
    tarball = path.join(root, packed.out.trim().split('\n').pop());
  }
  console.log(`Staging ${path.basename(tarball)} with existing Core dependencies at ${dependencies}`);
  console.log(`Artifact SHA-256: ${crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex')}`);
  await stageHarnessPackage(tarball, dependencies, prefix);

  fakeHarnesses();
  const bin = path.join(prefixBin, 'total-recall');
  const skillManagerSource = path.join(dependencies, 'tr-plugin-skill-manager');
  const skillManagerInstall = path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'skill-manager');
  const skillManagerHelp = run(bin, ['skill-manager', '--help'], { cwd: project });
  check('Skill Manager is discoverable before init', skillManagerHelp.code === 0 && skillManagerHelp.out.includes('bundled-project'));
  const init = run(bin, ['init', '--yes'], { cwd: project });
  check('init finished', init.code === 0, init.code === 0 ? '' : (init.err || init.out).trim().split('\n').slice(-4).join(' | '));
  const license = path.join(skillManagerInstall, 'LICENSE');
  check('init provisions Skill Manager with the owner license intact', fs.existsSync(license) &&
    fs.readFileSync(license).equals(fs.readFileSync(path.join(skillManagerSource, 'LICENSE'))));
  const projection = run(bin, ['skill-manager', 'bundled-project', '--json'], { cwd: project });
  check('installed Skill Manager serves its public skill projection', projection.code === 0 &&
    JSON.parse(projection.out).skills?.length === 4);
  const storageDir = path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'storage');
  const storageSource = path.join(path.dirname(fs.realpathSync(bin)), '..', 'scaffold', '.agent', 'skills', 'total-recall', 'plugins', 'storage');
  const storageManifest = path.join(storageDir, 'plugin.json');
  check('Storage installed from the packaged scaffold', fs.existsSync(storageManifest) &&
    !fs.lstatSync(storageDir).isSymbolicLink() && fs.readFileSync(storageManifest).equals(fs.readFileSync(path.join(storageSource, 'plugin.json'))));
  check('Storage runtime dependency wired', fs.existsSync(path.join(storageDir, 'node_modules', '@gregiteen', 'ssss-cli', 'package.json')));
  check('Storage Home and registry shipped', ['ui/home.js','DESIGN.md','storage.registry.lock.json','skills/storage/SKILL.md'].every(file => fs.existsSync(path.join(storageDir,file))));
  check('Storage starts no schedules', fs.existsSync(storageManifest) && (JSON.parse(fs.readFileSync(storageManifest,'utf8')).tasks || []).length === 0);
  for (const [op, flags] of [['status',[]], ['pressure',['--target','40GiB']], ['cleanup-plan',[]]]) {
    const result = run(bin, ['storage', op, ...flags, '--json'], {cwd:project, timeout:90000});
    let data;
    try { data = JSON.parse(result.out); } catch {}
    const valid = op === 'status' ? data?.plugin === 'storage' && data.cleanup === false :
      data?.effect === 'preview-only' && data.actualReclaimedBytes === 0 && data.applySupported === false &&
      (op !== 'pressure' || (data.targetBytes === 42949672960 && Number.isSafeInteger(data.freeBytes) && data.freeBytes >= 0 && ['native-root-filesystem','system-monitor'].includes(data.source)));
    check('packaged Storage '+op, result.code === 0 && valid, result.code !== 0 ? 'exit '+result.code : data ? 'state '+(data.state ?? 'reported') : 'invalid JSON');
  }
  const placement = run(bin, ['storage','placement-plan','--size','1GB','--reserve','1GiB','--json'], {cwd:project,timeout:90000});
  let placementData; try { placementData = JSON.parse(placement.out); } catch {}
  check('packaged Storage placement preview',placement.code===0 && placementData?.effect==='preview-only' && placementData.requiredBytes===2073741824 && placementData.transferAuthorized===false && placementData.actualReclaimedBytes===0);
  const sourcePlan = run(bin, ['storage','source-file-plan','--file',storageManifest,'--json'], {cwd:project,timeout:90000});
  let sourceData; try { sourceData = JSON.parse(sourcePlan.out); } catch {}
  const sourceSafe = sourcePlan.code===0 && sourceData?.scope==='single-file-metadata' && sourceData.transferAuthorized===false && sourceData.actualReclaimedBytes===0;
  check('packaged Storage isolated install file policy',sourceSafe &&
    (process.platform==='darwin'
      ? sourceData.state==='unread' && sourceData.reason==='protected-source' && sourceData.source===null && sourceData.placement===null
      : (sourceData.state==='metadata-observed' && sourceData.source?.logicalBytes===fs.statSync(storageManifest).size) || (sourceData.state==='unread' && sourceData.placement===null)),
    sourceData ? `${sourceData.state}: ${sourceData.reason ?? 'reported'}` : `exit ${sourcePlan.code}`);
  const protectedDirectory = run(bin, ['storage','directory-plan','--directory',storageDir,'--max-entries','500','--json'], {cwd:project,timeout:90000});
  let protectedData; try { protectedData = JSON.parse(protectedDirectory.out); } catch {}
  const protectedSafe = protectedDirectory.code===0 && protectedData?.scope==='bounded-directory-metadata' && protectedData.transferAuthorized===false && protectedData.actualReclaimedBytes===0;
  check('packaged Storage isolated install directory policy', protectedSafe &&
    (process.platform==='darwin'
      ? protectedData.state==='unread' && protectedData.reason==='protected-source' && protectedData.source===null && protectedData.placement===null
      : (['metadata-observed','partial'].includes(protectedData.state) || (protectedData.state==='unread' && protectedData.placement===null))),
    protectedData ? `${protectedData.state}: ${protectedData.reason ?? protectedData.coverage ?? 'reported'}` : `exit ${protectedDirectory.code}`);
  // The Mac's temp directories are protected by Storage's Data-volume policy.
  // Exercise the positive metadata case with only two generated directory entries
  // in a fresh private directory under the canonical development checkout.
  const directoryFixture = fs.mkdtempSync(path.join(fs.realpathSync(repo),'.tr-storage-dir-fixture-'));
  const directoryFile = path.join(directoryFixture,'generated.bin');
  const directoryLink = path.join(directoryFixture,'generated.link');
  try {
    fs.writeFileSync(directoryFile,Buffer.alloc(4096,7),{flag:'wx',mode:0o600});
    fs.linkSync(directoryFile,directoryLink);
    const fixtureSource = run(bin, ['storage','source-file-plan','--file',directoryFile,'--json'], {cwd:project,timeout:90000});
    let fixtureSourceData; try { fixtureSourceData = JSON.parse(fixtureSource.out); } catch {}
    check('packaged Storage source metadata',fixtureSource.code===0 && fixtureSourceData?.scope==='single-file-metadata' && fixtureSourceData.state==='metadata-observed' && fixtureSourceData.source?.logicalBytes===4096 && fixtureSourceData.source.linkCount===2 && fixtureSourceData.source.exclusiveReclaimableBytes===null && fixtureSourceData.transferAuthorized===false && fixtureSourceData.actualReclaimedBytes===0,
      fixtureSourceData ? `${fixtureSourceData.state}: ${fixtureSourceData.reason ?? 'reported'}` : `exit ${fixtureSource.code}`);
    const directoryPlan = run(bin, ['storage','directory-plan','--directory',directoryFixture,'--max-entries','20','--json'], {cwd:project,timeout:90000});
    let directoryData; try { directoryData = JSON.parse(directoryPlan.out); } catch {}
    check('packaged Storage directory metadata',directoryPlan.code===0 && directoryData?.scope==='bounded-directory-metadata' && directoryData.state==='metadata-observed' && directoryData.transferAuthorized===false && directoryData.actualReclaimedBytes===0 && directoryData.atomicSnapshot===false && directoryData.source?.files===2 && directoryData.source.uniqueFiles===1 && directoryData.source.hardlinkedFiles===1 && directoryData.source.logicalBytes==='4096' && directoryData.source.pathLogicalBytes==='8192',
      directoryData ? `${directoryData.state}: ${directoryData.reason ?? directoryData.coverage ?? 'reported'}` : `exit ${directoryPlan.code}`);
  } finally {
    // Never recurse over a fixture parent or delete unknown names.
    for (const file of [directoryLink,directoryFile]) if (fs.existsSync(file)) fs.unlinkSync(file);
    fs.rmdirSync(directoryFixture);
  }
  const copy = run(bin, ['storage','copy-drill','--json'], {cwd:project,timeout:90000});
  let copyData; try { copyData = JSON.parse(copy.out); } catch {}
  check('packaged Storage generated local recovery',copy.code===0 && copyData?.ok===true && copyData.bytes===65536 && copyData.copyVerified===true && copyData.restoreVerified===true && copyData.sourcePreserved===true && copyData.overwriteRejected===true && copyData.productionTransferVerified===false && copyData.actualReclaimedBytes===0);
  // No external writes in package acceptance; the dedicated real-device drill has its own receipt.
  const crossPool = run(bin, ['storage','cross-pool-drill','--destination',storageDir,'--json'], {cwd:project,timeout:90000});
  check('packaged Storage rejects same-device/temporary fixture destination',crossPool.code!==0 && /Cross-pool fixture drill failed/.test(crossPool.err));
  if (browserTest) {
    const cache=process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), ...(process.platform==='darwin'?['Library','Caches']:['.cache']), 'ms-playwright');
    const browser=run(process.execPath,[path.resolve(browserTest),repo,storageDir,bin],{cwd:project,env:{...env,PLAYWRIGHT_BROWSERS_PATH:cache},timeout:180000});
    let result; try { result=JSON.parse(browser.out.trim().split('\n').at(-1)); } catch {}
    check('packaged Storage native browser frame',browser.code===0 && result?.ok===true && result.scope==='installed-runtime-native-frame-in-isolated-headless-chromium',browser.code===0?browser.out.trim():(browser.err||browser.out).trim().slice(-1500));
  }
  if (storageOnly) {
    exitCode = failures.length ? 1 : 0;
  } else {
  const line = (init.out + init.err).split('\n').find((text) => text.includes('Harness hooks'));
  console.log(`  ${line ? line.trim() : 'init printed no harness hook line'}`);

  const expected = {
    claude: [['.claude', 'settings.json'], 'preflight gate --harness claude'],
    codex: [['.codex', 'hooks.json'], 'preflight gate --harness codex'],
    agy: [['.gemini', 'config', 'hooks.json'], 'preflight gate --harness agy'],
    dsh: [['.dsh', 'hooks', 'hooks.json'], 'preflight gate --harness dsh'],
    hermes: [['.hermes', 'config.yaml'], 'preflight gate --harness hermes'],
    pi: [['.pi', 'agent', 'extensions', 'total-recall-preflight.ts'], 'preflight'],
    cursor: [['.cursor', 'hooks.json'], 'preflight gate --harness cursor'],
    devin: [['.config', 'devin', 'config.json'], 'preflight gate --harness devin'],
    grok: [['.grok', 'hooks', 'total-recall-preflight.json'], 'preflight gate --harness grok'],
  };
  for (const [harness, [parts, text]] of Object.entries(expected)) {
    const file = path.join(home, ...parts);
    const found = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);
    check(`${harness} hook installed by init`, found, found ? '' : `nothing in ${parts.join('/')}`);
  }
  const codexSettings = path.join(home, '.codex', 'hooks.json');
  const codexCommands = () => Object.values(JSON.parse(fs.readFileSync(codexSettings, 'utf8')).hooks)
    .flatMap(groups => groups.flatMap(group => group.hooks || []).map(hook => hook.command));
  const delivery = [
    'total-recall preflight session-start --harness codex --codex-delivery',
    'total-recall preflight codex-ack-post --harness codex',
  ];
  check('Codex delivery hooks installed by init', delivery.every(command => codexCommands().includes(command)));
  const patch = path.join(home, '.dsh', 'cordis.patch.yml');
  check('dsh hook bridge mounted', fs.existsSync(patch) && fs.readFileSync(patch, 'utf8').includes('dsh-hooks-claude-code'));

  const mode = JSON.parse(run(bin, ['preflight', 'mode', '--json'], { cwd: project }).out || '{}');
  const plugins = mode.plugins || [];
  check('gate enforces by default', plugins.length > 0 && plugins.every((row) => row.mode === 'enforce'), JSON.stringify(plugins));
  check('gate asks no session to route its own task', !('router' in mode), JSON.stringify(mode.router ?? null));
  check('harness adapters load from the install', (mode.harnesses || []).length >= 9, `${(mode.harnesses || []).length} adapters`);
  const unwired = (mode.harnesses || []).filter((row) => row.delivery === undefined);
  check('every adapter reports whether it can warn', unwired.length === 0);

  const coverage = JSON.parse(run(bin, ['preflight', 'coverage', '--json'], { cwd: project }).out || '{}');
  const gaps = (coverage.plugins || []).filter((row) => row.missing.length).map((row) => `${row.plugin}: ${row.missing.join(', ')}`);
  check('every bundled plugin says what work belongs to it', coverage.ok === true, gaps.length ? gaps.join(' | ') : `${coverage.declared} plugins`);

  // Asking for help does no work, even on the command that removes everything.
  const uninstallHelp = run(bin, ['uninstall', '--help'], { cwd: project });
  check('uninstall --help prints help', uninstallHelp.code === 0 && uninstallHelp.out.includes('--purge'));
  check('uninstall --help removes nothing', fs.existsSync(path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'auth', 'plugin.json')));
  const typo = run(bin, ['uninstall', '--hlep'], { cwd: project });
  check('uninstall refuses a mistyped option', typo.code !== 0 && fs.existsSync(path.join(home, '.agent', 'skills', 'total-recall', 'plugins', 'auth', 'plugin.json')));

  // A plugin that answers for itself still gives its full help from a fresh install.
  const secretHelp = run(bin, ['auth', 'secret', '--help'], { cwd: project });
  check('auth secret --help lists its commands', secretHelp.code === 0 && secretHelp.out.includes('rotate'));

  // The installed gate answers in each harness's own shape: no receipt, so a real write is refused.
  const denied = {
    claude: { tool_name: 'Write', tool_input: { file_path: 'a' }, hook_event_name: 'PreToolUse' },
    codex: { tool_name: 'Bash', tool_input: { command: 'touch a' }, hook_event_name: 'PreToolUse' },
    agy: { toolCall: { name: 'run_command', args: { CommandLine: 'touch a' } } },
    dsh: { tool_name: 'bash', tool_input: { command: 'touch a' }, hook_event_name: 'PreToolUse', tool_use_id: 'x' },
    hermes: { tool_name: 'terminal', tool_input: { command: 'touch a' }, hook_event_name: 'pre_tool_call' },
    pi: { event: 'tool_call', toolName: 'bash', input: { command: 'touch a' } },
    cursor: { tool_name: 'Shell', tool_input: { command: 'touch a' }, hook_event_name: 'preToolUse' },
    devin: { tool_name: 'exec', tool_input: { command: 'touch a' }, hook_event_name: 'PreToolUse' },
    grok: { toolName: 'Bash', toolInput: { command: 'touch a' }, hookEventName: 'PreToolUse' },
    openclaw: { event: 'before_tool_call', toolName: 'exec', params: { command: 'touch a' } },
  };
  const bare = path.join(root, 'bare');
  fs.mkdirSync(bare);
  for (const [harness, payload] of Object.entries(denied)) {
    const answer = run(bin, ['preflight', 'gate', '--harness', harness], { cwd: bare, input: JSON.stringify({ cwd: bare, ...payload }) });
    if (harness === 'agy') {
      let parsed = null;
      try { parsed = JSON.parse(answer.out); } catch {}
      const ok = answer.code === 0 && parsed?.decision === 'deny';
      check(`${harness} gate refuses work with no receipt`, ok, ok ? '' : `exit ${answer.code} out ${answer.out}`);
    } else {
      check(`${harness} gate refuses work with no receipt`, answer.code === 2, answer.code === 2 ? '' : `exit ${answer.code}`);
    }
  }
  verifyVaultsSurvive(bin);
  check('Codex delivery hooks remain unique after reinstallation',
    delivery.every(command => codexCommands().filter(entry => entry === command).length === 1));

  // Uninstall takes the gate out of every harness, so no fail-closed hook outlives Total Recall.
  // Only that step runs here: the rest of uninstall reaches this machine's crontab and processes.
  const hooksModule = pathToFileURL(path.join(fs.realpathSync(bin), '..', '..', 'src', 'core', 'harness-hooks.mjs')).href;
  const removal = run(process.execPath, ['--input-type=module', '-e', `const { removeHarnessHooks } = await import(${JSON.stringify(hooksModule)}); const result = await removeHarnessHooks({ projectRoot: process.cwd() }); process.exit(result.ok ? 0 : 1);`], { cwd: project });
  check('uninstall can remove every hook', removal.code === 0, removal.code === 0 ? '' : (removal.err || removal.out).trim().split('\n').slice(-3).join(' | '));
  check('Codex delivery hooks removed for uninstall', !fs.existsSync(codexSettings)
    || delivery.every(command => !codexCommands().includes(command)));
  for (const [harness, [parts, text]] of Object.entries(expected)) {
    const file = path.join(home, ...parts);
    const left = fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text);
    check(`${harness} hook removed for uninstall`, !left, left ? `still in ${parts.join('/')}` : '');
  }
  const unmounted = !fs.existsSync(patch) || !fs.readFileSync(patch, 'utf8').includes('dsh-hooks-claude-code');
  check('dsh hook bridge unmounted', unmounted);
  exitCode = failures.length ? 1 : 0;
  }
} catch (err) {
  console.error(`✖ ${err.message}`);
} finally {
  if (keep) console.log(`Kept ${root}`);
  else fs.rmSync(root, { recursive: true, force: true });
}
console.log(exitCode === 0 ? (storageOnly ? 'Packaged Storage acceptance passed.' : 'Fresh install sets up every harness, and installing leaves vaults intact.') : `Failed: ${failures.join(', ') || 'see above'}`);
process.exit(exitCode);
