import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { resolveAgentDir, resolveBrainDir, parseLayerFlag } from './agent-dir.mjs';
import {
  registerSkill,
  listRegistered,
  listInstalls,
  deploySkill,
  skillStatus,
  syncLocalSkillsToRegistry,
  unregisterSkill,
  resolveRegistryPath,
  syncAllSkillsTwoWay,
  syncSkillTwoWay,
  discoverAllSkills,
  pushAllSkills,
  pullAllSkills,
  loadKnownRepoRoots,
  parseSyncReposEnv,
  trackRepo,
  normalizeRepoPaths,
} from '../core/skills-registry.mjs';

// Helper to resolve agent directories dynamically
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../');

export function resolveSkillScriptPath(scriptName, { agentDir = resolveAgentDir(), root = ROOT } = {}) {
  // skill-deploy module (TR_CORE_FOCUS); keep legacy nested-skill paths for old brains.
  const candidates = [
    path.join(agentDir, 'skills', 'total-recall', 'modules', 'skill-deploy', 'scripts', scriptName),
    path.join(root, 'scaffold', '.agent', 'skills', 'total-recall', 'modules', 'skill-deploy', 'scripts', scriptName),
    path.join(agentDir, 'skills', 'total-recall', 'skills', 'skill', 'scripts', scriptName),
    path.join(root, 'scaffold', '.agent', 'skills', 'total-recall', 'skills', 'skill', 'scripts', scriptName),
  ];
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) {
    throw new Error(`Could not find bundled skill helper "${scriptName}". Checked: ${candidates.join(', ')}`);
  }
  return found;
}

async function importSkillScript(scriptName, options) {
  return import(pathToFileURL(resolveSkillScriptPath(scriptName, options)).href);
}

function printHelp() {
  console.log(`
  total-recall skill — Skills registry, install, and cross-repo deploy

  Usage: total-recall skill <command> [options]

  Install / local:
    find <query>          Search skills.sh registry (sorted by installs)
    install <package>     Download skill, security scan, compile, auto-register (alias: load, add)
    create <name>         Scaffold a new skill folder (alias: new) [--docs-url <url>]
    edit <name>           Open local SKILL.md in $EDITOR
    scan <name>           Security audit on installed skill dir
    list                  List local brain skills with SKILL.md (alias: ls)
    remove <name>         Delete skill from brain skills dir (alias: rm)
    publish <name>        Publish and share your skill to the skills.sh open registry
    generate-expert       Auto-generate repo-expert SKILL.md from codebase analysis
    optimize             Audit/split oversized skills; explicit --skill or --root required

  Registry / deploy / multi-repo sync (TR_CORE_FOCUS):
    register <path|name>  Add skill to global skills-registry (from path or local name)
    registry              List catalog entries in skills-registry/index.yaml
    deploy <id>           Copy skill into a repo (.agent/skills/<id>/) and record install map
    refresh-platform <id> Plan shipped platform skill refresh (--global or --repo <existing-root>).
                          Apply with --apply --source-hash <plan-hash>; preserves authored wrapper,
                          records immutable core provenance, rejects drift. Default writes nothing.
    status [id]           Registry + install map + drift (omit id = summary)
    links [--repo <path>] Check skill links. --archive <relative-path> preserves a dangling entry.
                          --use-shared <name> links a portable skill and archives the prior entry.
    config <id> …         Repo-layer config from core/config.schema.json (get|set|unset|rebuild|import|check|
                          validate|schema, <collection> list|add|remove, detect, init)
    sync-registry         Register all local brain skills into the catalog
    unregister <id>       Remove catalog entry (does not delete repo copies)
    track <path>          Track any repo (full project brain + registry) for skill sync
    discover              Scan tracked / --repo / cwd repos for skills
    sync [id]             Two-way sync skill(s) across those repos
    push                  One-way: catalog/source → all installs
    pull                  One-way: prefer installs → source → fan-out

  deploy options:
    --repo <path>         Target repository root (default: cwd)
    --adapt               Rewrite description with openwiki + package.json stack signals
    --route-core          Link preserved wrapper to a layered portable core
    --dry-run             Report deployment actions without writes
    --force               Replace existing destination

  discover / sync options (any user repos — no hardcoded paths):
    --repo <path>         Include this repo (repeatable). Works with absolute or relative paths
    --register            Permanently track --repo paths (project registry + full brain)
    --ensure-brains       Ensure full TR brain layout on all known roots
    --prefer newest|registry|install   Sync winner policy (default: newest)
    --dry-run             Show actions without writing
    --include-core        Also sync total-recall core skill (off by default)
    --skip-discover       Do not re-scan repos before sync

  How any repo is included:
    1. npx total-recall skill track /path/to/any-repo
       (or: brain register /path && brain ensure /path)
    2. One-shot: skill discover --repo /path --register
    3. Env: TR_SYNC_REPOS="/path/a:/path/b"
    4. cwd is auto-included when it looks like a project

  Options:
    --global              Target the global brain (~/.agent)
    --project             Target the current repo's project brain
    --help, -h            Show this help menu

  Examples:
    npx total-recall skill track .
    npx total-recall skill track /path/to/my-app
    npx total-recall skill discover --repo /path/to/app1 --repo /path/to/app2 --register
    npx total-recall skill sync --repo /path/to/app1 --repo /path/to/app2
    npx total-recall skill deploy my-skill --repo /path/to/my-app --adapt
    npx total-recall skill sync --prefer newest
`);
}

