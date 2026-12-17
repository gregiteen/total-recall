import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { dependencyStorageStatus } from "../../core/dependency-storage.mjs";
import { packageManagerSpawnSync } from "../../core/pnpm-launcher.mjs";
import { PACKAGE_ROOT, validatePluginManifest, isCronExpression } from "../../core/plugin-loader.mjs";
import { installPlugin } from "../../core/plugin-store.mjs";
import { readPluginEntries } from "../../core/plugin-bundle.mjs";

function toTitleCase(kebab) {
  return kebab
    .split("-")
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/** CLI token subcommands every API-key plugin starts with. */
function tokenCliBlock(apiKeys) {
  return `import { spawnSync } from "node:child_process";

// The service API key lives in the Total Recall secrets store, never argv or logs.
const TOKEN_KEY = ${JSON.stringify(apiKeys[0])};
const TR = process.env.TOTAL_RECALL_BIN || "total-recall";

function authRun(args, options = {}) {
  const script = TR.endsWith('.mjs');
  const result = spawnSync(script ? process.execPath : TR, [...(script ? [TR] : []), 'auth', 'secret', ...args], { encoding: 'utf8', timeout: 30000, ...options });
  if (result.error || result.status !== 0) throw new Error('Auth operation failed; check the selected store');
  return result;
}
function tokenValue() {
  const result = JSON.parse(authRun(['get', TOKEN_KEY, '--json']).stdout);
  if (result.found === false) return '';
  if (result.found !== true || typeof result.value !== 'string') throw new Error('Invalid auth response');
  return result.value;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

// TODO(plugin author): call a cheap authenticated endpoint here and return
// { valid: true } or { valid: false, message }. Never save a key that fails it.
async function verifyToken(_value) {
  return { valid: false, message: "Credential verification must be implemented for this service." };
}

async function tokenCommand(args) {
  const [action = "status"] = args;
  const json = args.includes("--json");
  if (action === "status") {
    const status = { present: Boolean(tokenValue()), secretKey: TOKEN_KEY };
    console.log(json ? JSON.stringify(status) : \`API key: \${status.present ? "present" : "missing"} (\${TOKEN_KEY})\`);
    if (!status.present) process.exitCode = 1;
    return;
  }
  if (action === "set" && args.includes("--stdin")) {
    const value = await readStdin();
    if (!value) { console.error("No key received on stdin."); process.exitCode = 2; return; }
    const check = await verifyToken(value);
    if (!check.valid) { console.error(\`Key rejected, not saved: \${check.message || "verification failed"}\`); process.exitCode = 1; return; }
    const saved = authRun(["set", TOKEN_KEY, "--stdin"], { input: value });
    if (tokenValue() !== value) throw new Error('Auth readback failed');
    console.log(json ? JSON.stringify({ saved: true, valid: true }) : "API key verified and saved.");
    return;
  }
  console.error("usage: token <status|set --stdin>");
  process.exitCode = 2;
}

`;
}

/** Portable shared-store preference, selected from the local operator policy.
 * The workspace records only layout and package-manager version, not a volume path. */
export function pluginDependencyLayout({ storage = dependencyStorageStatus, exec = packageManagerSpawnSync } = {}) {
  if (!storage().configured) return null;
  const result = exec('pnpm', ['--version'], {encoding:'utf8',timeout:10000});
  const version = result.stdout?.trim();
  if (result.status !== 0 || !/^12\.\d+\.\d+$/.test(version || '')) {
    throw new Error('Configured shared dependency storage requires a verified pnpm 12 executable');
  }
  return { packageManager: 'pnpm@' + version,
    workspace: 'nodeLinker: isolated\nvirtualStoreType: global\npackageImportMethod: auto\n' };
}

/** Select the owner checkout independently of the shell's working directory. */
export function resolvePluginRepositoryDir(id, {
  repoDirArg, cwd = process.cwd(), home = os.homedir(), env = process.env,
  exists = fs.existsSync,
} = {}) {
  if (repoDirArg) return path.resolve(cwd, repoDirArg);
  const configured = env.TR_REPOSITORIES_ROOT?.trim();
  if (configured) {
    if (!path.isAbsolute(configured)) throw new Error('TR_REPOSITORIES_ROOT must be an absolute path');
    return path.join(path.normalize(configured), `tr-plugin-${id}`);
  }
  const conventional = [path.join(home, 'github'), path.join(home, 'GitHub')].find(exists);
  const root = conventional || (path.resolve(cwd) === path.resolve(home)
    ? path.join(home, 'github')
    : path.dirname(cwd));
  return path.join(root, `tr-plugin-${id}`);
}

/** Validate managed creation intent before filesystem, account or network work. */
export function validateManagedCreateArgs(args) {
  const flags = new Set(['--global', '-g', '--with-cli', '--with-generator', '--with-ui',
    '--with-task', '--with-skill', '--capability', '--github', '--public', '--no-install', '--managed-lifecycle']);
  const valued = new Set(['--api-key', '--repo-dir', '--name', '--description', '--use-case',
    '--category', '--from-skill', '--task-command', '--task-schedule', '--task-intent']);
  const repeatable = new Set(['--api-key', '--use-case']);
  const seen = new Set();
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (flags.has(arg)) continue;
    if (valued.has(arg)) {
      if (seen.has(arg) && !repeatable.has(arg)) throw new Error('Duplicate creation option: ' + arg);
      seen.add(arg);
      const value = args[++i];
      if (typeof value !== 'string' || !value.trim() || value.startsWith('-')) {
        throw new Error('Missing or invalid value for ' + arg);
      }
      continue;
    }
    if (arg.startsWith('-')) throw new Error('Unknown creation option: ' + arg);
    if (++positional > 1) throw new Error('Only one plugin ID is allowed');
  }
}

