import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HOST, inside, readJson } from "./dependency-inventory.mjs";

export const SSSS_CLI = "@gregiteen/ssss-cli";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const SAFE_PLUGIN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REQUIRED_PROJECT_DOC_SUFFIXES = [
  "AUDIT.md",
  "PRD.md",
  "ARCHITECTURE.md",
  "DEVELOPMENT_PLAN.md",
  "PROJECT_TRACKER.md",
];

export function safeStat(candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  try {
    return fs.statSync(candidate);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR" || error?.code === "ELOOP") {
      return null;
    }
    throw error;
  }
}

function safeRealpath(candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) return null;
  try {
    return fs.realpathSync(candidate);
  } catch {
    return null;
  }
}

export function isValidPluginId(pluginId) {
  if (typeof pluginId !== "string") return false;
  if (!SAFE_PLUGIN_ID.test(pluginId)) return false;
  if (pluginId.includes("..") || path.basename(pluginId) !== pluginId) return false;
  return true;
}

export function redactGitUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      if (parsed.username || parsed.password) {
        parsed.username = "";
        parsed.password = "";
        return parsed.toString();
      }
      return trimmed;
    }
    if (parsed.password) {
      parsed.password = "";
      return parsed.toString();
    }
    return trimmed;
  } catch {
    // Handle SCP-style git URLs with embedded password (e.g. user:pass@host:org/repo.git)
    const scpMatch = trimmed.match(/^([^:@/\s]+):([^@\s]+)@([^:\s]+:.+)$/);
    if (scpMatch) {
      return `${scpMatch[1]}@${scpMatch[3]}`;
    }
    return trimmed;
  }
}

