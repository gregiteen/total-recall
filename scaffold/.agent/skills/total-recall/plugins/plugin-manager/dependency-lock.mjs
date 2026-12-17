import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const packageName = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;

export function workspaceOverrides(overrides = {}) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) throw new Error("Invalid npm overrides");
  for (const [key, spec] of Object.entries(overrides)) {
    if (!packageName.test(key) || typeof spec !== "string" || spec.startsWith("$")) {
      throw new Error(`Cannot safely translate npm override ${key}`);
    }
  }
  return overrides;
}

function nameFromLocation(location) {
  return location.slice(location.lastIndexOf("node_modules/") + "node_modules/".length);
}

export function npmLockConfiguration(manifest, lock) {
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) throw new Error("An npm v3 package-lock.json is required");
  for (const field of fields) {
    if (!isDeepStrictEqual(manifest[field] ?? {}, lock.packages[""][field] ?? {})) {
      throw new Error(`package.json and package-lock.json disagree on ${field}`);
    }
  }
  const scripts = new Set();
  for (const [location, artifact] of Object.entries(lock.packages)) {
    if (!location) continue;
    const name = artifact.name ?? nameFromLocation(location);
    if (artifact.link || artifact.inBundle || !packageName.test(name)
        || !artifact.resolved?.startsWith("https://") || !artifact.integrity?.startsWith("sha512-")) {
      throw new Error(`Unsupported npm lock artifact at ${location}`);
    }
    if (artifact.hasInstallScript) scripts.add(name);
  }
  return [...scripts].sort();
}

function npmLookup(packages, from, name) {
  if (!packageName.test(name)) throw new Error(`Invalid lock dependency name: ${name}`);
  let dir = from || ".";
  for (;;) {
    if (path.posix.basename(dir) !== "node_modules") {
      const location = path.posix.join(dir, "node_modules", name);
      if (Object.hasOwn(packages, location)) return location;
    }
    if (dir === ".") return null;
    dir = path.posix.dirname(dir);
  }
}

function nodeKey(snapshots, name, ref) {
  if (typeof ref !== "string") return null;
  const direct = `${name}@${ref}`;
  if (Object.hasOwn(snapshots, direct)) return direct;
  return Object.hasOwn(snapshots, ref) ? ref : null; // npm alias
}

function dependencyNames(artifact, root) {
  return new Set([
    ...Object.keys(artifact.dependencies ?? {}),
    ...Object.keys(artifact.optionalDependencies ?? {}),
    ...Object.keys(artifact.peerDependencies ?? {}),
    ...Object.keys(root ? artifact.devDependencies ?? {} : {}),
  ]);
}

export function projectLockDocument(documents) {
  const projects = documents.filter((doc) => {
    const importer = doc?.importers?.["."];
    return importer && !Object.hasOwn(importer, "packageManagerDependencies")
      && !Object.hasOwn(importer, "configDependencies");
  });
  if (projects.length !== 1) throw new Error("Expected one project dependency document in the pnpm lockfile");
  return projects[0];
}

// Compare logical edges by walking pairs. Physical nesting differs between npm
// and pnpm, and a package can appear in several pnpm peer contexts.
export function verifyImportedLock(npm, pnpm) {
  const npmPackages = npm.packages;
  const { packages, snapshots, importers } = pnpm;
  if (String(pnpm.lockfileVersion) !== "9.0" || !packages || !snapshots || !importers?.["."]
      || Object.keys(importers).length !== 1) throw new Error("Expected a single-project pnpm v9 lockfile");

  const visited = new Set();
  const locations = new Set();
  const walk = (npmLocation, pnpmKey, lineage) => {
    const pair = `${npmLocation}\0${pnpmKey}`;
    if (visited.has(pair)) return;
    visited.add(pair);
    locations.add(npmLocation);
    const npmArtifact = npmPackages[npmLocation];
    const pnpmArtifact = pnpmKey ? packages[pnpmKey.split("(")[0]] : null;
    if (pnpmKey) {
      const name = npmArtifact.name ?? nameFromLocation(npmLocation);
      if (pnpmKey.split("(")[0] !== `${name}@${npmArtifact.version}`
          || pnpmArtifact?.resolution?.integrity !== npmArtifact.integrity
          || (pnpmArtifact.resolution.tarball && pnpmArtifact.resolution.tarball !== npmArtifact.resolved)) {
        throw new Error(`Lock resolution changed at ${lineage} (npm ${name}@${npmArtifact.version}, pnpm ${pnpmKey.split("(")[0]})`);
      }
    }
    const pnpmSnapshot = pnpmKey ? snapshots[pnpmKey] : importers["."];
    const pnpmDependencies = {
      ...pnpmSnapshot.dependencies, ...pnpmSnapshot.devDependencies, ...pnpmSnapshot.optionalDependencies,
    };
    const declared = dependencyNames(npmArtifact, !pnpmKey);
    const names = new Set([...declared, ...Object.keys(pnpmDependencies)]);
    for (const name of names) {
      const child = `${lineage} > ${name}`;
      const npmChild = npmLookup(npmPackages, npmLocation, name);
      const target = nodeKey(snapshots, name, pnpmKey ? pnpmDependencies[name] : pnpmDependencies[name]?.version);
      if (target && !declared.has(name)) throw new Error(`An undeclared lock dependency appeared at ${child}`);
      if (!pnpmKey && pnpmDependencies[name]?.specifier !== undefined) {
        const specs = fields.filter((field) => Object.hasOwn(npmArtifact[field] ?? {}, name))
          .map((field) => npmArtifact[field][name]);
        if (!specs.includes(pnpmDependencies[name].specifier)) throw new Error(`Lock specifier changed at ${child}`);
      }
      if ((npmChild === null) !== (target === null) || (Object.hasOwn(pnpmDependencies, name) && !target)) {
        throw new Error(`Lock dependency or peer changed at ${child} (npm ${npmChild ?? "absent"}, pnpm ${target?.split("(")[0] ?? "absent"})`);
      }
      if (target) walk(npmChild, target, child);
    }
  };
  walk("", null, "project");
  const unreachable = Object.keys(npmPackages).find((location) => !locations.has(location));
  if (unreachable) throw new Error(`npm lock artifact could not be verified: ${unreachable}`);
  return visited.size - 1;
}