export async function createPlugin(args = [], { provision = provisionPluginRepository, install = installPlugin } = {}) {
  // Every plugin is installed in the shared folder; --global is accepted and changes nothing.
  // A plugin always has a typed, discoverable CLI, including a truthful scaffold status.
  let withCli = true;
  const managed = args.includes("--managed-lifecycle");
  if (managed) validateManagedCreateArgs(args);
  const withGenerator = args.includes("--with-generator");
  // The owner authors the native Home after defining the plugin's workflows.
  const asksForUi = args.includes("--with-ui");
  const withTask = args.includes("--with-task");
  const createGithub = args.includes("--github");
  const publicRepo = args.includes("--public");
  const skipInstall = args.includes("--no-install");
  let repoDirArg = null;

  let name = null;
  let description = null;
  let category = null;
  let fromSkillPath = null;
  let taskCommand = null;
  let taskSchedule = null;
  let taskIntent = null;
  const useCases = [];
  const apiKeys = [];

  const cleanArgs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["--global", "-g", "--with-cli", "--with-generator", "--with-ui", "--with-task", "--with-skill", "--capability", "--github", "--public", "--no-install", "--managed-lifecycle"].includes(arg)) {
      continue;
    }
    if (arg === "--api-key" && args[i + 1]) { apiKeys.push(args[++i]); continue; }
    if (arg === "--repo-dir" && args[i + 1]) { repoDirArg = args[++i]; continue; }
    if (arg === "--name" && args[i + 1]) {
      name = args[i + 1];
      i++;
      continue;
    }
    if (arg === "--description" && args[i + 1]) {
      description = args[i + 1];
      i++;
      continue;
    }
    if (arg === "--use-case" && args[i + 1]) {
      useCases.push(args[i + 1]);
      i++;
      continue;
    }
    if (arg === "--category" && args[i + 1]) {
      category = args[i + 1];
      i++;
      continue;
    }
    if (arg === "--from-skill" && args[i + 1]) {
      fromSkillPath = args[i + 1];
      i++;
      continue;
    }
    if (arg === "--task-command" && args[i + 1]) { taskCommand = args[++i]; continue; }
    if (arg === "--task-schedule" && args[i + 1]) { taskSchedule = args[++i]; continue; }
    if (arg === "--task-intent" && args[i + 1]) { taskIntent = args[++i]; continue; }
    cleanArgs.push(arg);
  }

  let skillSourceDir = null;
  let skillEntries = null;
  let skillFrontmatter = {};
  if (fromSkillPath) {
    if (!fs.existsSync(fromSkillPath)) {
      console.error(`❌ Error: --from-skill path does not exist: ${fromSkillPath}`);
      process.exit(1);
    }
    const sourceStat = fs.lstatSync(fromSkillPath);
    if (sourceStat.isSymbolicLink()) throw new Error('--from-skill source must not be a symlink');
    skillSourceDir = sourceStat.isDirectory()
      ? path.resolve(fromSkillPath)
      : path.dirname(path.resolve(fromSkillPath));
    if (fs.lstatSync(skillSourceDir).isSymbolicLink()) throw new Error('--from-skill source must not be a symlink');

    // Preflight and snapshot the entire public source before creating a repo or
    // installing/publishing it. Never reopen a source link while copying.
    skillSourceDir = fs.realpathSync(skillSourceDir);
    skillEntries = readPluginEntries(skillSourceDir);
    const skillMd = skillEntries.find((entry) => entry.path === 'SKILL.md');
    if (!skillMd) throw new Error('--from-skill requires a regular public SKILL.md');
    {
      const content = skillMd.data.toString('utf8');
      const match = content.match(/^---\n([\s\S]*?)\n---/);
      if (match) {
        for (const line of match[1].split("\n")) {
          const colon = line.indexOf(":");
          if (colon !== -1) {
            const k = line.slice(0, colon).trim();
            let v = line.slice(colon + 1).trim();
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
              v = v.slice(1, -1);
            }
            skillFrontmatter[k] = v;
          }
        }
      }
    }
  }

  const id =
    cleanArgs[0] ||
    (skillFrontmatter.name ? skillFrontmatter.name.toLowerCase().replace(/[^a-z0-9-]/g, "-") : null) ||
    (skillSourceDir ? path.basename(skillSourceDir).toLowerCase().replace(/[^a-z0-9-]/g, "-") : null);

  if (!id) {
    console.error("❌ Error: Missing plugin id.");
    console.error("   Usage: total-recall plugin create <id> [--from-skill <path>] [--capability] [--name <name>] [--description <desc>] [--category <cat>]\n");
    process.exit(1);
  }

  const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
  if (!ID_PATTERN.test(id)) {
    console.error(`❌ Error: Invalid plugin id "${id}". Must be lowercase kebab-case (^[a-z][a-z0-9-]{1,63}$)`);
    process.exit(1);
  }

  if (withTask) {
    if (!taskCommand || !/^[a-z][a-z0-9-]*$/.test(taskCommand) || !taskSchedule || !taskIntent) {
      throw new Error('--with-task requires --task-command <subcommand>, --task-schedule "<five-field cron>", and --task-intent <description>');
    }
    if (!isCronExpression(taskSchedule)) throw new Error(`--task-schedule must be a five-field cron expression, got "${taskSchedule}"`);
  } else if (taskCommand || taskSchedule || taskIntent) {
    throw new Error('--task-* options require --with-task');
  }

  if (publicRepo && !createGithub) throw new Error('--public requires --github');
  const owner = createGithub ? githubOwner() : null;
  if (createGithub && !owner) throw new Error('GitHub CLI identity unavailable; no scaffold created');

  // Every plugin is its own repository (tr-plugin-<id>). The repo root IS the
  // plugin directory (plugin.json at the root); the project/global install is
  // a symlink to it, so edits in the repo are what runs.
  const repoDir = resolvePluginRepositoryDir(id, { repoDirArg });
  if (fs.existsSync(repoDir) && (fs.lstatSync(repoDir).isSymbolicLink() || !fs.lstatSync(repoDir).isDirectory())) {
    throw new Error(`Plugin repository must be a directory, not a link: ${repoDir}`);
  }
  if (fs.existsSync(repoDir) && fs.readdirSync(repoDir).length > 0) {
    console.error(`❌ Error: Plugin repository directory already exists and is not empty: ${repoDir}`);
    process.exit(1);
  }

  if (skillSourceDir) {
    // Resolve existing parent aliases too, including a not-yet-created destination.
    let ancestor = repoDir;
    while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
    const target = path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, repoDir));
    const rel = path.relative(skillSourceDir, target);
    if (!rel || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) {
      throw new Error('Plugin repository must be outside the source skill');
    }
  }

  fs.mkdirSync(path.dirname(repoDir), { recursive: true });
  let pluginDir = fs.mkdtempSync(path.join(path.dirname(repoDir), `.tr-plugin-${id}-`));
  const pluginName = name || skillFrontmatter.name || toTitleCase(id);
  const pluginDesc = description || skillFrontmatter.description || `${pluginName} extension for Total Recall`;
  try {

  const manifest = {
    $schema: "https://github.com/gregiteen/total-recall/blob/main/metadata.plugin.schema.json",
    id,
    name: pluginName,
    version: "0.1.0",
    description: pluginDesc,
    license: "MIT",
    auth: { plugin: "auth", methods: ["passkey", "google-oauth2"], session_verification: true },
    // An unfinished scaffold can install while the owner writes its Home.
    scaffold: true,
    // How work reaches this plugin. `preflight coverage` reports it until tasks are written.
    gate: { tasks: [], owned_commands: [] }
  };
  if (useCases.length > 0) manifest.use_cases = useCases;

  // Only the Auth plugin takes key entry. The description sends the operator to it.
  if (apiKeys.length) {
    withCli = true;
    manifest.secrets = apiKeys.map((key) => ({ key, description: `${pluginName} service API key. Store it with the Auth plugin: total-recall auth secret set ${key} --stdin`, required: true }));
  }

  if (category) {
    manifest.ssss_schemas = {
      categories: [
        {
          name: category,
          description: `Custom ${category} memory nodes for ${pluginName}`,
          node_type: "memory"
        }
      ]
    };
  }

  const withSkill = !args.includes("--no-skill");
  const isCapability = args.includes("--capability") || Boolean(fromSkillPath);

  if (withCli || isCapability || withTask) {
    manifest.cli = {
      command: id,
      handler: "./cli.mjs",
      subcommands: [
        { name: "status", description: `Show which ${pluginName} subcommands are implemented`, effect: "read", output: "json" }
      ]
    };
    if (apiKeys.length) {
      manifest.cli.subcommands.push({
        name: "token",
        description: `Manage ${pluginName} API credentials in the secrets store`,
        effect: "write",
        args: [
          { name: "action", positional: true, type: "choice", options: ["status", "set"], label: "Action" },
          { name: "value", secret: true, type: "string", label: "Secret value passed over stdin" }
        ]
      });
    }
    // Give the Home a declared read operation for live status.
    manifest.status = { command: "status", refresh_seconds: 60 };

    const cliContent = `#!/usr/bin/env node
/**
 * ${pluginName} CLI Handler
 * Executed via: npx total-recall ${id} <subcommand>
 */
// Scaffold: report honestly what exists. Add each real subcommand to
// IMPLEMENTED and to plugin.json "cli.subcommands" as it is built.
${apiKeys.length ? tokenCliBlock(apiKeys) : ''}const IMPLEMENTED = {};${apiKeys.length ? '\nIMPLEMENTED.token = tokenCommand;' : ''}

export async function run(argv = []) {
  const args = Array.isArray(argv) ? argv.slice(3) : [];
  const sub = args[0] || "status";
  const json = args.includes("--json");
  const wantsHelp = args.includes("--help") || args.includes("-h");

  if (wantsHelp || sub === "help") {
    const subs = ["status", ...Object.keys(IMPLEMENTED)];
    console.log(\`${pluginName} v${manifest.version}

Usage: total-recall ${id} <subcommand> [options]

Subcommands:
\${subs.map((s) => \`  \${s}\`).join("\\n")}

Options:
  --json      Machine-readable output
  --help, -h  Show this help\`);
    return;
  }

  if (sub === "status") {
    const status = { plugin: ${JSON.stringify(id)}, implemented: Object.keys(IMPLEMENTED) };
    if (json) console.log(JSON.stringify(status));
    else console.log(status.implemented.length
      ? \`${pluginName}: implemented subcommands: \${status.implemented.join(", ")}\`
      : \`${pluginName}: scaffold only — no subcommands implemented yet.\`);
    return;
  }

  if (IMPLEMENTED[sub]) return IMPLEMENTED[sub](args.slice(1));

  console.error(\`${pluginName}: "\${sub}" is not implemented. Run 'total-recall ${id} --help' for available subcommands.\`);
  process.exitCode = 2;
}
export default run;
`;
    fs.writeFileSync(path.join(pluginDir, "cli.mjs"), cliContent, "utf8");
  }

  if (withTask) {
    manifest.tasks = [{ intent: taskIntent, schedule: taskSchedule, command: taskCommand, placement: 'selected-node' }];
  }

  if (isCapability) {
    manifest.deploy = {
      targets: ["ssss-app", "nextjs", "react", "flask"],
      required_ssss_version: ">=0.9.3",
      access_grants: ["ssss:vault:read", "ssss:vault:write", "ssss:events:append"]
    };
  }

  if (fromSkillPath && skillSourceDir) {
    const skillDir = path.join(pluginDir, "skills", id);
    fs.mkdirSync(skillDir, { recursive: true });
    for (const entry of skillEntries) {
      const dstItem = path.join(skillDir, ...entry.path.split('/'));
      fs.mkdirSync(path.dirname(dstItem), { recursive: true });
      fs.writeFileSync(dstItem, entry.data, { mode: entry.mode });
    }
    manifest.skills = [
      {
        id,
        path: `./skills/${id}/SKILL.md`,
        description: pluginDesc
      }
    ];
  } else if (withSkill || isCapability) {
    const skillDir = path.join(pluginDir, "skills", id);
    fs.mkdirSync(skillDir, { recursive: true });
    const skillContent = `---
name: ${id}
description: "${pluginDesc}"
version: 0.1.0
repo_scoped: false
---

# ${pluginName}

${pluginDesc}

## Usage

This skill is provided by the \`${id}\` Total Recall capability plugin.

### Composable CLI
\`\`\`bash
npx total-recall ${id} status
npx total-recall ${id} --help
\`\`\`
`;
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillContent, "utf8");
    manifest.skills = [
      {
        id,
        path: `./skills/${id}/SKILL.md`,
        description: pluginDesc
      }
    ];
  }

  if (withGenerator) {
    manifest.compile = {
      generator: "./generator.mjs",
      auto: true
    };

    const generatorContent = `/**
 * Context generator for ${pluginName}.
 * Invoked during evolving context compilation.
 */
export async function generateContext({ nodes = [], manifest = {} }) {
  const categories = (manifest.ssss_schemas?.categories || []).map((c) => c.name);
  const mine = nodes.filter((n) => categories.includes(n.category) && n.status === 'active');
  if (mine.length === 0) return '';
  return \`#### ${pluginName}\n\` + mine.map((n) => \`- \${n.title || n.slug}\`).join('\\n') + '\\n';
}
export default generateContext;
`;
    fs.writeFileSync(path.join(pluginDir, "generator.mjs"), generatorContent, "utf8");
  }

  const validation = validatePluginManifest(manifest);
  if (!validation.valid) {
    console.error("❌ Validation failed for generated manifest:", validation.errors);
    fs.rmSync(pluginDir, { recursive: true, force: true });
    process.exit(1);
  }
  if (validation.warnings?.length) {
    for (const warning of validation.warnings) console.log(`⚠️  ${warning}`);
  }

  fs.writeFileSync(
    path.join(pluginDir, "plugin.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  const lines = [
    `# ${pluginName}`,
    "",
    `> ${pluginDesc}`,
    "",
    "## Sharing",
    "",
    "Offer it to your other Total Recall nodes over the mesh:",
    "",
    "```bash",
    `npx total-recall plugin share ${id}`,
    "```",
    "",
    "Peers install it with `npx total-recall plugin install peer:<this-node>/" + id + "`.",
    "",
    "## Features",
    "",
    `- **Identifier**: \`${id}\``,
    "- **Version**: 0.1.0"
  ];
  if (useCases.length) lines.push(`- **Use cases**: ${useCases.join(", ")}`);
  if (category) lines.push(`- **SSSS Category**: \`${category}\``);
  if (withCli) lines.push(`- **CLI Command**: \`npx total-recall ${id}\``);
  if (withTask) lines.push(`- **Scheduled task**: \`${taskCommand}\` at \`${taskSchedule}\` (selected node; implement the command and choose a node before use)`);
  if (asksForUi) lines.push('- **UI**: author the plugin workspace and its native panels for this plugin’s own function. Declare the panels in `ui.elements[]`.');
  if (apiKeys.length) lines.push('- **API key**: store it with the Auth plugin: `total-recall auth secret set ' + apiKeys[0] + ' --stdin`. To verify it against the service first, pipe it to `npx total-recall ' + id + ' token set --stdin`. The plugin Home shows only whether the key is present.');
  lines.push(
    "",
    "## Using this from an agent",
    "",
    "Say what work belongs here, and list the same work in `gate.tasks` in `plugin.json`.",
    "",
    `Run \`total-recall ${id} --help\` for its commands.`,
    "",
    "List any raw shell command this plugin replaces in `gate.owned_commands`. This one owns none yet.",
    ""
  );

  lines.push(
    "## Authoring generative UI",
    "",
    "Keep a bespoke `DESIGN.md` at the plugin root. Describe the palette, typography, layout, interaction and accessibility. Work with the user on the design and assets. Package this file and the authored blocks with the plugin.",
    "",
    "Author one SSSS Markdown document per reusable block at `ui/chunks/<id>.md`. Use `type: ui-chunk:chunk`, the manifest ID as `plugin`, the filename stem as `id`, a `title`, `description`, ISO `timestamp`, meaningful `intents` and supported `surfaces` from `page`, `left`, `right` and `bottom`. Optionally list supported `sizes` from `glance`, `compact`, `regular` and `wide`. The default is `regular`. Use raw HTML for the body.",
    "",
    "Declare the native workspace entry in `ui.home` and its design in `ui.design_tokens`. Bind each block to exact manifest operation names in `operations` and verified fields in `data` using `operation:/json/pointer`. Declare browser-safe inputs so users can run the operation in place. Use a native `panel` for specialized editable controls. Keep credentials and private data out of routing metadata.",
    "",
    "Find the extension with `total-recall plugin chunks registry` and verify each block with `total-recall plugin chunks validate <file>`. Compare `total-recall plugin chunks coverage --plugin <id>` with the owner inventory. Use `total-recall plugin chunks <intent> --surface <surface>` to find blocks. Add `--decision` to request an explicit typed choice. The result identifies a block by its stable `plugin:id`.",
    "",
    "Keep packaged defaults in the owner repository. Users can choose and arrange installed blocks, provide their own HTML and edit the design with their agent. Submit broadly useful owner changes to the plugin repository.",
    "",
    "An agent can author any additional SSSS block for an enabled plugin. For a task-specific block, use `total-recall plugin chunks add <id.md> --plugin <owner> --brain <brain> --json` to validate and publish it. Read the result back by its stable `owner:id` key.",
    "",
    "For contextual selection, use `total-recall decision compose --plugin <owner> --intent <intent> --page <id> --title <title> --brain <brain>`. For exact placement, use `total-recall plugin chunks page <id> <owner:block>... --title <title> --brain <brain>`. To edit an existing page, read it with the same command without block keys, then pass its complete ordered keys and `--revision <version>` instead of `--title`. Reopen the saved page and verify each workflow against real data.",
    ""
  );
  fs.writeFileSync(path.join(pluginDir, "README.md"), lines.join("\n"), "utf8");

  // ── Standalone repository files ──────────────────────────────────────────
  const holder = gitOutput(['config', 'user.name']) || 'Plugin authors';
  const core = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const layout = pluginDependencyLayout();
  fs.writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({
    name: `tr-plugin-${id}`,
    version: '0.1.0',
    private: true,
    type: 'module',
    ...(layout ? {packageManager:layout.packageManager} : {}),
    description: pluginDesc,
    scripts: {
      test: 'node --test test/*.test.mjs',
      ssss: 'ssss',
      export: 'ssss export vault --profile sale --out dist/bundle.ucw.json',
      validate: 'ssss conformance --engine'
    },
    dependencies: {
      '@gregiteen/ssss-cli': core.dependencies['@gregiteen/ssss-cli']
    },
    devDependencies: {
      'total-recall-brain': core.version
    },
    license: 'MIT'
  }, null, 2) + '\n', 'utf8');
  if (layout) {
    fs.writeFileSync(path.join(pluginDir, 'pnpm-workspace.yaml'), layout.workspace);
    fs.appendFileSync(path.join(pluginDir, 'README.md'), '\n## Dependencies\n\nUse the declared pnpm version and `pnpm install` to create the initial lockfile. Commit the lockfile; subsequent installations use `pnpm install --frozen-lockfile`. Review any native build approvals before enabling scripts. The shared store is configured locally, never in this repository.\n');
  }
  fs.writeFileSync(path.join(pluginDir, '.gitignore'), 'node_modules/\n.env*\n.agent/skills/total-recall/\ndist/\nreports/\n.DS_Store\nINSTRUCTIONS.md\nAGENTS.md\n', 'utf8');
  fs.writeFileSync(path.join(pluginDir, 'LICENSE'), mitLicense(holder), 'utf8');

  fs.mkdirSync(path.join(pluginDir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'test', 'manifest.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));

test('manifest identifies the plugin', () => {
  assert.equal(manifest.id, ${JSON.stringify(id)});
  assert.match(manifest.version, /^\\d+\\.\\d+\\.\\d+/);
  assert.equal(manifest.license, 'MIT');
});

test('every file the manifest references exists', () => {
  const refs = [manifest.cli?.handler, manifest.compile?.generator, manifest.ui?.design_tokens, ...(manifest.skills || []).map((s) => s.path), ...(manifest.ui?.elements || []).map((e) => e.module)].filter(Boolean);
  for (const ref of refs) assert.ok(fs.existsSync(path.join(root, ref)), \`missing \${ref}\`);
});
`, 'utf8');

  const initialized = spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: pluginDir, encoding: 'utf8' });
  if (initialized.error || initialized.status !== 0) throw new Error('Local Git initialization failed');
  fs.renameSync(pluginDir, repoDir);
  } catch (err) {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    throw err;
  }
  pluginDir = repoDir;

  // A managed plugin is a project regardless of whether its runtime is linked.
  // Complete local provisioning before installing or creating an external repository.
  let installed = false;
  if (managed || !skipInstall) {
    try {
      await provision(pluginDir, { managed });
    } catch (err) {
      throw new Error(`Local scaffold retained at ${pluginDir}; project provisioning incomplete: ${err.message}`, { cause: err });
    }
  }
  if (!skipInstall) {
    await install(pluginDir, { link: true, projectRoot: process.cwd() });
    installed = true;
  }

  // ── Optional GitHub repository (private unless --public) ────────────────
  let githubUrl = null;
  if (createGithub) {
    const target = `${owner}/tr-plugin-${id}`;
    const out = spawnSync('gh', ['repo', 'create', target, publicRepo ? '--public' : '--private', '--description', pluginDesc], { encoding: 'utf8', timeout: 30000 });
    if (out.error || out.status !== 0) {
      console.error('GitHub repository creation failed. Local scaffold retained; no origin configured.');
      process.exitCode = 1;
    } else {
      const readback = spawnSync('gh', ['repo', 'view', target, '--json', 'nameWithOwner,isPrivate,url'], { encoding: 'utf8', timeout: 15000 });
      let repo;
      try { if (readback.status === 0) repo = JSON.parse(readback.stdout); } catch { /* fail closed */ }
      const url = `https://github.com/${target}`;
      if (repo?.nameWithOwner?.toLowerCase() !== target.toLowerCase() || repo?.isPrivate !== !publicRepo || repo?.url?.toLowerCase() !== url.toLowerCase()) {
        console.error('GitHub repository identity or visibility not verified. Local scaffold retained; no origin configured.');
        process.exitCode = 1;
      } else {
        const remote = spawnSync('git', ['remote', 'add', 'origin', `${url}.git`], { cwd: pluginDir, encoding: 'utf8' });
        if (remote.error || remote.status !== 0 || gitOutput(['remote', 'get-url', 'origin'], pluginDir) !== `${url}.git`) {
          console.error('GitHub repository exists but origin setup was not verified. Local scaffold retained.');
          process.exitCode = 1;
        } else githubUrl = url;
      }
    }
  }

  console.log(`\n${process.exitCode ? 'Scaffold retained; setup incomplete' : 'Plugin scaffold created'}: "${pluginName}" (not release-ready)`);
  console.log(`   Repository: \x1b[36m${pluginDir}\x1b[0m`);
  console.log(`   Manifest:   \x1b[33m${path.join(pluginDir, "plugin.json")}\x1b[0m`);
  if (withCli) {
    console.log(`   CLI Handler: \x1b[32m${path.join(pluginDir, "cli.mjs")}\x1b[0m`);
  }
  console.log(`   Installed:  ${installed ? `linked into the shared plugin folder` : 'no (--no-install)'}`);
  console.log(`   GitHub:     ${githubUrl || (createGithub ? 'creation failed' : 'not requested (local-only scaffold; no origin configured)')}`);
  console.log(`\nNext steps:`);
  const testManager = JSON.parse(fs.readFileSync(path.join(pluginDir,'package.json'),'utf8')).packageManager?.startsWith('pnpm@') ? 'pnpm' : 'npm';
  console.log(`   Test:    \x1b[32mcd ${pluginDir} && ${testManager} test\x1b[0m`);
  console.log(`   Inspect: \x1b[32mnpx total-recall plugin info ${id}\x1b[0m`);
  console.log(`   List:    \x1b[32mnpx total-recall plugin list\x1b[0m\n`);
}