export function parseSemver(spec) {
  if (typeof spec !== "string") return null;
  const cleaned = spec.trim().replace(/^[~^=v]+/, "").replace(/^>=\s*/, "");
  const match = cleaned.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
    raw: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ""}`,
  };
}

export function compareSemver(aSpec, bSpec) {
  const a = typeof aSpec === "string" ? parseSemver(aSpec) : aSpec;
  const b = typeof bSpec === "string" ? parseSemver(bSpec) : bSpec;
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

function maxSemver(...specs) {
  let best = null;
  for (const spec of specs) {
    const parsed = parseSemver(spec);
    if (!parsed) continue;
    if (!best || compareSemver(parsed, best) > 0) best = parsed;
  }
  return best?.raw ?? null;
}

export function findDeclaredVersion(pkg, depName) {
  if (!pkg || typeof pkg !== "object") return null;
  for (const field of DEPENDENCY_FIELDS) {
    const section = pkg[field];
    if (section && typeof section === "object" && typeof section[depName] === "string") {
      return section[depName];
    }
  }
  return null;
}

export function resolveExpectedVersions(root = SELF_ROOT) {
  const pkgPath = path.join(root, "package.json");
  const selfPkg = safeStat(pkgPath)?.isFile() ? readJson(pkgPath) : {};

  let installedSsss = null;
  const ssssPkgPath = path.join(root, "node_modules", "@gregiteen", "ssss-cli", "package.json");
  if (safeStat(ssssPkgPath)?.isFile()) {
    try { installedSsss = readJson(ssssPkgPath).version ?? null; } catch { /* ignore */ }
  }

  let installedHost = null;
  const hostPkgPath = path.join(root, "node_modules", HOST, "package.json");
  if (safeStat(hostPkgPath)?.isFile()) {
    try { installedHost = readJson(hostPkgPath).version ?? null; } catch { /* ignore */ }
  }

  return {
    [SSSS_CLI]: maxSemver(findDeclaredVersion(selfPkg, SSSS_CLI), installedSsss),
    [HOST]: maxSemver(findDeclaredVersion(selfPkg, HOST), installedHost),
  };
}

function parseJsonOutput(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { /* fall through to the last JSON line */ }
  for (const line of raw.split("\n").reverse()) {
    try { return JSON.parse(line.trim()); } catch { /* keep looking */ }
  }
  return null;
}

function defaultTotalRecallJson(args, cwd) {
  try {
    return parseJsonOutput(execFileSync("total-recall", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    }));
  } catch (error) {
    // Owner probes (e.g. `ssss status`) report failures as valid JSON on stdout
    // with a non-zero exit. Keep that payload so the audit can name the reason.
    return parseJsonOutput(error?.stdout);
  }
}

function defaultGitRunner(checkout, gitArgs) {
  try {
    const stdout = execFileSync("git", ["-C", checkout, ...gitArgs], {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout };
  } catch (error) {
    const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
    return { ok: false, stdout: "", error: stderr || error?.message || "git command failed" };
  }
}

function matchPluginDirectory(candidate, pluginId) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return null;
  const real = safeRealpath(candidate);
  if (!real || !safeStat(real)?.isDirectory()) return null;
  const manifestPath = path.join(real, "plugin.json");
  if (!safeStat(manifestPath)?.isFile()) return null;
  try {
    const manifest = readJson(manifestPath);
    if (manifest?.id === pluginId) return real;
  } catch {
    // ignore unreadable manifests while searching
  }
  return null;
}

export function resolvePluginCheckout({
  pathArg,
  pluginId,
  cwd = process.cwd(),
  pluginsDir = path.join(os.homedir(), ".agent", "skills", "total-recall", "plugins"),
  installedPlugins,
  registeredBrains,
} = {}) {
  const hasPathArg = pathArg !== undefined;
  const hasPluginId = pluginId !== undefined;

  if (hasPathArg && hasPluginId) {
    throw new Error("Specify either --path or --plugin, not both");
  }
  if (hasPathArg) {
    if (typeof pathArg !== "string" || !pathArg.trim()) {
      throw new Error("--path must be a non-empty path");
    }
    const resolved = path.resolve(cwd, pathArg.trim());
    if (!safeStat(resolved)?.isDirectory()) {
      throw new Error(`Plugin checkout directory not found: ${resolved}`);
    }
    return fs.realpathSync(resolved);
  }
  if (!hasPluginId) {
    return fs.realpathSync(cwd);
  }

  if (typeof pluginId !== "string" || !pluginId.trim()) {
    throw new Error("--plugin must be a non-empty plugin ID");
  }
  const normalizedId = pluginId.trim();
  if (!isValidPluginId(normalizedId)) {
    throw new Error(`Invalid --plugin ID "${pluginId}": must be a single safe identifier segment`);
  }

  // 1. Prefer explicit source checkout or linked dir from installed plugin metadata (absolute paths only).
  const installed = installedPlugins !== undefined ? installedPlugins : defaultTotalRecallJson(["plugin", "list", "--json"]);
  const installedEntry = Array.isArray(installed) ? installed.find((p) => p?.id === normalizedId) : null;
  if (installedEntry) {
    if (["link", "local"].includes(installedEntry.source?.kind) || path.isAbsolute(installedEntry.source?.ref ?? "")) {
      const fromSource = matchPluginDirectory(installedEntry.source?.ref, normalizedId);
      if (fromSource) return fromSource;
    }
    if (installedEntry.linked) {
      const fromLinked = matchPluginDirectory(installedEntry.dir, normalizedId);
      if (fromLinked) return fromLinked;
    }
  }

  // 2. Prefer registered project brain checkouts (absolute paths only).
  const brains = registeredBrains !== undefined ? registeredBrains : defaultTotalRecallJson(["brain", "list", "--json"]);
  if (Array.isArray(brains)) {
    for (const brain of brains) {
      if (brain?.kind !== "project" || brain?.exists === false) continue;
      const fromBrain = matchPluginDirectory(brain.path, normalizedId);
      if (fromBrain) return fromBrain;
    }
  }

  // 3. Fall back to a validated single-segment entry inside pluginsDir matching manifest.id.
  const resolvedPluginsDir = path.resolve(pluginsDir);
  const directCandidate = path.resolve(resolvedPluginsDir, normalizedId);
  if (inside(resolvedPluginsDir, directCandidate)) {
    const fromDirect = matchPluginDirectory(directCandidate, normalizedId);
    if (fromDirect) return fromDirect;
  }

  // 4. Final fallback to an unlinked installed dir if absolute and matching manifest.id.
  if (installedEntry) {
    const fromDir = matchPluginDirectory(installedEntry.dir, normalizedId);
    if (fromDir) return fromDir;
  }

  throw new Error(`Could not resolve checkout for plugin "${normalizedId}"`);
}

function checkPackage(checkout, expected) {
  const pkgPath = path.join(checkout, "package.json");
  const issues = [];
  if (!safeStat(pkgPath)?.isFile()) {
    return {
      ok: false,
      name: null,
      declared: { [SSSS_CLI]: null, [HOST]: null },
      expected,
      issues: ["package.json is missing"],
    };
  }

  let pkg;
  try {
    pkg = readJson(pkgPath);
  } catch (error) {
    return {
      ok: false,
      name: null,
      declared: { [SSSS_CLI]: null, [HOST]: null },
      expected,
      issues: [`package.json is invalid JSON: ${error.message}`],
    };
  }

  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    issues.push("package.json must be a JSON object");
  }
  if (typeof pkg?.name !== "string" || !pkg.name.trim()) {
    issues.push("package.json is missing a valid name");
  }

  const declared = {
    [SSSS_CLI]: findDeclaredVersion(pkg, SSSS_CLI),
    [HOST]: findDeclaredVersion(pkg, HOST),
  };

  for (const dep of [SSSS_CLI, HOST]) {
    const spec = declared[dep];
    const min = expected[dep];
    if (!spec) {
      issues.push(`package.json is missing ${dep}`);
      continue;
    }
    const parsed = parseSemver(spec);
    if (!parsed) {
      issues.push(`${dep} has non-semver version "${spec}"`);
      continue;
    }
    if (min && compareSemver(parsed, min) < 0) {
      issues.push(`${dep} ${spec} is older than current ${min}`);
    }
  }

  return {
    ok: issues.length === 0,
    name: typeof pkg?.name === "string" ? pkg.name : null,
    declared,
    expected,
    issues,
  };
}

function resolveConfinedFile(checkoutReal, candidatePath) {
  if (!inside(checkoutReal, candidatePath)) {
    return { found: null, escaped: true };
  }
  const stat = safeStat(candidatePath);
  if (!stat?.isFile()) {
    return { found: null, escaped: false };
  }
  const real = safeRealpath(candidatePath);
  if (!real || !inside(checkoutReal, real)) {
    return { found: null, escaped: true };
  }
  return { found: real, escaped: false };
}

function checkSkills(checkoutReal, manifest, manifestError) {
  const issues = [];
  if (manifestError) {
    return {
      ok: false,
      manifestExists: false,
      hasSkillsArray: false,
      skillFiles: [],
      missingSkillFiles: [],
      issues: [manifestError],
    };
  }

  const hasSkillsArray = Array.isArray(manifest?.skills) && manifest.skills.length > 0;
  if (!hasSkillsArray) {
    issues.push("plugin.json must declare a non-empty manifest.skills array");
  }

  const skillFiles = [];
  const missingSkillFiles = [];
  if (hasSkillsArray) {
    for (const entry of manifest.skills) {
      const rel = typeof entry?.path === "string" ? entry.path.trim() : "";
      if (!rel) {
        issues.push("manifest.skills contains an entry without a path");
        continue;
      }
      const direct = path.resolve(checkoutReal, rel);
      const nested = path.resolve(checkoutReal, rel, "SKILL.md");

      const directCheck = resolveConfinedFile(checkoutReal, direct);
      const nestedCheck = directCheck.found ? { found: null, escaped: false } : resolveConfinedFile(checkoutReal, nested);

      if (directCheck.escaped || nestedCheck.escaped) {
        missingSkillFiles.push(rel);
        issues.push(`declared skill file escapes checkout: ${rel}`);
        continue;
      }

      const found = directCheck.found ?? nestedCheck.found;
      if (!found) {
        missingSkillFiles.push(rel);
        issues.push(`declared skill file not found: ${rel}`);
      } else {
        const content = fs.readFileSync(found, "utf8").trim();
        if (!content) {
          missingSkillFiles.push(rel);
          issues.push(`declared skill file is empty: ${rel}`);
        } else {
          skillFiles.push(rel);
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    manifestExists: true,
    hasSkillsArray,
    skillFiles,
    missingSkillFiles,
    issues,
  };
}

function checkBrainAndSsss(checkoutReal, registeredBrains, probe) {
  const issues = [];
  const totalRecallDir = path.join(checkoutReal, ".agent", "skills", "total-recall");
  const hasTotalRecallDir = Boolean(safeStat(totalRecallDir)?.isDirectory());
  if (!hasTotalRecallDir) {
    issues.push("missing .agent/skills/total-recall (run total-recall init --project --yes)");
  }

  const hasMemoryVault = Boolean(safeStat(path.join(totalRecallDir, "memory-vault"))?.isDirectory());
  const hasTotalRecallSkill = Boolean(safeStat(path.join(totalRecallDir, "SKILL.md"))?.isFile());
  const hasSsssSkill = Boolean(safeStat(path.join(checkoutReal, ".agent", "skills", "ssss")));
  const hasSsssVault = hasTotalRecallDir && hasMemoryVault && hasTotalRecallSkill && hasSsssSkill;
  if (hasTotalRecallDir && !hasSsssVault) {
    issues.push("project is missing its memory vault, Total Recall skill or SSSS skill");
  }

  let brainRegistryChecked = false;
  let brainRegistered = false;
  if (!Array.isArray(registeredBrains)) {
    issues.push("unable to verify project brain registration (total-recall brain list --json failed)");
  } else {
    brainRegistryChecked = true;
    brainRegistered = registeredBrains.some((brain) => {
      if (brain?.kind !== "project" || brain?.exists === false) return false;
      if (typeof brain.path !== "string" || !path.isAbsolute(brain.path)) return false;
      const real = safeRealpath(brain.path);
      return real === checkoutReal;
    });
    if (!brainRegistered) {
      issues.push("project brain is not registered in total-recall brain list");
    }
  }

  // Ask the owning CLI to validate the canonical installation, not just paths.
  const ssss = hasTotalRecallDir && brainRegistered
    ? probe(["ssss", "status", "--json"], checkoutReal) : null;
  const ssssVerified = ssss?.ok === true && ssss.skill?.ok === true && ssss.scaffold?.ok === true;
  if (!ssssVerified) {
    const detail = [ssss?.error, ssss?.skill?.error, ssss?.scaffold?.error].filter(Boolean).join("; ");
    issues.push(`canonical SSSS installation not verified (ssss status)${detail ? `: ${detail}` : ""}`);
  }
  return {
    ok: issues.length === 0,
    hasTotalRecallDir,
    hasSsssVault,
    ssssVerified,
    brainRegistered,
    brainRegistryChecked,
    issues,
  };
}

function checkQualityGates(checkoutReal, probe) {
  const report = probe(["code-quality", "gate", "list", "--json"], checkoutReal);
  const gates = report?.ok === true && Array.isArray(report.items) ? report.items : [];
  const configured = gates.length > 0 && gates.every(g => typeof g.id === "string" && g.id.trim());
  return {
    ok: configured,
    gateIds: configured ? gates.map(g => g.id) : [],
    issues: configured ? [] : ["Code Quality gate configuration is missing, empty or unverified"],
  };
}

function checkReleaseEvidence(checkoutReal, probe, id, gateIds) {
  if (!/^cq-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id || ""))
    return {ok:false, receipt:null, issues:["Invalid named Cloudroom release receipt"]};
  const receipt=probe(["code-quality","report","--release-receipt",id,"--json"],checkoutReal);
  const covered=Array.isArray(receipt?.expectedChecks) && gateIds.length>0 &&
    receipt.expectedChecks.length===gateIds.length && new Set(receipt.expectedChecks).size===gateIds.length &&
    gateIds.every(g=>receipt.expectedChecks.includes(g));
  const ok=receipt?.schema===1 && receipt.ok===true && receipt.recorded===true &&
    receipt.releaseQualified===true && receipt.provenance==="local-cloudroom-receipt" &&
    receipt.receiptId===id && /^[a-f0-9]{40}$/.test(receipt.revision||"") &&
    /^[a-f0-9]{40}$/.test(receipt.tree||"") && /^[a-f0-9]{64}$/.test(receipt.receiptSha256||"") &&
    /^[a-f0-9]{64}$/.test(receipt.configDigest||"") && covered;
  return {ok,receipt:ok?receipt:null,issues:ok?[]:["Code Quality did not verify exact recorded release evidence"]};
}

function checkProjectDocs(checkoutReal) {
  const issues = [];
  const docsProjectsDir = path.join(checkoutReal, "docs", "projects");
  const docsProjectsStat = safeStat(docsProjectsDir);
  const docsProjectsReal = docsProjectsStat?.isDirectory() ? safeRealpath(docsProjectsDir) : null;
  const hasDocsProjectsDir = Boolean(docsProjectsReal && inside(checkoutReal, docsProjectsReal));

  if (!hasDocsProjectsDir) {
    issues.push("missing docs/projects/ directory (plugin repo must maintain its own Project Manager 5-doc set)");
    return {
      ok: false,
      hasDocsProjectsDir: false,
      projects: [],
      completeProjects: [],
      issues,
    };
  }

  const projects = [];
  const stateEntries = fs.readdirSync(docsProjectsReal, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const stateEntry of stateEntries) {
    const stateDir = path.join(docsProjectsReal, stateEntry.name);
    const stateReal = safeStat(stateDir)?.isDirectory() ? safeRealpath(stateDir) : null;
    if (!stateReal || !inside(checkoutReal, stateReal)) continue;

    const projectEntries = fs.readdirSync(stateReal, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const projectEntry of projectEntries) {
      const projectDir = path.join(stateReal, projectEntry.name);
      const projectReal = safeStat(projectDir)?.isDirectory() ? safeRealpath(projectDir) : null;
      if (!projectReal || !inside(checkoutReal, projectReal)) continue;

      const projectName = projectEntry.name;
      const missingDocs = [];
      let hasActionLog = false;
      // Match Project Manager's suite resolution (portfolio.mjs/readSuite).
      const normalizedName = projectName.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const files = new Map(fs.readdirSync(projectReal, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
        .filter(entry => entry.isFile()).map(entry => [entry.name.toUpperCase(), entry.name]));

      for (const suffix of REQUIRED_PROJECT_DOC_SUFFIXES) {
        const kind = suffix.toUpperCase();
        const preferred = `${projectName}_${suffix}`;
        const docName = files.get(preferred.toUpperCase())
          ?? files.get(`${normalizedName}_${kind}`)
          ?? files.get(kind)
          ?? (kind === "PROJECT_TRACKER.MD" ? (files.get("TRACKER.MD") ?? files.get(`${normalizedName}_TRACKER.MD`)) : undefined)
          ?? (kind === "DEVELOPMENT_PLAN.MD" ? (files.get(`${normalizedName}_DEV_PLAN.MD`) ?? files.get("DEV_PLAN.MD")) : undefined);
        if (!docName) {
          missingDocs.push(preferred);
          continue;
        }
        const docPath = path.join(projectReal, docName);
        const { found } = resolveConfinedFile(checkoutReal, docPath);
        if (!found) {
          missingDocs.push(docName);
          continue;
        }
        const content = fs.readFileSync(found, "utf8").trim();
        if (!content) {
          missingDocs.push(docName);
          continue;
        }
        if (suffix === "PROJECT_TRACKER.md") {
          hasActionLog = /^#{1,6}\s+Action\s+Log\b/im.test(content);
        }
      }

      const complete = missingDocs.length === 0 && hasActionLog;
      projects.push({
        state: stateEntry.name,
        name: projectName,
        path: path.relative(checkoutReal, projectReal),
        complete,
        missingDocs,
        hasActionLog,
      });
    }
  }

  const completeProjects = projects.filter((p) => p.complete).map((p) => `${p.state}/${p.name}`);
  if (projects.length === 0) {
    issues.push("no project directories found under docs/projects/<state>/<PROJECT>/");
  } else if (completeProjects.length === 0) {
    const details = projects.map((p) => {
      const parts = [];
      if (p.missingDocs.length > 0) parts.push(`missing ${p.missingDocs.join(", ")}`);
      if (!p.hasActionLog) parts.push("missing Action Log in tracker");
      return `${p.state}/${p.name} (${parts.join("; ")})`;
    });
    issues.push(`no complete Project Manager 5-doc set found under docs/projects/: ${details.join("; ")}`);
  }

  return {
    ok: issues.length === 0,
    hasDocsProjectsDir,
    projects,
    completeProjects,
    issues,
  };
}

function checkHomeUi(checkoutReal, manifest, manifestError) {
  const issues = [];
  if (manifestError) {
    return {
      ok: false,
      isBrick: false,
      declaresUiHome: false,
      uiHome: null,
      hasHomeJs: false,
      hasDesignMd: false,
      issues: [manifestError],
    };
  }

  const isBrick = Boolean(
    manifest?.brick === true ||
    manifest?.kind === "brick" ||
    manifest?.type === "brick" ||
    manifest?.ui === false
  );
  const hasDesignMd = Boolean(resolveConfinedFile(checkoutReal, path.join(checkoutReal, "DESIGN.md")).found);

  if (isBrick) {
    return {
      ok: true,
      isBrick: true,
      declaresUiHome: false,
      uiHome: null,
      hasHomeJs: false,
      hasDesignMd,
      issues: [],
    };
  }

  const uiHome = typeof manifest?.ui?.home === "string" && manifest.ui.home.trim()
    ? manifest.ui.home.trim()
    : null;
  const declaresUiHome = Boolean(uiHome);
  if (!declaresUiHome) {
    issues.push("plugin.json must declare ui.home for non-brick plugins");
  }

  const homeJsCheck = resolveConfinedFile(checkoutReal, path.join(checkoutReal, "ui", "home.js"));
  const hasHomeJs = Boolean(homeJsCheck.found);
  // Legacy filename is informational; the manifest defines the actual Home.
  let homeModule = null;
  let hasHomeModule = false;

  if (declaresUiHome) {
    const elements = Array.isArray(manifest?.ui?.elements) ? manifest.ui.elements : null;
    const homeEl = elements ? elements.find((el) => el?.id === uiHome) : null;
    if (!homeEl) {
      issues.push(`declared ui.home "${uiHome}" has no matching element in ui.elements`);
    } else if (typeof homeEl.module !== "string" || !homeEl.module.trim()) {
      issues.push(`declared ui.home element "${uiHome}" is missing a module path`);
    } else {
      homeModule = homeEl.module.trim();
      const modPath = path.resolve(checkoutReal, homeModule);
      const modCheck = resolveConfinedFile(checkoutReal, modPath);
      hasHomeModule = Boolean(modCheck.found) && !modCheck.escaped;
      if (homeEl.kind !== "panel") issues.push("declared ui.home must identify a panel");
      if (path.isAbsolute(homeModule) || !/\.(?:m?js)$/.test(homeModule)) {
        issues.push("declared ui.home module must be a relative JavaScript module");
      }
      if (modCheck.escaped) {
        issues.push(`declared ui.home module escapes checkout: ${homeEl.module}`);
      } else if (!modCheck.found) {
        issues.push(`declared ui.home module not found: ${homeEl.module}`);
      }
    }
  }

  return {
    ok: issues.length === 0,
    isBrick: false,
    declaresUiHome,
    uiHome,
    hasHomeJs,
    homeModule,
    hasHomeModule,
    hasDesignMd,
    issues,
  };
}

function checkGitRoot(checkoutReal, gitRunner) {
  const res = gitRunner(checkoutReal, ["rev-parse", "--show-toplevel"]);
  if (!res.ok) {
    return { ok: false, toplevel: null, error: res.error || "not a git repository" };
  }
  const rawTop = res.stdout.trim();
  const topReal = safeRealpath(rawTop);
  if (!topReal || topReal !== checkoutReal) {
    return {
      ok: false,
      toplevel: topReal ?? (rawTop || null),
      error: `checkout is not a git repository root (toplevel: ${topReal ?? (rawTop || "unknown")})`,
    };
  }
  return { ok: true, toplevel: topReal, error: null };
}

function checkGitRemote(checkoutReal, gitRunner, gitRoot) {
  if (!gitRoot.ok) {
    return {
      ok: false,
      remote: "origin",
      url: null,
      issues: [`git remote check failed: ${gitRoot.error}`],
    };
  }
  const res = gitRunner(checkoutReal, ["remote", "get-url", "origin"]);
  const rawUrl = res.ok ? res.stdout.trim() : "";
  const url = redactGitUrl(rawUrl);
  const issues = [];
  if (!res.ok || !url) {
    issues.push("git remote 'origin' is not configured");
  }
  return {
    ok: issues.length === 0,
    remote: "origin",
    url: url || null,
    issues,
  };
}

function checkGitStatus(checkoutReal, gitRunner, gitRoot) {
  if (!gitRoot.ok) {
    return {
      ok: false,
      clean: false,
      dirtyEntries: [],
      issues: [`git status failed: ${gitRoot.error}`],
    };
  }
  const res = gitRunner(checkoutReal, ["status", "--porcelain"]);
  if (!res.ok) {
    return {
      ok: false,
      clean: false,
      dirtyEntries: [],
      issues: [`git status failed: ${res.error || "not a git repository"}`],
    };
  }
  const dirtyEntries = res.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const clean = dirtyEntries.length === 0;
  return {
    ok: clean,
    clean,
    dirtyEntries,
    issues: clean ? [] : [`git working tree has ${dirtyEntries.length} uncommitted change(s)`],
  };
}

export function auditLifecycleCheckout({
  pathArg,
  pluginId,
  cwd = process.cwd(),
  pluginsDir,
  installedPlugins,
  registeredBrains,
  expectedVersions,
  releaseReceipt,
  gitRunner = defaultGitRunner,
  probe = defaultTotalRecallJson,
} = {}) {
  const brains = registeredBrains !== undefined
    ? registeredBrains
    : defaultTotalRecallJson(["brain", "list", "--json"]);

  const checkout = resolvePluginCheckout({
    pathArg,
    pluginId,
    cwd,
    pluginsDir,
    installedPlugins,
    registeredBrains: brains,
  });

  const manifestPath = path.join(checkout, "plugin.json");
  let manifest = null;
  let manifestError = null;
  if (!safeStat(manifestPath)?.isFile()) {
    manifestError = "plugin.json is missing";
  } else {
    try {
      manifest = readJson(manifestPath);
      if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
        manifestError = "plugin.json must be a JSON object";
      }
    } catch (error) {
      manifestError = `plugin.json is invalid JSON: ${error.message}`;
    }
  }

  const expected = expectedVersions ?? resolveExpectedVersions();
  const gitRoot = checkGitRoot(checkout, gitRunner);
  const checks = {
    package: checkPackage(checkout, expected),
    skills: checkSkills(checkout, manifest, manifestError),
    brainAndSsss: checkBrainAndSsss(checkout, brains, probe),
    qualityGates: checkQualityGates(checkout, probe),
    projectDocs: checkProjectDocs(checkout),
    homeUi: checkHomeUi(checkout, manifest, manifestError),
    gitRemote: checkGitRemote(checkout, gitRunner, gitRoot),
    gitStatus: checkGitStatus(checkout, gitRunner, gitRoot),
  };

  if (releaseReceipt !== undefined)
    checks.releaseEvidence=checkReleaseEvidence(checkout,probe,releaseReceipt,checks.qualityGates.gateIds);

  const failedChecks = Object.entries(checks)
    .filter(([, result]) => !result.ok)
    .map(([name]) => name);

  return {
    ok: failedChecks.length === 0,
    pluginId: manifest?.id ?? pluginId ?? path.basename(checkout),
    checkout,
    releaseEvidenceVerified: checks.releaseEvidence?.ok === true,
    checks,
    failedChecks,
  };
}

export function formatLifecycleReport(report) {
  const lines = [
    `Plugin lifecycle audit (${report.pluginId}): ${report.ok ? "PASS" : "FAIL"} — ${report.checkout}`,
  ];
  for (const [name, result] of Object.entries(report.checks)) {
    const badge = result.ok ? "PASS" : "FAIL";
    const detail = result.issues?.length ? ` — ${result.issues.join("; ")}` : "";
    lines.push(`  [${badge}] ${name}${detail}`);
  }
  return lines;
}