/** Collect all --repo <path> values from argv */
function parseRepoFlags(args) {
  const repos = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repo' && args[i + 1]) {
      repos.push(args[++i]);
    }
  }
  return repos;
}

function parseFlagValue(args, flag) {
  const i = args.indexOf(flag);
  if (i === -1) return null;
  return args[i + 1] || null;
}

export function scaffoldSkill(target, { skillsDir, docsUrl } = {}) {
  if (!target) {
    throw new Error('You must specify a skill name to create.');
  }

  if (!/^[a-z][a-z0-9-]{1,63}$/.test(target)) {
    throw new Error('Invalid skill name. Must be lowercase kebab-case (e.g. my-awesome-skill).');
  }

  const newSkillDir = path.join(skillsDir, target);
  if (fs.existsSync(newSkillDir)) {
    throw new Error(`Skill directory already exists: ${newSkillDir}`);
  }

  fs.mkdirSync(newSkillDir, { recursive: true });

  const folders = ['scripts', 'references', 'evals', 'subagents'];
  for (const f of folders) {
    fs.mkdirSync(path.join(newSkillDir, f), { recursive: true });
    fs.writeFileSync(path.join(newSkillDir, f, '.gitkeep'), '', 'utf8');
  }

  const formattedTitle = target.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  const docsRef = docsUrl ? `* Core specifications or API documentation: ${docsUrl}` : '* Core specifications or official API documentation';

  // Write template SKILL.md
  const skillMdContent = `---
type: skill
name: ${target}
description: "Use this skill when [TRIGGER CONDITION]. MANDATORY: You MUST read the full SKILL.md file before executing."
schema_version: 2
---

# ${formattedTitle} Skill

Provide a high-level explanation of the skill's capabilities and context.

## Core Directives

1. Check current official documentation online before executing non-trivial actions (do not rely on outdated training memory).
2. Step-by-step procedural instruction
3. Concrete action rule
4. Pitfalls to avoid

## References

${docsRef}
`;
  fs.writeFileSync(path.join(newSkillDir, 'SKILL.md'), skillMdContent, 'utf8');

  // Write template evals.json
  const evalsJsonContent = [
    {
      "name": "frontmatter-has-name",
      "assertion": "SKILL.md YAML frontmatter contains a 'name' field",
      "severity": "error"
    },
    {
      "name": "description-is-trigger-optimized",
      "assertion": "description field starts with 'Use this skill when'",
      "severity": "warning"
    },
    {
      "name": "core-directives-starts-with-online-docs-check",
      "assertion": "First core directive requires checking current official documentation online",
      "severity": "error"
    },
    {
      "name": "no-empty-directories",
      "assertion": "All required directories contain at least one non-.gitkeep file",
      "severity": "error"
    }
  ];
  fs.writeFileSync(path.join(newSkillDir, 'evals', 'evals.json'), JSON.stringify(evalsJsonContent, null, 2), 'utf8');

  return { skillDir: newSkillDir, skillMdContent };
}

