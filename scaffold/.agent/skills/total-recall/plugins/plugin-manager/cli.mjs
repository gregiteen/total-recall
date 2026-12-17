#!/usr/bin/env node
/**
 * Plugin Manager CLI Handler
 * Executed via: npx total-recall plugin-manager <subcommand>
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { liveDependencyInventory } from "./dependency-inventory.mjs";
import { finalizeDependency, migrateDependency } from "./dependency-migration.mjs";
import { creationArgs, supportsManagedLifecycle } from "./repository-init.mjs";
import { auditLifecycleCheckout, formatLifecycleReport } from "./lifecycle-audit.mjs";

const DELEGATED = [
  "list", "library", "chunks", "refresh", "info", "available", "peers",
  "search", "update", "install", "remove", "share", "unshare",
  "publish", "monetize", "license", "on", "off", "on-use",
  "vendor", "bricks", "copies", "replacements"
];

function delegateToCorePlugin(sub, rest) {
  try {
    execFileSync("total-recall", ["plugin", sub, ...rest], { stdio: "inherit" });
  } catch (err) {
    process.exitCode = typeof err?.status === "number" ? err.status : 1;
  }
}

function auditSkills(args) {
  const json = args.includes("--json");
  const pluginsDir = path.join(os.homedir(), ".agent", "skills", "total-recall", "plugins");
  const missing = [];
  let total = 0;

  if (fs.existsSync(pluginsDir)) {
    for (const name of fs.readdirSync(pluginsDir).filter((n) => !n.startsWith(".")).sort()) {
      const full = path.join(pluginsDir, name);
      if (!fs.statSync(full).isDirectory()) continue;
      const manifestPath = path.join(full, "plugin.json");
      if (!fs.existsSync(manifestPath)) continue;
      total++;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const hasSkillsArr = Array.isArray(manifest.skills) && manifest.skills.length > 0;
      const hasSkillFile = fs.existsSync(path.join(full, "SKILL.md")) ||
        (hasSkillsArr && manifest.skills.some((s) =>
          fs.existsSync(path.join(full, s.path || "", "SKILL.md")) ||
          fs.existsSync(path.join(full, s.path || ""))
        ));
      if (!hasSkillsArr || !hasSkillFile) {
        missing.push({ id: manifest.id || name, hasSkillsArr, hasSkillFile });
      }
    }
  }

  const report = { ok: missing.length === 0, total, compliant: total - missing.length, missing };
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Plugin skill audit: ${report.compliant}/${report.total} compliant`);
    for (const item of missing) {
      console.log(`  - ${item.id}: manifest.skills=${item.hasSkillsArr} SKILL.md=${item.hasSkillFile}`);
    }
  }
  if (missing.length > 0) process.exitCode = 1;
}

const DEPENDENCY_OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
};

function dependencyResult(values, data, lines) {
  if (process.env.TR_PLUGIN_COMMAND_MODE === "composable") return { data };
  console.log(values.json ? JSON.stringify(data, null, 2) : lines.join("\n"));
}

function dependencyFailure(args, error) {
  if (process.env.TR_PLUGIN_COMMAND_MODE === "composable") throw error;
  process.exitCode = 1;
  if (args.includes("--json")) console.log(JSON.stringify({ ok: false, error: error.message }));
  else console.error(`Plugin Manager: ${error.message}`);
}

function auditDependencies(args) {
  try {
    const { values } = parseArgs({ args, options: DEPENDENCY_OPTIONS });
    if (values.help) return console.log("Usage: total-recall plugin-manager dependency-audit [--json]");
    const report = liveDependencyInventory();
    const duplicates = new Set(report.groups.filter(({ duplicated }) => duplicated).map(({ version }) => version));
    const owners = report.owners.map((owner) => {
      const layout = owner.installed?.layout ?? owner.status;
      const version = owner.installed?.version ?? "missing";
      const repeated = duplicates.has(version) ? " (multiple physical targets)" : "";
      return `  ${owner.id}: ${layout} | declared ${Object.values(owner.declared ?? {}).join(", ") || "none"} | installed ${version}${repeated}`;
    });
    return dependencyResult(values, report, [`${report.checkoutCount} owner checkouts for ${report.installedPlugins} installed plugins`, ...owners]);
  } catch (error) {
    return dependencyFailure(args, error);
  }
}

async function changeDependencies(args, finalize = false) {
  const command = finalize ? "dependency-finalize" : "dependency-migrate";
  try {
    const { values } = parseArgs({ args, options: {
      ...DEPENDENCY_OPTIONS,
      plugin: { type: "string" },
      checkout: { type: "string" },
      ...(finalize ? { rollback: { type: "string" } } : {
        "shared-host": { type: "string" },
        "provision-first": { type: "boolean" },
      }),
      apply: { type: "boolean" },
      quiesced: { type: "boolean" },
    } });
    if (values.help) {
      const flags = finalize ? "--apply --quiesced --rollback PATH" : "[--apply --quiesced (--shared-host REALPATH | --provision-first)]";
      return console.log(`Usage: total-recall plugin-manager ${command} --plugin ID --checkout PATH ${flags} [--json]`);
    }
    if (!values.plugin || !path.isAbsolute(values.checkout ?? "")) throw new Error("Select an installed owner with --plugin ID and --checkout ABSOLUTE_PATH");
    if (finalize && !values.apply) throw new Error("Finalization requires --apply and the recorded --rollback path");
    const report = liveDependencyInventory();
    const checkout = fs.realpathSync(values.checkout);
    const owner = report.owners.find((row) => row.id === values.plugin && row.checkout === checkout);
    if (!owner) throw new Error("No unambiguous installed plugin owner matches the selected ID and checkout");
    const result = finalize ? await finalizeDependency(owner, values) : await migrateDependency(owner, {
      apply: values.apply, quiesced: values.quiesced, sharedHost: values["shared-host"], provisionFirst: values["provision-first"],
    });
    return dependencyResult(values, { ok: true, ...result }, [
      `${owner.id} ${result.status}: ${checkout}`,
      ...(result.sharedHost ? [`  Shared host: ${result.sharedHost}`] : []),
      ...(result.rollback ? [`  ${finalize ? "Removed rollback" : "Rollback"}: ${result.rollback}`] : []),
    ]);
  } catch (error) {
    return dependencyFailure(args, error);
  }
}

function createManagedPlugin(args) {
  try {
    if (args.includes('--help') || args.includes('-h') || !args.length) {
      console.log('Plugin Manager create provisions a CLI, registered Total Recall/SSSS brain, Project Manager documents and Code Quality gates before linking or remote creation. Private GitHub is the default; --local-only skips GitHub, --no-install skips the runtime link only, and --public explicitly selects public visibility. A scaffold is not a release.');
      return delegateToCorePlugin('create', ['--help']);
    }
    const forwarded = creationArgs(args);
    // Older Core versions silently ignore unrecognized trailing creation options.
    // Refuse to create anything until the installed Core advertises the strict contract.
    const help = execFileSync('total-recall', ['plugin', 'create', '--help'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
    });
    if (!supportsManagedLifecycle(help)) throw new Error('Installed Total Recall Core does not support managed plugin lifecycle; update Core before creating a plugin. No scaffold was created.');
    if (forwarded.includes('--github')) {
      // Require the existing GitHub CLI session; never guess an account or transfer secrets.
      try {
        const owner = execFileSync('gh', ['api', 'user', '--jq', '.login'], {encoding:'utf8', stdio:['ignore','pipe','ignore'], timeout:15000}).trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner)) throw new Error('Invalid GitHub account');
      } catch {
        throw new Error('GitHub CLI identity unavailable. Provision an authenticated GitHub CLI session through the Auth/Git owner, or explicitly choose --local-only. No scaffold was created.');
      }
    }
    return delegateToCorePlugin('create', forwarded);
  } catch (error) { return dependencyFailure(args, error); }
}

function auditLifecycle(args) {
  try {
    const { values } = parseArgs({
      args,
      options: {
        ...DEPENDENCY_OPTIONS,
        path: { type: "string" },
        plugin: { type: "string" },
      },
    });
    if (values.help) {
      return console.log("Usage: total-recall plugin-manager audit-lifecycle [--path PATH | --plugin ID] [--json]");
    }
    if (values.path !== undefined && !values.path.trim()) {
      throw new Error("--path must be a non-empty path");
    }
    if (values.plugin !== undefined && !values.plugin.trim()) {
      throw new Error("--plugin must be a non-empty plugin ID");
    }
    const report = auditLifecycleCheckout({
      pathArg: values.path,
      pluginId: values.plugin,
    });
    if (!report.ok && process.env.TR_PLUGIN_COMMAND_MODE !== "composable") {
      process.exitCode = 1;
    }
    return dependencyResult(values, report, formatLifecycleReport(report));
  } catch (error) {
    return dependencyFailure(args, error);
  }
}

const IMPLEMENTED = {
  create: createManagedPlugin,
  "audit-skills": auditSkills,
  "audit-lifecycle": auditLifecycle,
  "dependency-audit": auditDependencies,
  "dependency-migrate": changeDependencies,
  "dependency-finalize": (args) => changeDependencies(args, true),
  ...Object.fromEntries(DELEGATED.map((cmd) => [cmd, (rest) => delegateToCorePlugin(cmd, rest)]))
};

export async function run(argv = []) {
  const args = Array.isArray(argv) ? argv.slice(3) : [];
  const sub = args[0] || "status";
  const json = args.includes("--json");
  const wantsHelp = args.includes("--help") || args.includes("-h");

  if (wantsHelp && sub === "help" || (wantsHelp && !IMPLEMENTED[sub])) {
    const subs = ["status", ...Object.keys(IMPLEMENTED)];
    console.log(`Plugin Manager v0.1.0

Usage: total-recall plugin-manager <subcommand> [options]

Subcommands:
${subs.map((s) => `  ${s}`).join("\n")}

Options:
  --json      Machine-readable output
  --help, -h  Show this help`);
    return;
  }

  if (sub === "status") {
    const status = { plugin: "plugin-manager", implemented: Object.keys(IMPLEMENTED) };
    if (json) console.log(JSON.stringify(status));
    else console.log(`Plugin Manager: implemented subcommands: ${status.implemented.join(", ")}`);
    return;
  }

  if (IMPLEMENTED[sub]) return IMPLEMENTED[sub](args.slice(1));

  console.error(`Plugin Manager: "${sub}" is not implemented. Run 'total-recall plugin-manager --help' for available subcommands.`);
  process.exitCode = 2;
}
export default run;
