import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

export const HOST = "total-recall-brain";
export const EXACT_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function fileIfPresent(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return null;
  }
}

export function existingDirectory(directory) {
  while (!fileIfPresent(directory)) directory = path.dirname(directory);
  if (!fs.statSync(directory).isDirectory()) throw new Error(`Expected a directory: ${directory}`);
  return directory;
}

export function inside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function declaringSections(manifest) {
  return Object.fromEntries(DEPENDENCY_FIELDS
    .filter((field) => Object.hasOwn(manifest[field] ?? {}, HOST))
    .map((field) => [field, manifest[field][HOST]]));
}

export function inspectHost(checkout, store) {
  const packagePath = path.join(checkout, "node_modules", HOST);
  const entry = fileIfPresent(packagePath);
  if (!entry) return { packagePath, layout: "missing", version: null, realpath: null };
  try {
    const realpath = fs.realpathSync(packagePath);
    const { name, version } = readJson(path.join(realpath, "package.json"));
    if (name !== HOST || typeof version !== "string" || !EXACT_VERSION.test(version)) {
      throw new Error("Invalid installed host package");
    }
    let layout = "checkout-copy";
    if (!inside(checkout, realpath)) layout = store && inside(store, realpath) ? "shared-store" : "external-link";
    return { packagePath, layout, version, realpath, symlink: entry.isSymbolicLink() };
  } catch (error) {
    return { packagePath, layout: "broken", version: null, realpath: null, error: error.message };
  }
}

function inventoryCommand(args) {
  return JSON.parse(execFileSync("total-recall", args, {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    stdio: ["ignore", "pipe", "pipe"],
  }));
}