export default async function skillCli(args) {
  // This maintenance path needs explicit original scope flags and must not
  // resolve/init a selected brain or consult a mutable registry.
  if (args[0] === 'refresh-platform' && !args.includes('--help') && !args.includes('-h')) {
    try {
      const { runPlatformRefresh } = await import('./skill-platform.mjs');
      return runPlatformRefresh(args.slice(1));
    } catch (error) { console.error(error.message); process.exitCode = 1; return; }
  }
  const { layer, remainingArgs } = parseLayerFlag(args);
  if (remainingArgs[0] === 'optimize') {
    const { runSkillOptimize } = await import('./skill-optimize.mjs');
    try { process.exitCode = runSkillOptimize(remainingArgs.slice(1)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
    return;
  }
  if (remainingArgs[0] === 'config') {
    // Repo-layer config is per repository; it needs no brain resolution.
    const repoAt = remainingArgs.indexOf('--repo');
    const repoRoot = repoAt === -1 ? process.cwd() : remainingArgs[repoAt + 1];
    const rest = repoAt === -1 ? remainingArgs : remainingArgs.filter((_, i) => i !== repoAt && i !== repoAt + 1);
    const skillId = rest[1];
    if (!skillId || !repoRoot) {
      console.error('❌ Usage: total-recall skill config <id> <config|detect|init|collection> … [--repo <path>] [--json]');
      process.exitCode = 2;
      return;
    }
    const { runSkillConfig } = await import('./skill-config.mjs');
    const verbArgs = rest.slice(2);
    // `skill config <id> get x` reads as the config verb; `skill config <id> detect` stays a verb.
    const normalized = ['get', 'set', 'unset', 'validate', 'schema', 'rebuild', 'import', 'check'].includes(verbArgs[0]) ? ['config', ...verbArgs] : verbArgs;
    await runSkillConfig(skillId, normalized, { repoRoot });
    return;
  }
  if (remainingArgs.length === 0 || remainingArgs.includes('--help') || remainingArgs.includes('-h')) {
    printHelp();
    return;
  }
  if (remainingArgs[0] === 'links') {
    const { manageSkillLinks } = await import('./skill-links.mjs');
    return manageSkillLinks(remainingArgs.slice(1), layer);
  }

  let agentDir;
  let brainDir;
  try {
    agentDir = resolveAgentDir(layer);
    brainDir = resolveBrainDir(layer);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    process.exit(1);
  }
  const skillsDir = path.join(agentDir, 'skills');
  const command = remainingArgs[0];

  if (command === 'find') {
    const query = remainingArgs[1];
    if (!query) {
      console.error('❌ You must provide a search query.');
      console.error('Usage: npx total-recall skill find <query>');
      process.exit(1);
    }

    try {
      const { searchAndSort } = await importSkillScript('find-skills.mjs', { agentDir });
      const results = searchAndSort(query);

      if (results.length === 0) {
        console.log('\nℹ️  No matching skills found on skills.sh.');
        return;
      }

      console.log('\n✨ --- SKILLS.SH REGISTRY SEARCH RESULTS (Sorted by Installs) --- ✨\n');

      const nameHeader = 'SKILL PACKAGE';
      const installsHeader = 'INSTALLS';
      const urlHeader = 'REGISTRY URL';

      let maxNameLen = nameHeader.length;
      let maxInstallsLen = installsHeader.length;

      for (const r of results) {
        if (r.name.length > maxNameLen) maxNameLen = r.name.length;
        if (r.installsStr.length > maxInstallsLen) maxInstallsLen = r.installsStr.length;
      }

      const divider = '-'.repeat(maxNameLen + maxInstallsLen + 35);
      console.log(divider);
      console.log(
        `${nameHeader.padEnd(maxNameLen)}   | ${installsHeader.padEnd(maxInstallsLen)}   | ${urlHeader}`
      );
      console.log(divider);

      for (const r of results) {
        console.log(
          `${r.name.padEnd(maxNameLen)}   | ${r.installsStr.padEnd(maxInstallsLen)}   | ${r.url}`
        );
      }

      console.log(divider);
      console.log(`💡 Tip: To install any skill, run: npx total-recall skill install <package-name>\n`);
    } catch (err) {
      console.error('❌ Error executing search:', err.message);
      process.exit(1);
    }
  }

  else if (command === 'install' || command === 'add' || command === 'load') {
    const pkg = remainingArgs[1];
    if (!pkg) {
      console.error('❌ You must provide a skill package to load.');
      console.error('Usage: npx total-recall skill load <owner/repo@skill>');
      process.exit(1);
    }

    try {
      const { installSkill, inferSkillName, installedSkillCandidates } = await importSkillScript('install-skill.mjs', { agentDir });
      const res = installSkill(pkg, { cwd: process.cwd(), agentDir });
      if (!res.success) {
        process.exit(1);
      }
      // Auto-register installed skill into global catalog when discoverable
      try {
        const candidates = installedSkillCandidates(pkg, { cwd: process.cwd(), agentDir }).filter((p) =>
          fs.existsSync(path.join(p, 'SKILL.md')),
        );
        const name = inferSkillName(pkg);
        const hit = candidates[0] || (name && fs.existsSync(path.join(skillsDir, name, 'SKILL.md'))
          ? path.join(skillsDir, name)
          : null);
        if (hit) {
          const entry = registerSkill(brainDir, hit, {
            source: pkg,
            source_type: 'registry',
          });
          console.log(`📇 Registered in catalog: ${entry.id} → ${resolveRegistryPath(brainDir)}`);

          // Trigger universal sync
          console.log(`🌍 Triggering universal sync for ${entry.id}...`);
          const syncResult = syncSkillTwoWay(brainDir, entry.id, { prefer: 'registry' });
          if (syncResult.actions?.length) {
            console.log(`   ✅ Synced ${entry.id} to ${syncResult.actions.length} locations`);
          } else {
            console.log(`   ✅ Universal sync complete (no new copies needed)`);
          }
        }
      } catch (regErr) {
        console.warn(`⚠️  Installed but registry update/sync skipped: ${regErr.message}`);
      }
      const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
      if (!await autoCompileSurfaces({ layer, force: true })) process.exitCode = 1;
    } catch (err) {
      console.error('❌ Loading skill failed:', err.message);
      process.exit(1);
    }
  }

  else if (command === 'scan') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ You must specify a local skill directory to scan.');
      console.error('Usage: npx total-recall skill scan <skill-name>');
      process.exit(1);
    }

    const targetDir = path.resolve(skillsDir, target);

    try {
      const { runScan } = await importSkillScript('scan-skill.mjs', { agentDir });
      const result = runScan(targetDir);
      process.exit(result.success ? 0 : 1);
    } catch (err) {
      console.error('❌ Audit execution failed:', err.message);
      process.exit(1);
    }
  }

  else if (command === 'list' || command === 'ls') {
    if (!fs.existsSync(skillsDir)) {
      console.log('No skills registry directory initialized yet.');
      return;
    }

    // Only list packages with SKILL.md (real agent skills). Skip modules/, etc.
    const dirs = fs.readdirSync(skillsDir).filter((d) => {
      const skillPath = path.join(skillsDir, d);
      if (!fs.statSync(skillPath).isDirectory()) return false;
      return fs.existsSync(path.join(skillPath, 'SKILL.md'));
    });

    if (dirs.length === 0) {
      console.log('No installed skills found in the active brain.');
      return;
    }

    console.log('\n📦 Installed Skills (SKILL.md present):');
    console.log('------------------------------------------------------------');
    for (const d of dirs) {
      const note = d === 'total-recall' ? ' [TR core skill]' : '';
      console.log(` • ${d.padEnd(20)}${note}`);
    }
    console.log('------------------------------------------------------------\n');
  }

  else if (command === 'remove' || command === 'rm') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ You must specify a skill name to remove.');
      console.error('Usage: npx total-recall skill remove <skill-name>');
      process.exit(1);
    }

    const targetDir = path.join(skillsDir, target);
    if (!fs.existsSync(targetDir)) {
      console.error(`❌ Skill "${target}" not found at ${targetDir}`);
      process.exit(1);
    }

    console.log(`🗑️  Removing skill "${target}"...`);
    fs.rmSync(targetDir, { recursive: true, force: true });
    console.log('✅ Skill files deleted successfully.');

    // Hot-recompile shims to strip the removed rules
    const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
    if (!await autoCompileSurfaces({ layer, force: true })) process.exitCode = 1;
  }

  else if (command === 'create' || command === 'new') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ You must specify a skill name to create.');
      console.error('Usage: npx total-recall skill create <skill-name> [--docs-url <url>]');
      process.exit(1);
    }

    const docsUrlIdx = remainingArgs.indexOf('--docs-url');
    const docsUrl = docsUrlIdx !== -1 && remainingArgs[docsUrlIdx + 1] ? remainingArgs[docsUrlIdx + 1] : null;

    console.log(`📁 Scaffolding skill folder structure for "${target}"...`);
    try {
      const { skillDir } = scaffoldSkill(target, { skillsDir, docsUrl });
      console.log(`✨ Skill "${target}" successfully created and SSSS-scaffolded!`);
      console.log(`📍 Path: ${skillDir}`);
      console.log(`🌐 First step: Check current official documentation online before authoring directives.`);
      console.log(`💡 Next steps: Edit SKILL.md with verified directives and add your automation scripts.`);
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  }

  else if (command === 'edit') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ You must specify a skill name to edit.');
      console.error('Usage: npx total-recall skill edit <skill-name>');
      process.exit(1);
    }

    const skillPath = path.join(skillsDir, target, 'SKILL.md');
    if (!fs.existsSync(skillPath)) {
      console.error(`❌ Skill "${target}" not found at ${skillPath}`);
      process.exit(1);
    }

    const { skillWriteDecision } = await import('../core/skill-write-gate.mjs');
    const guard = await skillWriteDecision([skillPath], process.cwd());
    if (guard?.allow === false) {
      console.error(guard.message);
      process.exit(2);
    }

    const editor = process.env.EDITOR || 'vi';
    console.log(`📝 Opening skill "${target}" in ${editor}...`);
    const { spawnSync: ss } = await import('node:child_process');
    const child = ss(editor, [skillPath], { stdio: 'inherit' });
    process.exit(child.status || 0);
  }

  // ─── Registry / deploy ──────────────────────────────────────────────────────

  else if (command === 'register') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ Usage: total-recall skill register <path-or-local-name>');
      process.exit(1);
    }
    try {
      let skillPath = path.resolve(target);
      if (!fs.existsSync(path.join(skillPath, 'SKILL.md'))) {
        skillPath = path.join(skillsDir, target);
      }
      const entry = registerSkill(brainDir, skillPath, {
        source: target,
        source_type: fs.existsSync(path.resolve(target)) ? 'path' : 'local',
        authoritative_scope: true,
      });
      console.log(`\n  ✅ Registered: ${entry.id}`);
      console.log(`     version=${entry.version} hash=${entry.content_hash}`);
      console.log(`     catalog: ${resolveRegistryPath(brainDir)}\n`);
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  }

  else if (command === 'registry') {
    const entries = listRegistered(brainDir);
    if (!entries.length) {
      console.log(`\n  Catalog empty. Register with: total-recall skill register <path>`);
      console.log(`  Path: ${resolveRegistryPath(brainDir)}\n`);
      return;
    }
    console.log(`\n  📇 Skills catalog (${entries.length}) — ${resolveRegistryPath(brainDir)}\n`);
    for (const e of entries) {
      console.log(`  • ${e.id.padEnd(24)} v${e.version}  hash=${e.content_hash || '-'}`);
      if (e.description) console.log(`      ${String(e.description).slice(0, 90)}`);
    }
    console.log('');
  }

  else if (command === 'deploy') {
    const skillId = remainingArgs[1];
    if (!skillId) {
      console.error('❌ Usage: total-recall skill deploy <id-or-path> [--repo <path>] [--adapt] [--force]');
      process.exit(1);
    }
    const repo = parseFlagValue(remainingArgs, '--repo') || process.cwd();
    const adapt = remainingArgs.includes('--adapt');
    const force = remainingArgs.includes('--force');
    try {
      const result = deploySkill(brainDir, skillId, {
        repo,
        agentSkillsDir: skillsDir,
        adapt,
        force,
        routeCore: remainingArgs.includes('--route-core'),
        dryRun: remainingArgs.includes('--dry-run'),
      });
      if (result.dryRun) { console.log(JSON.stringify(result, null, 2)); return; }
      console.log(`\n  ✅ Deployed: ${result.skillId}`);
      console.log(`     → ${result.destDir}`);
      console.log(`     hash=${result.install.content_hash} adapted=${result.adapt.adapted}`);
      if (result.install.layered) {
        console.log(`     core=${result.install.core_hash} repo=${result.install.repo_hash}`);
      }
      console.log(`     Install map updated in ${resolveRegistryPath(brainDir)}\n`);
    } catch (err) {
      console.error(`❌ Deploy failed: ${err.message}`);
      process.exit(1);
    }
  }

  else if (command === 'status') {
    const skillId = remainingArgs[1];
    if (!skillId) {
      const catalog = listRegistered(brainDir);
      const installs = listInstalls(brainDir);
      console.log(`\n  Registry: ${resolveRegistryPath(brainDir)}`);
      console.log(`  Catalog skills: ${catalog.length}`);
      console.log(`  Install map entries: ${installs.length}`);
      if (installs.length) {
        console.log('\n  Installs:');
        for (const i of installs) {
          console.log(`    • ${i.skill_id} → ${i.path}`);
        }
      }
      console.log('');
      return;
    }
    try {
      const st = skillStatus(brainDir, skillId);
      if (remainingArgs.includes('--json')) { console.log(JSON.stringify(st, null, 2)); if (!st.verified) process.exitCode = 1; return; }
      console.log(`\n  Skill: ${skillId}`);
      console.log(`  Registered: ${st.registered}  verified=${st.verified}  missing=${st.missing_count}  errors=${st.error_count}`);
      if (st.entry) {
        console.log(`  Version: ${st.entry.version}  hash=${st.entry.content_hash}`);
        console.log(`  Source: ${st.entry.source_path || st.entry.source}`);
      }
      console.log(`  Installs: ${st.install_count}  drift=${st.any_drift ? 'YES' : 'no'}${st.any_contract_failure ? '  contract=FAILED' : ''}`);
      for (const inst of st.installs) {
        console.log(
          `    • ${inst.path}\n      exists=${inst.exists} live=${inst.live_hash || '-'} drift=${inst.drift}` +
          (inst.adopted === false ? '  (legacy copy, not adopted: deploy to adopt)' : '') +
          (inst.error ? `\n      error=${inst.error}` : ''),
        );
        if (inst.layered) {
          console.log(`      core=${inst.core_hash || '-'} repo=${inst.repo_hash || '-'} repo_changed=${inst.repo_changed}`);
        }
        if (inst.contract) {
          console.log(`      contract=${inst.contract.ok ? 'ok' : 'FAILED'}`);
          for (const c of inst.contract.checks.filter((check) => !check.ok)) {
            console.log(`        ${c.level === 'warn' ? '⚠' : '✖'} ${c.message}`);
          }
        }
      }
      console.log('');
      if (!st.verified || st.any_contract_failure) process.exitCode = 1;
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  }

  else if (command === 'sync-registry') {
    const result = syncLocalSkillsToRegistry(brainDir, skillsDir);
    console.log(`\n  ✅ Synced ${result.registered.length} skill(s) into catalog`);
    if (result.registered.length) {
      console.log(`     ${result.registered.join(', ')}`);
    }
    console.log(`     ${resolveRegistryPath(brainDir)}\n`);
  }

  else if (command === 'unregister') {
    const skillId = remainingArgs[1];
    if (!skillId) {
      console.error('❌ Usage: total-recall skill unregister <id>');
      process.exit(1);
    }
    const result = unregisterSkill(brainDir, skillId);
    if (!result.success) {
      console.error(`❌ ${result.error}`);
      process.exit(1);
    }
    console.log(`  ✅ Unregistered catalog entry: ${skillId}`);
  }

  else if (command === 'track') {
    const target = remainingArgs[1];
    if (!target || target.startsWith('--')) {
      console.error('❌ Usage: total-recall skill track <any-repo-path>');
      console.error('   Example: total-recall skill track .');
      console.error('            total-recall skill track /path/to/my-app');
      process.exit(1);
    }
    try {
      const result = trackRepo(brainDir, target);
      console.log(`\n  ✅ Tracking repo as full Total Recall project brain`);
      console.log(`     Repo:  ${result.repoRoot}`);
      console.log(`     Brain: ${result.brainDir}`);
      console.log(`     Skills sync will include this path on discover/sync.\n`);
    } catch (err) {
      console.error(`❌ ${err.message}`);
      process.exit(1);
    }
  }

  else if (command === 'discover') {
    const includeCore = remainingArgs.includes('--include-core');
    const ensureBrains = remainingArgs.includes('--ensure-brains');
    const registerExtra = remainingArgs.includes('--register');
    const extraRepos = parseRepoFlags(remainingArgs);
    const result = discoverAllSkills(brainDir, {
      includeCore,
      ensureBrains,
      extraRepos,
      registerExtra,
    });
    const roots = loadKnownRepoRoots(brainDir, { extraRepos });
    const envRoots = parseSyncReposEnv();
    console.log(`\n  🔍 Discover complete`);
    console.log(`     Repos scanned: ${result.repos}`);
    if (roots.length) {
      for (const r of roots) console.log(`       • ${r}`);
    }
    console.log(`     Skills found:  ${result.discovered}`);
    console.log(`     Registered:    ${result.registered.length}`);
    console.log(`     Install rows:  +${result.installs_added}`);
    if (result.registered.length) {
      console.log(`     IDs: ${result.registered.slice(0, 20).join(', ')}${result.registered.length > 20 ? '…' : ''}`);
    }
    if (envRoots.length) console.log(`     TR_SYNC_REPOS: ${envRoots.join(', ')}`);
    if (extraRepos.length) {
      console.log(
        `     --repo: ${normalizeRepoPaths(extraRepos).join(', ')}${registerExtra ? ' [tracked permanently]' : ' [one-shot]'}`,
      );
    }
    if (!roots.length) {
      console.log(`     Tip: total-recall skill track .   # any repo you want`);
    }
    console.log('');
  }

  else if (command === 'sync' || command === 'push' || command === 'pull') {
    const skillId = remainingArgs[1] && !remainingArgs[1].startsWith('--') ? remainingArgs[1] : null;
    const dryRun = remainingArgs.includes('--dry-run');
    const includeCore = remainingArgs.includes('--include-core');
    const skipDiscover = remainingArgs.includes('--skip-discover');
    const ensureBrains = remainingArgs.includes('--ensure-brains');
    const registerExtra = remainingArgs.includes('--register');
    const extraRepos = parseRepoFlags(remainingArgs);
    let prefer = parseFlagValue(remainingArgs, '--prefer') || 'newest';
    if (command === 'push') prefer = 'registry';
    if (command === 'pull') prefer = 'install';

    const syncOpts = {
      prefer,
      dryRun,
      includeCore,
      skipDiscover,
      ensureBrains,
      extraRepos,
      registerExtra,
    };

    console.log(`\n  🔄 Skill ${command} (prefer=${prefer}${dryRun ? ', dry-run' : ''})…\n`);

    if (skillId) {
      if (!skipDiscover) {
        discoverAllSkills(brainDir, {
          includeCore,
          extraRepos,
          registerExtra,
          ensureBrains,
        });
      }
      const r = syncSkillTwoWay(brainDir, skillId, {
        prefer,
        dryRun,
        includeCore,
      });
      if (r.error) {
        console.error(`❌ ${skillId}: ${r.error}`);
        process.exitCode = 1;
        return;
      }
      if (r.skipped) {
        console.log(`  ⏭  ${skillId}: ${r.reason}`);
      } else if (r.in_sync) {
        console.log(`  ✅ ${skillId}: already in sync (${r.locations} copies, hash=${r.hash})`);
      } else {
        console.log(`  🏆 Winner: ${r.winner?.path} (${r.winner?.role})`);
        for (const a of r.actions || []) {
          console.log(`     ${dryRun ? 'would copy' : 'copied'} → ${a.to}`);
        }
        if (!(r.actions || []).length) console.log(`  ✅ ${skillId}: no copies needed`);
      }
      console.log('');
      return;
    }

    const report =
      command === 'push'
        ? pushAllSkills(brainDir, syncOpts)
        : command === 'pull'
          ? pullAllSkills(brainDir, syncOpts)
          : syncAllSkillsTwoWay(brainDir, syncOpts);

    if (report.roots?.length) {
      console.log(`  Roots (${report.roots.length}):`);
      for (const r of report.roots) console.log(`    • ${r}`);
    }
    console.log(`  Repos scanned:   ${report.discovery?.repos ?? '?'}`);
    console.log(`  Discovered:      ${report.discovery?.discovered ?? 0}`);
    console.log(`  Skills checked:  ${report.skills}`);
    console.log(`  Already synced:  ${report.already_in_sync}`);
    console.log(`  Updated:         ${report.updated}`);
    console.log(`  File copies:     ${report.copies}`);
    if (report.results) {
      for (const r of report.results) {
        if (r.skipped && r.reason === 'core') continue;
        if (r.in_sync) continue;
        if (r.actions?.length) {
          console.log(`\n  • ${r.skillId} ← ${r.winner?.role || '?'} ${r.winner?.path || ''}`);
          for (const a of r.actions) {
            console.log(`      ${dryRun ? 'would →' : '→'} ${a.to}`);
          }
        } else if (r.skipped) {
          console.log(`  ⏭  ${r.skillId}: ${r.reason}`);
        }
      }
    }
    console.log(
      dryRun
        ? '\n  Dry-run only. Re-run without --dry-run to apply.\n'
        : '\n  ✅ Sync finished. Check: npx total-recall skill status\n',
    );
  }

  else if (command === 'generate-expert') {
    const { default: generateExpertCmd } = await import('./repo-expert-generate.mjs');
    const repo = parseFlagValue(remainingArgs, '--repo') || process.cwd();
    const expertArgs = [repo];
    if (remainingArgs.includes('--force')) expertArgs.push('--force');
    generateExpertCmd(expertArgs);
  }

  else if (command === 'publish') {
    const target = remainingArgs[1];
    if (!target) {
      console.error('❌ You must specify a skill name to publish.');
      console.error('Usage: npx total-recall skill publish <skill-name>');
      process.exit(1);
    }

    const targetDir = path.join(skillsDir, target);
    if (!fs.existsSync(targetDir)) {
      console.error(`❌ Skill "${target}" not found at ${targetDir}`);
      process.exit(1);
    }

    console.log(`🚀 Preparing to publish "${target}" to the skills.sh open registry...`);
    console.log(`\nℹ️  The skills.sh registry relies on GitHub repositories.`);
    console.log(`To complete publication of this skill:`);
    console.log(`  1. Ensure this skill is tracked in a public GitHub repository.`);
    console.log(`  2. Submit your skill to the official skills.sh registry.`);
    console.log(`  3. Users can then install it via: npx total-recall skill install <github-username>/<repo>@${target}`);
    console.log(`\nFor more details, visit: https://skills.sh/\n`);
  }

  else {
    console.error(`❌ Unknown skill command: ${command}`);
    printHelp();
    process.exit(1);
  }
}
