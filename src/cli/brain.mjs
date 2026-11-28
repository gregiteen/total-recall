import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getBothBrains, resolveBrainDir, getGlobalAgentDir } from './agent-dir.mjs';

function printHelp() {  console.log(`
  total-recall brain — Manage brain layers, contexts, and registrations

  Usage: total-recall brain <command> [options]

  Commands:
    list [--json]              List the global and every registered project brain: name, paths,
                               on/off, and whether recall reads it from here (default)
    select <brain> [<brain>…]  Choose the brains recall reads from this directory: one or several,
                               by name, repo path, brain path, or "global". Saved until changed.
    select --all               Recall reads every brain that is switched on
    select --clear             Back to the default: the global brain and this directory's brain
    select [--json]            Show which brains recall reads from here
    on <brain>                 Switch a brain on  (name, repo path, brain path, or "global")
    off <brain>                Switch a brain off — recall never reads it, selected or not
    status                     Show the brain layers here and which brains recall reads

  Recall reads the global brain and this directory's project brain unless you select others.
  ON means "not excluded": an ON brain is read only when it is one of those two or selected.
  A selection is saved for the directory's project it was made in and changes nothing elsewhere.
  For one call: total-recall recall "<query>" --brain <name|path> [--brain …] | --all-brains.
  Selecting a brain only reads it. Nothing is written to, copied or merged between brains.
    relocate-global <dir> [--apply]
                               Move shared skills and the global brain to a new private directory
                               outside Git. Preview by default. Keep home access through a link.
    register <project-path>    Track any project path (full brain + registry)
    unregister <project-path>  Remove a project directory path from the registry
    ensure <project-path>      Ensure a full project brain layout + register
    import <vault-dir> --to <project-path> [--dry-run]
                               Import every memory node from another vault directory
                               (an archive or a retired brain) into that project's
                               brain through validated writes; existing slugs are kept

  Any repo works — pass absolute or relative paths you choose. No product defaults.

  Examples:
    npx total-recall brain register .
    npx total-recall brain register /path/to/any-app
    npx total-recall brain ensure ~/code/my-lib
    npx total-recall brain list
    npx total-recall brain list --json
    npx total-recall brain select global other-repo
    npx total-recall brain select --all
    npx total-recall brain select --clear
    npx total-recall brain off hermes-agent
    npx total-recall brain on global
    npx total-recall brain unregister /path/to/project
    npx total-recall brain import ~/Archive/old-brain/memory-vault --to ~/code/my-lib

  Skill multi-repo sync: registered projects + TR_SYNC_REPOS + skill track/--repo
  `);
}

export default async function brain(args) {
  const subcommand = args[0] || 'list';

  if (subcommand === '--help' || subcommand === '-h') {
    printHelp();
    return;
  }
  const globalAgentDir = getGlobalAgentDir();
  const globalBrainDir = path.join(globalAgentDir, 'skills', 'total-recall');
  const registryPath = path.join(globalBrainDir, 'config', 'project-registry.json');
  switch (subcommand.toLowerCase()) {
    case 'list':
      await handleList(registryPath, globalBrainDir, args.slice(1));
      break;
    case 'select':
      await handleSelect(args.slice(1), globalBrainDir);
      break;
    case 'status':
      await handleStatus();
      break;
    case 'relocate-global':
      await handleRelocateGlobal(args.slice(1));
      break;
    case 'register':
      await handleRegister(registryPath, args.slice(1));
      break;
    case 'unregister':
      await handleUnregister(registryPath, args.slice(1));
      break;
    case 'ensure':
      await handleEnsure(args.slice(1), globalBrainDir);
      break;
    case 'import':
      await handleImport(args.slice(1));
      break;
    case 'on':
    case 'off':
      await handleToggle(subcommand.toLowerCase() === 'on', args.slice(1), globalBrainDir);
      break;
    default:
      console.error(`  ⚠️  Unknown brain command: "${subcommand}". Run total-recall brain --help for details.`);
      process.exit(1);
  }
}

async function handleToggle(enabled, targetArgs, globalBrainDir) {
  const query = targetArgs.find((a) => !a.startsWith('-'));
  const verb = enabled ? 'on' : 'off';
  if (!query) {
    console.error(`  ⚠️  Usage: npx total-recall brain ${verb} <name | repo path | brain path | global>`);
    process.exit(1);
  }
  const { listLocalBrains, findLocalBrain, setBrainEnabled } = await import('../core/brain-registry.mjs');
  const brains = listLocalBrains({ globalBrainDir, activeProject: getBothBrains().project });
  const target = findLocalBrain(brains, query);
  if (!target) {
    console.error(`  ⚠️  No single brain matches "${query}". Known: ${brains.map((b) => b.name).join(', ')}`);
    process.exit(1);
  }
  setBrainEnabled(target.brainDir, enabled, { globalBrainDir });
  console.log(`  ✅ ${target.name} is now ${verb.toUpperCase()} (${target.brainDir})`);
  if (!enabled) console.log('     recall skips it until: npx total-recall brain on ' + target.name);
}