// Generic orchestration only: each plugin owns its own provisioning logic.
export async function provisionPluginRepository(pluginDir, { managed = false, deps } = {}) {
  const brain = deps?.brain ?? await import('../../core/project-brain.mjs');
  const registry = deps?.registry ?? await import('../../core/brain-registry.mjs');
  const init = deps?.init ?? await import('../init.mjs');
  const required = deps?.required ?? await import('../../core/required-plugins.mjs');
  const hooks = deps?.hooks ?? await import('../../core/project-provisioning.mjs');
  const globalBrainDir = registry.globalBrainDirFor();
  const result = brain.ensureFullProjectBrain(pluginDir, {
    name: path.basename(pluginDir), tags: ['plugin', 'project-brain'], globalBrainDir
  });
  init.ensureProjectGitignore(pluginDir);
  if (managed) {
    const health = required.inspectRequiredPlugins(result.brainDir, { sharedBrainDir: globalBrainDir });
    if (health.status !== 'ready') throw new Error('Required SSSS/Auth installation incomplete: ' + health.errors.join('; '));
    if (!brain.inspectProjectBrain(pluginDir).complete) throw new Error('Project brain incomplete');
    const registration = registry.readRegisteredProjects(globalBrainDir).find(row =>
      row.path === path.resolve(pluginDir) && row.brainDir === result.brainDir && row.full_brain === true && row.project_id);
    if (!registration) throw new Error('Project brain registry readback failed');
  }
  const receipts = await hooks.provisionProject(pluginDir);
  for (const receipt of receipts) {
    if (receipt.status === 'ok') console.log(`   Provisioned: ${receipt.plugin} — ${receipt.summary}`);
    else if (receipt.status === 'failed') console.error(`⚠️  ${receipt.plugin} could not provision this repository: ${receipt.summary}`);
  }
  if (managed) {
    const missing = ['project-manager', 'code-quality'].filter(id => !receipts.some(r => r.plugin === id && r.status === 'ok'));
    if (missing.length) throw new Error('Required project provisioning incomplete: ' + missing.join(', '));
    const failures = receipts.filter(r => r.status === 'failed');
    if (failures.length) throw new Error('Project provisioning failed: ' + failures.map(r => r.plugin).join(', '));
  }
  return receipts;
}

function gitOutput(gitArgs, cwd) {
  const out = spawnSync('git', gitArgs, { cwd, encoding: 'utf8' });
  return out.status === 0 ? (out.stdout || '').trim() : '';
}

function githubOwner() {
  const out = spawnSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8', timeout: 15000 });
  const login = (out.stdout || '').trim();
  return out.status === 0 && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login) ? login : '';
}

function mitLicense(holder) {
  return `MIT License

Copyright (c) ${new Date().getFullYear()} ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;
}
