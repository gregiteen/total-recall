import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  EXACT_VERSION, HOST, existingDirectory, fileIfPresent, globalVirtualStore, inside, inspectHost, liveDependencyInventory, readJson,
} from "./dependency-inventory.mjs";
import { npmLockConfiguration, projectLockDocument, verifyImportedLock, workspaceOverrides } from "./dependency-lock.mjs";

const WORKSPACE = "pnpm-workspace.yaml";
const PNPM_LOCK = "pnpm-lock.yaml";
const NPM_LOCK = "package-lock.json";
const MANIFEST = "package.json";
const RECEIPT = "migration.json";
const BEFORE = "package.json.before";
const ARCHIVE_FILES = [BEFORE, NPM_LOCK, PNPM_LOCK, WORKSPACE];
const INSTALL_HOOKS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];

function run(program, args, { cwd, timeout = 30_000, env, onStderr } = {}) {
  const result = spawnSync(program, args, {
    cwd,
    env: env ?? { ...process.env, CI: "true", npm_config_confirm_modules_purge: "false" },
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || (result.stderr || result.stdout).trim().split("\n").slice(-6).join("\n");
    throw new Error(`${program} ${args[0]} failed: ${detail || result.signal || result.status}`);
  }
  return result.stdout.trim();
}

const EXCHANGE = String.raw`
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == "darwin":
    exchange, cwd, swap = libc.renameatx_np, -2, 2
elif sys.platform.startswith("linux"):
    exchange, cwd, swap = libc.renameat2, -100, 2
else:
    raise RuntimeError("Atomic directory exchange is unavailable")
exchange.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
if exchange(cwd, os.fsencode(sys.argv[1]), cwd, os.fsencode(sys.argv[2]), swap):
    code = ctypes.get_errno()
    raise OSError(code, os.strerror(code))
`;

function exchangeDirectories(first, second) {
  run("python3", ["-c", EXCHANGE, first, second], { timeout: 10_000 });
}

function assertIdle(owner, additionalPaths = []) {
  const root = owner.checkout;
  const runtime = owner.runtimePath;
  const paths = [root, ...additionalPaths];
  if (runtime && runtime !== root && fileIfPresent(runtime) && fs.realpathSync(runtime) === root) paths.push(runtime);
  const entries = run("ps", ["-axo", "pid=,ppid=,command="]).split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
  });
  const ancestors = new Set([process.pid]);
  for (let current = process.pid; current > 1;) {
    current = entries.find(({ pid }) => pid === current)?.ppid;
    if (current) ancestors.add(current);
  }
  const busy = new Set(entries
    .filter(({ pid, command }) => !ancestors.has(pid) && paths.some((directory) =>
      command.split(directory).slice(1).some((suffix) => /^(?:$|[\s/'"])/.test(suffix))))
    .map(({ pid }) => pid));
  let pid;
  const open = run("lsof", ["-nP", "-a", "-u", String(os.userInfo().uid), "-Fpn"]);
  for (const line of open.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (!line.startsWith("n") || !pid || pid === process.pid) continue;
    const file = line.slice(1);
    if (paths.some((directory) => file === directory || inside(directory, file))) busy.add(pid);
  }
  if (busy.size) throw new Error(`Checkout is in use by PID(s) ${[...busy].sort((a, b) => a - b).join(", ")}`);
}

function regularFile(file) {
  if (!fileIfPresent(file)?.isFile()) throw new Error(`Expected a regular file: ${file}`);
  return fs.readFileSync(file);
}

function installedTree(root) {
  const tree = path.join(root, "node_modules");
  const stat = fileIfPresent(tree);
  if (!stat?.isDirectory()) throw new Error("Expected an existing regular node_modules directory");
  return { path: tree, dev: stat.dev, ino: stat.ino, mtime: stat.mtimeMs, ctime: stat.ctimeMs };
}

function sameDirectory(file, original) {
  const current = fileIfPresent(file);
  return current?.isDirectory() && current.dev === original?.dev && current.ino === original?.ino;
}

function assertUnchanged(root, snapshot) {
  const { manifest, npmLock, tree } = snapshot;
  const now = installedTree(root);
  if (!regularFile(path.join(root, MANIFEST)).equals(manifest)
      || !regularFile(path.join(root, NPM_LOCK)).equals(npmLock)
      || ["dev", "ino", "mtime", "ctime"].some((field) => now[field] !== tree[field])
      || fileIfPresent(path.join(root, PNPM_LOCK)) || fileIfPresent(path.join(root, WORKSPACE))) {
    throw new Error("Checkout dependencies changed during staging; retry from the latest owner state");
  }
}

const CHECK_RUNTIME = `
  import { createRequire } from "node:module";
  import { realpathSync } from "node:fs";
  import path from "node:path";
  await import("total-recall-brain/src/core/ensure-dependencies.mjs");
  const host = realpathSync(path.join(process.cwd(), "node_modules", "total-recall-brain"));
  const load = createRequire(path.join(host, "package.json"));
  const database = new (load("better-sqlite3"))(":memory:");
  try {
    if (database.prepare("SELECT 1").pluck().get() !== 1) throw new Error("SQLite probe failed");
    if (!load("bcrypt").compareSync("probe", load("bcrypt").hashSync("probe", 4))) throw new Error("bcrypt probe failed");
  } finally {
    database.close();
  }
`;

function verifyRuntime(root, store, expected, version) {
  const actual = inspectHost(root, store);
  if (actual.layout !== "shared-store" || !actual.symlink || actual.realpath !== expected || actual.version !== version) {
    throw new Error(`Frozen install did not resolve the approved ${HOST}@${version} target (got ${actual.realpath ?? actual.layout})`);
  }
  const env = { ...process.env };
  delete env.NODE_PATH;
  delete env.NODE_OPTIONS;
  run(process.execPath, ["--input-type=module", "-e", CHECK_RUNTIME], { cwd: root, env });
  const cli = path.join(root, "node_modules", ".bin", "total-recall");
  const output = run(cli, ["--version"], { cwd: root, env });
  if (output !== `total-recall v${version}`) throw new Error(`Unexpected shared CLI version: ${output}`);
  return actual;
}

function approvedHost(store, candidate, version) {
  if (!path.isAbsolute(candidate) || !inside(store, candidate) || fs.realpathSync(candidate) !== candidate) {
    throw new Error(`Approved host must be a canonical package directory under ${store}`);
  }
  const approved = readJson(path.join(candidate, MANIFEST));
  if (approved.name !== HOST || approved.version !== version) throw new Error(`Approved shared package must be ${HOST}@${version}`);
  return candidate;
}

function sharedSettings(root, yaml) {
  const pkg = JSON.parse(regularFile(path.join(root, MANIFEST)));
  const config = yaml.parse(regularFile(path.join(root, WORKSPACE)).toString());
  if (config?.nodeLinker !== "isolated" || config?.virtualStoreType !== "global" || !["hardlink", "auto"].includes(config?.packageImportMethod)
      || !pkg.packageManager?.startsWith("pnpm@") || !EXACT_VERSION.test(pkg.packageManager.slice("pnpm@".length))
      || !fileIfPresent(path.join(root, PNPM_LOCK))?.isFile()) {
    throw new Error("Shared host is linked but checkout settings do not persist the shared layout");
  }
}

function verifyWorkspaceScope(root) {
  // The staged standalone project must inherit the same workspace boundaries
  // as the checkout. Replacing a member would bypass its workspace lock.
  for (let parent = path.dirname(root);;) {
    if (fileIfPresent(path.join(parent, WORKSPACE))) throw new Error(`Owner is inside a pnpm workspace: ${parent}`);
    const parentManifest = path.join(parent, MANIFEST);
    if (fileIfPresent(parentManifest) && readJson(parentManifest).workspaces) {
      throw new Error(`Owner is inside an npm workspace: ${parent}`);
    }
    if (parent === path.dirname(parent)) break;
    parent = path.dirname(parent);
  }
}

function assertOwner(owner) {
  if (!owner.checkout || !EXACT_VERSION.test(owner.exactVersion) || owner.status !== "current"
      || !/^[a-z][a-z0-9-]{1,63}$/.test(owner.id)) {
    throw new Error("An installed owner with matching exact declared and installed host versions is required");
  }
}

function requireQuiesced(quiesced) {
  if (!quiesced) throw new Error("Apply requires --quiesced after stopping checkout users and installers");
}

async function withDependencyLocks(owner, store, host, task) {
  const { acquireBrainUpdateLock, brainUpdateLockPath } = await import(
    pathToFileURL(path.join(host, "src/core/brain-updates.mjs")).href
  );
  const checkoutLock = brainUpdateLockPath(owner.checkout);
  const versionLock = brainUpdateLockPath(path.join(store, HOST, owner.exactVersion));
  const checkoutFd = acquireBrainUpdateLock(checkoutLock, { waitMs: 0 });
  try {
    const versionFd = acquireBrainUpdateLock(versionLock, { waitMs: 0 });
    try {
      return task();
    } finally {
      fs.closeSync(versionFd);
      fs.unlinkSync(versionLock);
    }
  } finally {
    fs.closeSync(checkoutFd);
    fs.unlinkSync(checkoutLock);
  }
}

function currentInventory(owner, store) {
  const { id, checkout, exactVersion } = owner;
  const inventory = liveDependencyInventory(store);
  const current = inventory.owners.find((entry) => entry.checkout === checkout && entry.id === id);
  if (current?.status !== "current" || current.exactVersion !== exactVersion
      || current.installed.realpath !== owner.installed.realpath) {
    throw new Error("The selected installed owner or its dependency target changed; rerun dependency-audit");
  }
  return inventory;
}

function assertAvailableTarget(owner, store, expected) {
  const { groups } = currentInventory(owner, store);
  const targets = groups.find(({ version }) => version === owner.exactVersion)?.targets ?? [];
  if (expected && inside(store, expected)) return;
  const conflict = targets.find(({ realpath }) => inside(store, realpath) && realpath !== expected);
  if (conflict) {
    const action = expected ? "" : " Use --shared-host with the approved target.";
    throw new Error(`An installed owner already uses a shared target for this version: ${conflict.realpath}.${action}`);
  }
}

function rollbackPrefix(owner) {
  return `.tr-dependency-rollback-${owner.id}-`;
}

function fileDigest(root, file) {
  return createHash("sha256").update(regularFile(path.join(root, file))).digest("hex");
}

// pnpm's prune walks <store>/projects/<short sha256 of project path> to find
// live projections. An exchange moves the projection away from the registered stage.
function projectRegistration(store, project) {
  const key = createHash("sha256").update(project).digest("hex").slice(0, 32);
  return path.join(path.dirname(store), "projects", key);
}

function registeredProject(link, project) {
  return fileIfPresent(link)?.isSymbolicLink() && fs.realpathSync(link) === project;
}

function unregisterProject(link, project) {
  if (registeredProject(link, project)) fs.unlinkSync(link);
}

function registerMigratedProject(store, stage, root) {
  if (!registeredProject(projectRegistration(store, stage), stage)) {
    throw new Error("pnpm did not register the staged global store projection");
  }
  const link = projectRegistration(store, root);
  try {
    fs.symlinkSync(path.relative(path.dirname(link), root), link);
    return link;
  } catch (error) {
    if (error.code !== "EEXIST" || !registeredProject(link, root)) throw error;
    return null;
  }
}

export async function migrateDependency(owner, { apply, quiesced, sharedHost, provisionFirst, allowStoreTarget = false }) {
  assertOwner(owner);
  if ([provisionFirst, allowStoreTarget, sharedHost !== undefined].filter(Boolean).length > 1) {
    throw new Error("Choose one of --provision-first, --allow-store-target, or --shared-host");
  }
  if (!apply) return { status: "preview", owner, changes: [MANIFEST, WORKSPACE, PNPM_LOCK, "node_modules"] };
  requireQuiesced(quiesced);
  if (!provisionFirst && !allowStoreTarget && !path.isAbsolute(sharedHost ?? "")) {
    throw new Error("Apply requires --shared-host with the proven absolute package realpath or --provision-first");
  }
  const root = owner.checkout;
  verifyWorkspaceScope(root);
  const store = globalVirtualStore(path.dirname(root));
  const expected = (provisionFirst || allowStoreTarget) ? null : approvedHost(store, sharedHost, owner.exactVersion);
  if ((provisionFirst || allowStoreTarget) && (owner.installed.layout !== "checkout-copy" || owner.installed.symlink)) {
    throw new Error("First provisioning requires a regular npm host tree in the selected checkout");
  }
  const lockHost = expected ?? owner.installed.realpath;
  return withDependencyLocks(owner, store, lockHost, () => {
    if (owner.installed.realpath === expected) {
      currentInventory(owner, store);
      const yaml = createRequire(path.join(lockHost, MANIFEST))("yaml");
      sharedSettings(root, yaml);
      verifyRuntime(root, store, expected, owner.exactVersion);
      return { status: "already-shared", owner, sharedHost: expected };
    }
    if (!allowStoreTarget) assertAvailableTarget(owner, store, expected);
    const yaml = createRequire(path.join(lockHost, MANIFEST))("yaml");
    return migrateOwner(owner, store, expected, yaml, { allowStoreTarget });
  });
}

function migrateOwner(owner, store, expected, yaml, { allowStoreTarget = false } = {}) {
  const { checkout: root, exactVersion: version } = owner;
  const manifestFile = path.join(root, MANIFEST);
  const manifest = regularFile(manifestFile);
  const pkg = JSON.parse(manifest);
  if (owner.installed.layout !== "checkout-copy" || owner.installed.symlink
      || (pkg.packageManager && !pkg.packageManager.startsWith("npm@"))
      || pkg.workspaces || INSTALL_HOOKS.some((hook) => pkg.scripts?.[hook])) {
    throw new Error("Migration requires a standalone npm checkout with a regular host tree and no root install hooks");
  }
  for (const file of [WORKSPACE, PNPM_LOCK, "npm-shrinkwrap.json", "yarn.lock", ".npmrc", ".pnpmfile.cjs", "pnpmfile.cjs"]) {
    if (fileIfPresent(path.join(root, file))) throw new Error(`Migration would conflict with existing ${file}`);
  }
  const npmLock = regularFile(path.join(root, NPM_LOCK));
  const lock = JSON.parse(npmLock);
  const builds = npmLockConfiguration(pkg, lock);
  const overrides = workspaceOverrides(pkg.overrides);
  const snapshot = { manifest, npmLock, tree: installedTree(root) };
  // The atomic exchange is between the two checkout-local directories.
  // pnpm's global virtual store and content-addressed files live together on
  // the configured store volume; the checkout contains relocatable links.
  // Do not require the external store to share the checkout's filesystem.
  if (!fs.statSync(expected ?? existingDirectory(store)).isDirectory()) {
    throw new Error("Shared store is not a directory");
  }
  if (lock.packages[`node_modules/${HOST}`]?.version !== version) throw new Error("Host pin disagrees with the npm lockfile");

  const pnpm = run("pnpm", ["--version"], { cwd: path.dirname(root) });
  if (!EXACT_VERSION.test(pnpm)) throw new Error("An exact pnpm executable version is required");
  let stage;
  let retain = false;
  try {
    assertIdle(owner);
    assertUnchanged(root, snapshot);
    stage = fs.mkdtempSync(path.join(path.dirname(root), rollbackPrefix(owner)));
    const fileMode = fs.statSync(manifestFile).mode & 0o777;
    const originalManifest = path.join(stage, BEFORE);
    fs.writeFileSync(originalManifest, manifest, { mode: fileMode });
    fs.writeFileSync(path.join(stage, NPM_LOCK), npmLock);
    const indent = /\n([ \t]+)"/.exec(manifest.toString())?.[1] ?? "  ";
    const candidate = JSON.stringify({ ...pkg, packageManager: `pnpm@${pnpm}` }, null, indent) + "\n";
    fs.writeFileSync(path.join(stage, MANIFEST), candidate, { mode: fileMode });
    const allowBuilds = builds.length ? `\nallowBuilds:\n${builds.map((name) => `  ${JSON.stringify(name)}: true`).join("\n")}` : "";
    const configuredOverrides = Object.entries(overrides).map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`);
    const overrideConfig = configuredOverrides.length ? `\noverrides:\n${configuredOverrides.join("\n")}` : "";
    fs.writeFileSync(path.join(stage, WORKSPACE), `nodeLinker: isolated\nvirtualStoreType: global\npackageImportMethod: auto${allowBuilds}${overrideConfig}\n`);
    const storeDir = path.dirname(path.dirname(store));
    run("pnpm", ["--store-dir", storeDir, "import"], { cwd: stage, timeout: 180_000 });
    const stagedLock = path.join(stage, PNPM_LOCK);
    const frozen = regularFile(stagedLock);
    const documents = yaml.parseAllDocuments(frozen.toString()).map((document) => {
      if (document.errors.length) throw document.errors[0];
      return document.toJS();
    });
    const verifiedLockResolutions = verifyImportedLock(lock, projectLockDocument(documents));
    run("pnpm", ["--store-dir", storeDir, "install", "--frozen-lockfile", "--prefer-offline", "--prod=false", "--reporter=append-only"], { cwd: stage, timeout: 900_000 });
    if (!regularFile(stagedLock).equals(frozen)) throw new Error("Frozen install changed the staged lockfile");
    const target = expected ?? approvedHost(store, inspectHost(stage, store).realpath ?? "", version);
    verifyRuntime(stage, store, target, version);
    if (!allowStoreTarget) assertAvailableTarget(owner, store, expected);
    assertIdle(owner);
    assertUnchanged(root, snapshot);

    const written = [];
    const stagedTree = path.join(stage, "node_modules");
    let registration;
    try {
      for (const file of [PNPM_LOCK, WORKSPACE]) {
        const dest = path.join(root, file);
        fs.linkSync(path.join(stage, file), dest);
        written.push(dest);
      }
      fs.renameSync(path.join(stage, MANIFEST), manifestFile);
      written.push(manifestFile);
      registration = registerMigratedProject(store, stage, root);
      exchangeDirectories(stagedTree, snapshot.tree.path);
      const installed = verifyRuntime(root, store, target, version);
      unregisterProject(projectRegistration(store, stage), stage);
      const archive = fs.statSync(stage);
      fs.writeFileSync(path.join(stage, RECEIPT), JSON.stringify({
        version, id: owner.id, checkout: root, rollback: stage, sharedHost: installed.realpath,
        archive: { dev: archive.dev, ino: archive.ino },
        priorTree: { dev: snapshot.tree.dev, ino: snapshot.tree.ino },
        lockDigest: fileDigest(root, PNPM_LOCK), workspaceDigest: fileDigest(root, WORKSPACE),
      }) + "\n", { flag: "wx", mode: 0o600 });
      retain = true;
      return { status: "migrated", id: owner.id, checkout: root, sharedHost: installed.realpath, version,
        packageManager: `pnpm@${pnpm}`, verifiedLockResolutions, rollback: stage };
    } catch (error) {
      try {
        // The native call can succeed even if its process dies before reporting
        // success. Inspect the original inode before cleaning any staged tree.
        if (sameDirectory(stagedTree, snapshot.tree)) exchangeDirectories(stagedTree, snapshot.tree.path);
        if (!sameDirectory(snapshot.tree.path, snapshot.tree)) throw new Error("Original dependency tree could not be confirmed");
        for (const dest of written.reverse()) {
          if (dest === manifestFile) fs.renameSync(originalManifest, manifestFile);
          else fs.unlinkSync(dest);
        }
        if (registration) unregisterProject(registration, root);
      } catch (restoreError) {
        retain = true;
        throw new Error(`${error.message}. Automatic restore failed: ${restoreError.message}. Recovery files retained at ${stage}`);
      }
      throw error;
    }
  } finally {
    if (stage && !retain && !sameDirectory(path.join(stage, "node_modules"), snapshot.tree)) {
      unregisterProject(projectRegistration(store, stage), stage);
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}

export async function finalizeDependency(owner, { rollback, quiesced }) {
  assertOwner(owner);
  requireQuiesced(quiesced);
  const { checkout: root, exactVersion: version, id } = owner;
  if (!path.isAbsolute(rollback ?? "") || path.dirname(rollback) !== path.dirname(root)
      || !path.basename(rollback).startsWith(rollbackPrefix(owner)) || fs.realpathSync(rollback) !== rollback) {
    throw new Error("Select the canonical same-parent rollback path reported by dependency-migrate");
  }
  const store = globalVirtualStore(path.dirname(root));
  const receiptFile = path.join(rollback, RECEIPT);
  const record = regularFile(receiptFile);
  const receipt = JSON.parse(record);
  if (receipt.checkout !== root || receipt.id !== id || receipt.version !== version || receipt.rollback !== rollback
      || receipt.sharedHost !== owner.installed.realpath) {
    throw new Error("Rollback does not match the selected owner and verified shared target");
  }
  const expected = approvedHost(store, owner.installed.realpath ?? "", version);
  return withDependencyLocks(owner, store, expected, () => {
    const prior = path.join(rollback, "node_modules");
    if (!sameDirectory(rollback, receipt.archive) || !regularFile(receiptFile).equals(record)
        || (fileIfPresent(prior) && !sameDirectory(prior, receipt.priorTree))) {
      throw new Error("Rollback does not match the recorded archive or original tree");
    }
    const entries = fs.readdirSync(rollback, { withFileTypes: true });
    if (entries.some((entry) => entry.name === "node_modules" ? !entry.isDirectory()
      : ![...ARCHIVE_FILES, RECEIPT].includes(entry.name) || !entry.isFile())) {
      throw new Error("Rollback contains files outside the recorded migration archive");
    }
    const yaml = createRequire(path.join(expected, MANIFEST))("yaml");
    currentInventory(owner, store);
    sharedSettings(root, yaml);
    if (receipt.lockDigest !== fileDigest(root, PNPM_LOCK) || receipt.workspaceDigest !== fileDigest(root, WORKSPACE)) {
      throw new Error("Active shared dependency graph or workspace settings changed after migration");
    }
    if (!registeredProject(projectRegistration(store, root), root)) {
      throw new Error("Active owner is missing its pnpm store registration");
    }
    installedTree(root);
    verifyRuntime(root, store, expected, version);
    assertIdle(owner, [rollback]);
    // Keep the receipt until the archive contents are gone so a partial cleanup can be retried.
    fs.rmSync(prior, { recursive: true, force: true });
    for (const file of ARCHIVE_FILES) fs.rmSync(path.join(rollback, file), { force: true });
    fs.unlinkSync(receiptFile);
    fs.rmdirSync(rollback);
    return { status: "finalized", id, checkout: root, version, sharedHost: expected, rollback };
  });
}