/** Let installed plugins set up what they own in the project (gates, for code-quality). Reports, never throws. */
async function provisionAndReport(projectRoot) {
  try {
    const { provisionProject } = await import('../core/project-provisioning.mjs');
    for (const result of await provisionProject(projectRoot)) {
      if (result.status === 'ok') console.log(`  ✅ ${result.plugin}: ${result.summary}`);
      else if (result.status === 'failed') console.error(`  ⚠️  ${result.plugin} could not provision this project: ${result.summary}`);
    }
  } catch (err) {
    console.error(`  ⚠️  Plugin provisioning failed: ${err.message}`);
  }
}

async function handleEnsure(targetArgs, globalBrainDir) {
  const targetPath = targetArgs[0];
  if (!targetPath) {
    console.error('  ⚠️  Usage: npx total-recall brain ensure <project-path>');
    process.exit(1);
  }
  const { ensureFullProjectBrain, inspectProjectBrain } = await import('../core/project-brain.mjs');
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    console.error(`  ⚠️  Not found: ${abs}`);
    process.exit(1);
  }
  const result = ensureFullProjectBrain(abs, {
    globalBrainDir,
    tags: ['project-brain', 'full-brain'],
  });
  const health = inspectProjectBrain(abs);
  const { ensureProjectGitignore } = await import('./init.mjs');
  const ignored = ensureProjectGitignore(abs);
  await provisionAndReport(abs);
  console.log(`\n  ✅ Full project brain ready`);
  console.log(`     Repo:  ${result.repoRoot}`);
  console.log(`     Brain: ${result.brainDir}`);
  console.log(`     complete=${health.complete} full_brain=${health.full_brain}`);
  console.log(`     directories created +${result.dirs_created}`);
  if (ignored.length) console.log(`     .gitignore +${ignored.length} brain-state exclusions`);
  console.log('');
}



/** Every brain with what recall reads from here. One listing for text, JSON and select. */
async function describeBrains(globalBrainDir) {
  const { resolveRecallBrains } = await import('../core/brain-selection.mjs');
  const resolved = resolveRecallBrains({ globalBrainDir, project: getBothBrains().project });
  const read = new Set(resolved.targets.map((t) => t.brainDir));
  const known = [...resolved.brains,
    ...[...resolved.targets, ...resolved.skipped].filter((t) => !resolved.brains.some((b) => b.brainDir === t.brainDir))];
  return {
    source: resolved.source,
    unknown: resolved.unknown,
    brains: known.map((b) => ({ name: b.name, kind: b.kind, path: b.root, brain_path: b.brainDir,
      state: b.enabled ? 'on' : 'off', enabled: b.enabled, active: b.active, exists: b.exists,
      nodes: b.nodes, recall_reads: read.has(b.brainDir) })),
  };
}

function printRecallReads(view) {
  const names = view.brains.filter((b) => b.recall_reads).map((b) => b.name);
  const why = view.source === 'selection' ? 'saved selection' : 'default: global and this directory';
  console.log(`  🔎 Recall reads from here (${why}): ${names.length > 8 ? `${names.length} brains` : names.join(', ') || 'no brain'}`);
  for (const dir of view.unknown) console.log(`     ⚠️  Selected brain not found: ${dir}`);
  console.log('     Change it: total-recall brain select <brain>… | --all | --clear');
  console.log('');
}