export function globalVirtualStore(cwd = process.cwd(), { read = inventoryCommand, execute = execFileSync } = {}) {
  // Resolve through Core's verified host-local storage contract, not an ambient
  // pnpm default (which can silently put another graph on the internal SSD).
  const policy = read(["update", "--dependency-storage", "--json"]);
  if (!policy || typeof policy.configured !== "boolean") throw new Error("Dependency storage policy unavailable");
  let args = ["store", "path"];
  if (policy.configured) {
    if (!path.isAbsolute(policy.pnpm) || fs.realpathSync(policy.pnpm) !== policy.pnpm ||
        !fs.statSync(policy.pnpm).isDirectory()) throw new Error("Invalid configured pnpm store");
    args = ["--store-dir", policy.pnpm, ...args];
  }
  const store = execute("pnpm", args, {
    cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (policy.configured && !inside(policy.pnpm, store)) throw new Error("pnpm returned a store outside configured storage");
  if (!path.isAbsolute(store)) throw new Error("pnpm returned an invalid store path");
  const existing = existingDirectory(store);
  return path.join(fs.realpathSync(existing), path.relative(existing, store), "links");
}

function gitCheckout(candidate, { standalone = false } = {}) {
  if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return null;
  try {
    const root = fs.realpathSync(candidate);
    const marker = fileIfPresent(path.join(root, ".git"));
    if (!marker?.isDirectory() && (standalone || !marker?.isFile())) return null;
    const { id } = readJson(path.join(root, "plugin.json"));
    return { root, id };
  } catch {
    return null;
  }
}

export function dependencyInventory(installed, projects, store = null) {
  if (!Array.isArray(installed) || !Array.isArray(projects)) throw new Error("Invalid Total Recall inventory response");
  const registered = new Map();
  for (const project of projects) {
    if (project.kind !== "project" || project.exists === false) continue;
    const candidate = gitCheckout(project.path, { standalone: true });
    if (!candidate) continue;
    if (!registered.has(candidate.id)) registered.set(candidate.id, new Set());
    registered.get(candidate.id).add(candidate.root);
  }

  const owners = installed.map((plugin) => {
    const source = ["link", "local"].includes(plugin.source?.kind) ? gitCheckout(plugin.source.ref) : null;
    const linked = plugin.linked ? gitCheckout(plugin.dir) : null;
    const strong = [linked, source].filter((candidate) => candidate?.id === plugin.id);
    const choices = [...new Set(strong.length ? strong.map(({ root }) => root) : registered.get(plugin.id))].sort();
    const record = { id: plugin.id, scope: plugin.scope, runtimePath: plugin.dir ?? null, source: plugin.source ?? null };
    if (choices.length !== 1) {
      return { ...record, status: choices.length ? "ambiguous-source" : "no-owner-checkout", candidates: choices };
    }
    const checkout = choices[0];
    const provenance = strong.length ? "installed-source" : "registered-project";
    try {
      const manifestFile = path.join(checkout, "package.json");
      const manifest = fileIfPresent(manifestFile) ? readJson(manifestFile) : {};
      const declared = declaringSections(manifest);
      const specs = [...new Set(Object.values(declared))];
      const exactVersion = specs.length === 1 && EXACT_VERSION.test(specs[0]) ? specs[0] : null;
      const installedHost = inspectHost(checkout, store);
      const lockPath = path.join(checkout, "package-lock.json");
      const npmLockVersion = fileIfPresent(lockPath)
        ? readJson(lockPath).packages?.[`node_modules/${HOST}`]?.version ?? null : null;
      const status = !specs.length ? "not-declared" : !exactVersion ? "not-exact"
        : !installedHost.version ? installedHost.layout
        : exactVersion === installedHost.version ? "current" : "version-drift";
      return { ...record, status, checkout, provenance, declared, exactVersion, npmLockVersion, installed: installedHost };
    } catch (error) {
      return { ...record, status: "unreadable-owner", checkout, provenance, error: error.message };
    }
  });

  const versions = new Map();
  for (const { checkout, installed: host } of owners) {
    if (!host?.realpath) continue;
    if (!versions.has(host.version)) versions.set(host.version, new Map());
    const targets = versions.get(host.version);
    if (!targets.has(host.realpath)) targets.set(host.realpath, new Set());
    targets.get(host.realpath).add(checkout);
  }
  const groups = [...versions].sort(([a], [b]) => a.localeCompare(b)).map(([version, targets]) => ({
    version,
    duplicated: targets.size > 1,
    targets: [...targets].sort(([a], [b]) => a.localeCompare(b)).map(([realpath, checkouts]) => ({
      realpath,
      shared: checkouts.size > 1,
      checkouts: [...checkouts].sort(),
    })),
  }));
  const checkoutCount = new Set(owners.map(({ checkout }) => checkout).filter(Boolean)).size;
  return { store, installedPlugins: installed.length, checkoutCount, owners, groups };
}

export function nativeOwnerInventory(root = process.env.TR_PACKAGE_ROOT) {
  if (!root || !path.isAbsolute(root)) throw new Error("Verified Total Recall host required for dependency inventory");
  const host = fs.realpathSync(root);
  const manifest = readJson(path.join(host,"package.json"));
  if (manifest.name !== HOST) throw new Error("Verified Total Recall host required for dependency inventory");
  const load = createRequire(path.join(host,"package.json"));
  const {listInstalledPlugins} = load("./src/core/plugin-store.mjs");
  const {readRegisteredProjects} = load("./src/core/brain-registry.mjs");
  // Dependency inventory needs provenance and paths, not full content hashes
  // or recursive counts of the Markdown nodes in every registered brain.
  const installed = listInstalledPlugins(process.cwd(),{includeCurrentHash:false});
  const projects = readRegisteredProjects().map(row=>({...row,kind:"project",exists:typeof row.path==="string"&&fs.existsSync(row.path)}));
  return {installed,projects};
}

export function liveDependencyInventory(store) {
  const {installed,projects} = nativeOwnerInventory();
  if (store === undefined) {
    try {
      store = globalVirtualStore();
    } catch {
      store = null; // npm-only hosts still need a readable inventory.
    }
  }
  return dependencyInventory(installed, projects, store);
}
