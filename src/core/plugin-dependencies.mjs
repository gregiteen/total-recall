/** Preserve compatible owner dependencies and wire missing scaffold dependencies to host packages. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PACKAGE_ROOT } from './plugin-loader.mjs';

function matchesVersion(name, range, version) {
  const match = /^(\^|~)?(\d+)\.(\d+)\.(\d+)$/.exec(range);
  const actual = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match || !actual) throw new Error(`Unsupported plugin dependency contract ${name}`);
  const wanted = match.slice(2).map(Number), have = actual.slice(1).map(Number);
  const atLeast = have[0] > wanted[0] || have[0] === wanted[0] && (have[1] > wanted[1] || have[1] === wanted[1] && have[2] >= wanted[2]);
  return match[1] === '^' ? have[0] === wanted[0] && (wanted[0] !== 0 || have[1] === wanted[1]) && atLeast
    : match[1] === '~' ? have[0] === wanted[0] && have[1] === wanted[1] && atLeast : version === range;
}

export function preparePluginDependencies(pluginDir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8'));
  const host = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const require = createRequire(path.join(PACKAGE_ROOT, 'package.json'));
  for (const [name, range] of Object.entries(manifest.dependencies || {})) {
    const target = path.join(pluginDir, 'node_modules', name);
    const installedManifest = path.join(target, 'package.json');
    if (fs.existsSync(installedManifest)) {
      const installed = JSON.parse(fs.readFileSync(installedManifest, 'utf8'));
      if (installed.name === name && matchesVersion(name, range, installed.version)) continue;
    }
    // Never report a successful wiring operation while an incompatible owner
    // directory, file or stale link still shadows the compatible host package.
    // Preserve owner-managed bytes; repair belongs to the package manager.
    if (fs.lstatSync(target, { throwIfNoEntry: false })) {
      throw new Error(`Existing plugin dependency ${name} does not satisfy ${range}; reconcile it with the owner package manager`);
    }
    let source;
    if (name === host.name) source = PACKAGE_ROOT;
    else {
      const alias = Object.entries(host.dependencies || {}).find(([, spec]) => typeof spec === 'string' && spec.startsWith(`npm:${name}@`))?.[0];
      const targetPkg = alias || name;
      try {
        source = path.dirname(require.resolve(targetPkg));
      } catch {
        source = path.dirname(require.resolve(`${targetPkg}/package.json`));
      }
      while (true) {
        const file = path.join(source, 'package.json');
        if (fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).name === name) break;
        const parent = path.dirname(source);
        if (parent === source) throw new Error(`Required plugin dependency ${name} is unavailable`);
        source = parent;
      }
    }
    const version = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8')).version;
    if (!matchesVersion(name, range, version)) throw new Error(`Installed plugin dependency ${name} does not satisfy its declared version`);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error(`Existing plugin dependency ${name} changed during wiring`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(source, target, 'junction');
  }
}