async function handleSelect(targetArgs, globalBrainDir) {
  const json = targetArgs.includes('--json');
  const flags = targetArgs.filter((a) => a.startsWith('-'));
  const queries = targetArgs.filter((a) => !a.startsWith('-'));
  const bad = flags.find((f) => !['--json', '--all', '--clear'].includes(f));
  if (bad || (flags.includes('--all') && flags.includes('--clear')) ||
    (queries.length && (flags.includes('--all') || flags.includes('--clear')))) {
    console.error('  ⚠️  Usage: npx total-recall brain select <brain> [<brain>…] | --all | --clear | (nothing, to show it) [--json]');
    process.exit(1);
  }
  const { findBrain, selectionScope, writeBrainSelection } = await import('../core/brain-selection.mjs');
  const { listLocalBrains, readBrainToggles } = await import('../core/brain-registry.mjs');
  const project = getBothBrains().project;
  const scope = selectionScope({ globalBrainDir, project });
  if (flags.includes('--clear')) writeBrainSelection(scope, null, { globalBrainDir });
  else if (flags.includes('--all')) writeBrainSelection(scope, { all: true }, { globalBrainDir });
  else if (queries.length) {
    const brains = listLocalBrains({ globalBrainDir, activeProject: project });
    const toggles = readBrainToggles(globalBrainDir);
    const chosen = queries.map((query) => findBrain(brains, query, { toggles }));
    const missing = queries.filter((_, i) => !chosen[i]);
    if (missing.length) {
      console.error(`  ⚠️  No single brain matches: ${missing.map((m) => `"${m}"`).join(', ')}. Known: ${brains.map((b) => b.name).join(', ')}`);
      process.exit(1);
    }
    writeBrainSelection(scope, { brains: chosen.map((b) => b.brainDir) }, { globalBrainDir });
  }
  const view = await describeBrains(globalBrainDir);
  if (json) {
    console.log(JSON.stringify({ scope, source: view.source, unknown: view.unknown,
      brains: view.brains.filter((b) => b.recall_reads) }, null, 2));
    return;
  }
  console.log('');
  printRecallReads(view);
  for (const b of view.brains.filter((x) => x.recall_reads)) console.log(`     • ${b.name}  ${b.brain_path}`);
  const off = view.brains.filter((b) => !b.enabled && !b.recall_reads);
  if (view.source === 'selection' && off.length) console.log(`     Switched off, never read: ${off.map((b) => b.name).join(', ')}`);
  console.log('');
}

async function handleList(registryPath, globalBrainDir, listArgs = []) {
  const view = await describeBrains(globalBrainDir);
  if (listArgs.includes('--json')) {
    console.log(JSON.stringify(view.brains, null, 2));
    return;
  }
  const reads = new Set(view.brains.filter((b) => b.recall_reads).map((b) => b.brain_path));
  const brains = getBothBrains();
  const activeProjectDir = brains.project ? brains.project.brainDir : null;
  const { isBrainEnabled, readBrainToggles } = await import('../core/brain-registry.mjs');
  const toggles = readBrainToggles(globalBrainDir);
  const state = (dir) => (isBrainEnabled(dir, { toggles }) ? ' [ON]' : ' ⏸ [OFF]') + (reads.has(path.resolve(dir)) ? ' 🔎 [RECALL READS]' : '');

  console.log('\n  🧠 Active Total Recall Brain Registry:\n');

  // Print Global Brain
  let globalCount = 0;
  const globalVault = path.join(globalBrainDir, 'memory-vault');
  if (fs.existsSync(globalVault)) {
    globalCount = countMdFiles(globalVault);
  }
  const isGlobalActive = !activeProjectDir;
  const activeGlobalMarker = isGlobalActive ? ' ⭐️ [ACTIVE]' : '';
  console.log(`  🌐 Global Brain${state(globalBrainDir)}${activeGlobalMarker}`);
  console.log(`     ├── Path:  ${globalBrainDir}`);
  console.log(`     └── Nodes: ${globalCount} compiled SSSS memory nodes`);
  console.log('');

  // Print Project Brains
  if (fs.existsSync(registryPath)) {
    try {
      const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (registry.length === 0) {
        console.log('  📁 No registered project brains yet. Run `total-recall brain register .` to track one.');
        console.log('');
        printRecallReads(view);
        return;
      }

      console.log(`  📁 Registered Project Brains (${registry.length}):`);
      for (const project of registry) {
        const isActive = activeProjectDir && path.resolve(activeProjectDir) === path.resolve(project.brainDir);
        const marker = isActive ? ' ⭐️ [ACTIVE]' : '';
        const exists = fs.existsSync(project.brainDir);
        const existsLabel = exists ? '' : ' ⚠️ [NOT FOUND]';
        const projectVault = path.join(project.brainDir, 'memory-vault');
        const nodeCount = exists ? countMdFiles(projectVault) : 0;

        console.log(`     ├── 📄 ${project.name}${state(project.brainDir)}${marker}${existsLabel}`);
        console.log(`     │   ├── Root:  ${project.path}`);
        console.log(`     │   ├── Brain: ${project.brainDir}`);
        console.log(`     │   └── Nodes: ${nodeCount} memory nodes`);
      }
    } catch (err) {
      console.error(`  ⚠️  Failed to read project registry: ${err.message}`);
    }
  } else {
    console.log('  📁 No registered project brains yet. Run `total-recall brain register .` to track one.');
  }
  console.log('');
  printRecallReads(view);
}

async function handleRelocateGlobal(args) {
  if (args.includes('--help') || args.includes('-h')) return printHelp();
  const [destination, ...flags] = args;
  if (!destination || destination.startsWith('-') || flags.some(flag => !['--apply', '--json'].includes(flag))) {
    throw new Error('Usage: total-recall brain relocate-global <dir> [--apply] [--json]');
  }
  if (process.env.AGENT_DIR || process.env._TR_TEST_AGENT_DIR) {
    throw new Error('Global relocation requires the default home agent directory');
  }
  const { relocateGlobalSkills } = await import('../core/global-brain-relocation.mjs');
  const requested = destination.startsWith('~/') ? path.join(os.homedir(), destination.slice(2)) : destination;
  const result = relocateGlobalSkills(requested, { apply: flags.includes('--apply') });
  if (flags.includes('--json')) return console.log(JSON.stringify(result));
  if (result.status === 'planned') console.log(`Would move ${result.source} to ${result.target}. Pass --apply to move it.`);
  else console.log(`Shared skills at ${result.target} are available through ${result.source}.`);
}

async function handleStatus() {
  const brains = getBothBrains();

  console.log('\n  🧠 Active Brain Context Status:\n');
  
  console.log(`  Current Working Dir: ${process.cwd()}`);
  
  if (brains.global) {
    console.log(`  🌐 Global Layer:`);
    console.log(`     ├── Resolved Path:  ${brains.global.brainDir}`);
    if (fs.existsSync(brains.global.brainDir)) {
      const storage = fs.realpathSync(brains.global.brainDir);
      if (storage !== brains.global.brainDir) console.log(`     ├── Storage Path:   ${storage}`);
    }
    console.log(`     └── Status:         Initialized & Available`);
  } else {
    console.log(`  🌐 Global Layer:       ⚠️  Not Resolved`);
  }
  if (brains.project) {
    console.log(`  📁 Project Layer:`);
    console.log(`     ├── Resolved Path:  ${brains.project.brainDir}`);
    console.log(`     ├── Project Root:   ${path.dirname(brains.project.agentDir)}`);
    console.log(`     └── Status:         ACTIVE (Cascades over Global)`);
  } else {
    console.log(`  📁 Project Layer:       None Detected (Context defaults fully to Global)`);
  }
  console.log('');
  printRecallReads(await describeBrains(path.join(getGlobalAgentDir(), 'skills', 'total-recall')));
}

async function handleRegister(registryPath, targetArgs) {
  const targetPath = targetArgs[0];
  if (!targetPath) {
    console.error('  ⚠️  Missing project path. Usage: npx total-recall brain register <any-project-path>');
    console.error('     Works with any repo you choose (absolute or relative).');
    process.exit(1);
  }

  const absoluteRoot = path.resolve(
    targetPath.startsWith('~/')
      ? path.join(os.homedir(), targetPath.slice(2))
      : targetPath === '~'
        ? os.homedir()
        : targetPath,
  );
  if (!fs.existsSync(absoluteRoot) || !fs.statSync(absoluteRoot).isDirectory()) {
    console.error(`  ⚠️  Directory not found: "${absoluteRoot}"`);
    process.exit(1);
  }

  // Full project brain for any user repo (vault, sessions, registry, …)
  try {
    const { ensureFullProjectBrain } = await import('../core/project-brain.mjs');
    const globalBrainDir = path.join(getGlobalAgentDir(), 'skills', 'total-recall');
    ensureFullProjectBrain(absoluteRoot, {
      name: path.basename(absoluteRoot),
      tags: ['user-repo', 'full-brain', 'project-brain'],
      globalBrainDir,
      register: true,
    });
    console.log(`  ✅ Full project brain ready at ${path.join(absoluteRoot, '.agent', 'skills', 'total-recall')}`);
    // A registered repo carries a brain whose config holds a live PAT; keep it
    // out of git the same way `init --project` does.
    const { ensureProjectGitignore } = await import('./init.mjs');
    const ignored = ensureProjectGitignore(absoluteRoot);
    if (ignored.length) console.log(`  ✅ .gitignore +${ignored.length} brain-state exclusions`);
    await provisionAndReport(absoluteRoot);
  } catch (err) {
    console.error(`  ⚠️  Could not fully provision brain layout: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const brainDir = path.join(absoluteRoot, '.agent', 'skills', 'total-recall');
  const name = path.basename(absoluteRoot);

  // Ensure registry folder exists
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });

  let registry = [];
  if (fs.existsSync(registryPath)) {
    try {
      registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    } catch {
      registry = [];
    }
  }

  // Check if already exists
  const existingIndex = registry.findIndex(p => path.resolve(p.path) === absoluteRoot);
  const nowStr = new Date().toISOString();

  if (existingIndex !== -1) {
    registry[existingIndex].brainDir = brainDir;
    registry[existingIndex].name = name;
  } else {
    registry.push({
      name,
      path: absoluteRoot,
      brainDir,
      registered_at: nowStr
    });
  }

  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');
  console.log(`  ✅ Successfully registered project brain: "${name}"`);
  console.log(`     ├── Root:  ${absoluteRoot}`);
  console.log(`     └── Brain: ${brainDir}`);
}

async function handleUnregister(registryPath, targetArgs) {
  const targetPath = targetArgs[0];
  if (!targetPath) {
    console.error('  ⚠️  Missing project path. Usage: npx total-recall brain unregister <project-path>');
    process.exit(1);
  }

  const absoluteRoot = path.resolve(targetPath);
  if (!fs.existsSync(registryPath)) {
    console.log('  ℹ️  No project registry exists yet.');
    return;
  }

  let registry = [];
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  } catch {
    console.error('  ⚠️  Failed to read project registry.');
    process.exit(1);
  }

  const beforeLen = registry.length;
  registry = registry.filter(p => path.resolve(p.path) !== absoluteRoot);

  if (registry.length === beforeLen) {
    console.log(`  ℹ️  Path not registered: "${absoluteRoot}"`);
    return;
  }

  fs.writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8');
  console.log(`  ✅ Successfully unregistered project: "${absoluteRoot}"`);
}

/**
 * Import memory nodes from a vault directory into a project's brain.
 *
 * The source is read, never written: an archived brain, or the vault of a brain
 * being retired. Every node goes through the validated SSSS write path at the
 * same vault-relative path, so the target's event log records each one. A slug
 * the target already holds is left alone, which makes a rerun safe.
 */
async function handleImport(targetArgs) {
  const toIdx = targetArgs.indexOf('--to');
  const source = targetArgs.find((a, i) => !a.startsWith('-') && i !== toIdx + 1);
  const target = toIdx !== -1 ? targetArgs[toIdx + 1] : null;
  const dryRun = targetArgs.includes('--dry-run');
  if (!source || !target) {
    console.error('  ⚠️  Usage: npx total-recall brain import <vault-dir> --to <project-path> [--dry-run]');
    process.exit(1);
  }
  const sourceDir = path.resolve(source);
  const projectRoot = path.resolve(target);
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    console.error(`  ⚠️  Source vault not found: ${sourceDir}`);
    process.exit(1);
  }
  const vaultDir = path.join(projectRoot, '.agent', 'skills', 'total-recall', 'memory-vault');
  if (!fs.existsSync(vaultDir)) {
    console.error(`  ⚠️  No project brain at ${projectRoot}. Run: npx total-recall brain register ${projectRoot}`);
    process.exit(1);
  }
  if (path.resolve(sourceDir) === path.resolve(vaultDir)) {
    console.error('  ⚠️  Source and target are the same vault.');
    process.exit(1);
  }
  const { loadNodes } = await import('../core/vault.mjs');
  const { writeNodeValidatedAsync } = await import('../core/validated-write.mjs');
  const existing = new Set(loadNodes(vaultDir).map(n => n.slug));
  let imported = 0, skipped = 0;
  const failed = [];
  for (const node of loadNodes(sourceDir)) {
    if (existing.has(node.slug)) { skipped++; continue; }
    const rel = path.relative(sourceDir, node._filePath).split(path.sep).join('/');
    if (dryRun) { imported++; continue; }
    const { _filePath, _filepath, ...clean } = node;
    const result = await writeNodeValidatedAsync(clean, vaultDir, { path: rel });
    if (result.success) { imported++; existing.add(node.slug); }
    else failed.push(`${rel}: ${result.validation?.errors?.join('; ') || result.error}`);
  }
  const verb = dryRun ? 'Would import' : 'Imported';
  console.log(`  ${failed.length ? '⚠️ ' : '✅'} ${verb} ${imported} node(s) into ${vaultDir}; ${skipped} already present`);
  for (const line of failed) console.error(`     ✗ ${line}`);
  if (failed.length) process.exitCode = 1;
}

function countMdFiles(dir) {
  if (!fs.existsSync(dir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      count += countMdFiles(path.join(dir, entry.name));
    } else if (entry.name.endsWith('.md')) {
      count++;
    }
  }
  return count;
}
