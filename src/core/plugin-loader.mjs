import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { validateAppCliSpec } from './plugin-contracts/app-cli.mjs';
import { validateUiSpec } from './plugin-contracts/ui.mjs';
import { validateConfigurationSpec } from './plugin-contracts/configuration.mjs';
import { validateManifestContract } from './plugin-contracts/manifest.mjs';
import { validateStartupCheck } from './plugin-contracts/startup-check.mjs';
import { NPM_DEFAULT_PLUGIN_EXPORTS } from './default-plugins.mjs';

const ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const USE_CASE_PATTERN = /^[a-z][a-z0-9-]{1,47}$/;
const CRON_FIELD_PATTERN = /^[\d*,/-]+$/;

/** Root of the installed total-recall package (holds `plugins/` with the bundled sources). */
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Where plugins live. Everything a brain owns sits under `skills/total-recall/`
 * — `.agent/` itself holds only `skills/` and `secrets.enc`.
 */
export function projectPluginsDir(projectRoot = process.cwd()) {
  return path.join(projectRoot, '.agent', 'skills', 'total-recall', 'plugins');
}

export function globalPluginsDir() {
  // A staged server can use its matching plugin packages with the same brain and Auth store.
  if (process.env.TR_RUNTIME_PLUGINS_DIR) return path.resolve(process.env.TR_RUNTIME_PLUGINS_DIR);
  const agentDir = process.env.AGENT_DIR || process.env._TR_TEST_AGENT_DIR || path.join(os.homedir(), '.agent');
  return path.join(agentDir, 'skills', 'total-recall', 'plugins');
}

export function bundledPluginsDir() {
  return path.join(PACKAGE_ROOT, 'scaffold', '.agent', 'skills', 'total-recall', 'plugins');
}

export function bundledPluginSource(id, sourceDir = bundledPluginsDir()) {
  if (sourceDir === bundledPluginsDir() && Object.hasOwn(NPM_DEFAULT_PLUGIN_EXPORTS, id)) {
    // Resolve the package-relative entry because the owner does not export its manifest.
    const entry = fileURLToPath(import.meta.resolve(NPM_DEFAULT_PLUGIN_EXPORTS[id]));
    return fs.realpathSync(path.resolve(path.dirname(entry), '..'));
  }
  return path.join(sourceDir, id);
}

/** The vault that owns records for plugins installed in `pluginsDir` (`<brain>/plugins` → `<brain>/memory-vault`). */
export function vaultForPluginsDir(pluginsDir) {
  return path.join(path.dirname(pluginsDir), 'memory-vault');
}

/**
 * The project a vault belongs to. A brain vault sits at
 * `<project>/.agent/skills/total-recall/memory-vault`, four levels below the
 * project root. Only used when the caller did not pass an explicit root.
 */
export function resolveProjectRoot(projectRoot, vaultDir) {
  if (!vaultDir || (projectRoot && projectRoot !== process.cwd())) return projectRoot || process.cwd();
  const parent = path.resolve(vaultDir, '..', '..', '..', '..');
  return fs.existsSync(path.join(parent, '.agent')) ? parent : (projectRoot || process.cwd());
}

/** True when a 5-field cron expression is syntactically plausible. The scheduling owner checks semantics. */
export function isCronExpression(expr) {
  if (typeof expr !== 'string') return false;
  const fields = expr.trim().split(/\s+/);
  return fields.length === 5 && fields.every((f) => CRON_FIELD_PATTERN.test(f));
}

/**
 * Validates that a path is relative, normalized, and cannot traverse above its root.
 * Rejects absolute paths, null bytes, and any use of parent directory traversal ('..').
 */
export function isSafeRelativePath(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  if (p.includes('\0')) return false;
  if (path.isAbsolute(p) || p.startsWith('/') || p.startsWith('\\')) return false;
  if (p.split(/[\\/]/).includes('..')) return false;
  const normalized = path.normalize(p);
  if (normalized === '..' || normalized.startsWith('..' + path.sep) || normalized.includes(path.sep + '..' + path.sep) || normalized.endsWith(path.sep + '..')) return false;
  return true;
}

/** Resolve an existing plugin-owned file without following a symlink outside its root. */
export function resolvePluginFile(pluginDir, relativePath) {
  if (!isSafeRelativePath(relativePath)) throw new Error('Plugin path is unsafe or outside the plugin directory');
  const root = fs.realpathSync(pluginDir);
  const target = fs.realpathSync(path.resolve(root, relativePath));
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Plugin file resolves outside the plugin directory');
  }
  if (!fs.statSync(target).isFile()) throw new Error('Plugin path must resolve to a file');
  return target;
}

/**
 * Validates a plugin manifest object against Total Recall plugin standards.
 * @param {object} manifest - Parsed plugin.json object
 * @returns {{ valid: boolean, errors: string[] }}
 */
export function validatePluginManifest(manifest) {
  const errors = [];

  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, errors: ['Manifest must be a non-null object'] };
  }
  if (manifest.configuration !== undefined) errors.push(...validateConfigurationSpec(manifest.configuration));
  const contract = validateManifestContract(manifest);
  errors.push(...contract.errors);
  errors.push(...validateStartupCheck(manifest));

  if (!manifest.id || typeof manifest.id !== 'string') {
    errors.push("Missing required field 'id'");
  } else if (!ID_PATTERN.test(manifest.id)) {
    errors.push(`Invalid id '${manifest.id}': must be lowercase kebab-case (^[a-z][a-z0-9-]{1,63}$)`);
  }

  if (!manifest.name || typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    errors.push("Missing required field 'name'");
  }

  if (!manifest.version || typeof manifest.version !== 'string') {
    errors.push("Missing required field 'version'");
  } else if (!VERSION_PATTERN.test(manifest.version)) {
    errors.push(`Invalid version '${manifest.version}': must follow semantic versioning (e.g. 1.0.0)`);
  }

  if (!manifest.description || typeof manifest.description !== 'string' || manifest.description.trim().length < 5) {
    errors.push("Missing required field 'description' (minimum 5 characters)");
  }

  if (manifest.use_cases !== undefined) {
    if (!Array.isArray(manifest.use_cases)) {
      errors.push("'use_cases' must be an array of kebab-case strings");
    } else {
      for (const u of manifest.use_cases) {
        if (typeof u !== 'string' || !USE_CASE_PATTERN.test(u)) {
          errors.push(`Invalid use case '${u}': must be kebab-case`);
        }
      }
    }
  }

  if (manifest.ssss_schemas?.categories) {
    if (!Array.isArray(manifest.ssss_schemas.categories)) {
      errors.push("'ssss_schemas.categories' must be an array");
    } else {
      for (const cat of manifest.ssss_schemas.categories) {
        if (!cat.name || typeof cat.name !== 'string') {
          errors.push("Each category in 'ssss_schemas.categories' must have a string 'name'");
        }
      }
    }
  }

  if (manifest.tasks) {
    if (!Array.isArray(manifest.tasks)) {
      errors.push("'tasks' must be an array");
    } else {
      for (const t of manifest.tasks) {
        if (!t || !t.intent || !t.schedule) {
          errors.push("Each task must define 'intent' and 'schedule'");
          continue;
        }
        if (!isCronExpression(t.schedule)) {
          errors.push(`Task '${t.intent}' has an invalid schedule '${t.schedule}': expected 5-field cron`);
        }
        // A task is a plugin CLI subcommand run on a schedule. Without a
        // command and a handler there is nothing to run, and a task that is
        // displayed but never executes is worse than no task.
        if (!t.command || typeof t.command !== 'string') {
          errors.push(`Task '${t.intent}' must define 'command' (the plugin CLI subcommand to run)`);
        }
        if (!manifest.cli?.handler) {
          errors.push(`Task '${t.intent}' requires 'cli.handler' to run its command`);
        }
        if (t.placement !== undefined && !['per-node', 'selected-node'].includes(t.placement)) {
          errors.push(`Task '${t.intent}' has unsupported placement '${t.placement}'`);
        }
        if (t.timeout_ms !== undefined && (!Number.isInteger(t.timeout_ms) || t.timeout_ms < 1 || t.timeout_ms > 600000)) errors.push(`Task '${t.intent}' timeout_ms must be 1..600000`);
      }
    }
  }

  if (manifest.cli?.handler && !isSafeRelativePath(manifest.cli.handler)) {
    errors.push("cli.handler must be a safe relative path without directory traversal");
  }

  if (manifest.compile?.generator && !isSafeRelativePath(manifest.compile.generator)) {
    errors.push("compile.generator must be a safe relative path without directory traversal");
  }

  if (manifest.deploy !== undefined) {
    if (typeof manifest.deploy !== 'object' || manifest.deploy === null) {
      errors.push("'deploy' must be an object");
    } else {
      if (manifest.deploy.targets !== undefined) {
        if (!Array.isArray(manifest.deploy.targets) || manifest.deploy.targets.length === 0) {
          errors.push("'deploy.targets' must be a non-empty array of target names");
        } else {
          for (const t of manifest.deploy.targets) {
            if (typeof t !== 'string' || !t.trim()) {
              errors.push(`Invalid deploy target '${t}': must be a non-empty string`);
            }
          }
        }
      }
      if (manifest.deploy.required_ssss_version !== undefined) {
        if (typeof manifest.deploy.required_ssss_version !== 'string' || !manifest.deploy.required_ssss_version.trim()) {
          errors.push("'deploy.required_ssss_version' must be a non-empty string");
        }
      }
      if (manifest.deploy.access_grants !== undefined) {
        if (!Array.isArray(manifest.deploy.access_grants)) {
          errors.push("'deploy.access_grants' must be an array of permission strings");
        } else {
          const GRANT_PATTERN = /^[a-z0-9_-]+(:[a-z0-9_*-]+)*$/;
          for (const g of manifest.deploy.access_grants) {
            if (typeof g !== 'string' || !GRANT_PATTERN.test(g)) {
              errors.push(`Invalid access grant '${g}': must follow format domain:action (e.g. ssss:vault:read)`);
            }
          }
        }
      }
      if (manifest.deploy.adapter !== undefined) {
        if (typeof manifest.deploy.adapter !== 'string' || !manifest.deploy.adapter.trim()) {
          errors.push("'deploy.adapter' must be a non-empty string");
        }
      }
      if (manifest.deploy.resources !== undefined) {
        if (typeof manifest.deploy.resources !== 'object' || manifest.deploy.resources === null) {
          errors.push("'deploy.resources' must be an object");
        }
      }
    }
  }

  if (manifest.skills !== undefined) {
    if (!Array.isArray(manifest.skills)) {
      errors.push("'skills' must be an array");
    } else {
      for (const s of manifest.skills) {
        if (!s || typeof s !== 'object') {
          errors.push("Each entry in 'skills' must be an object");
          continue;
        }
        if (!s.id || typeof s.id !== 'string') {
          errors.push("Each skill entry must have a string 'id'");
        }
        if (!s.path || !isSafeRelativePath(s.path)) {
          errors.push(`Skill '${s.id || 'unknown'}' has invalid or unsafe 'path': must be safe relative path`);
        }
      }
    }
  }

  if (manifest.commands !== undefined) {
    if (!Array.isArray(manifest.commands)) {
      errors.push("'commands' must be an array");
    } else {
      for (const c of manifest.commands) {
        if (!c || typeof c !== 'object') {
          errors.push("Each entry in 'commands' must be an object");
          continue;
        }
        if (typeof c.name !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(c.name)) {
          errors.push("Each command entry must have a safe lowercase kebab-case 'name'");
        }
        if (!c.handler || !isSafeRelativePath(c.handler)) {
          errors.push(`Command '${c.name || 'unknown'}' has invalid or unsafe 'handler': must be safe relative path`);
        }
        if (c.effect !== undefined && !['read', 'write', 'destructive'].includes(c.effect)) {
          errors.push(`Command '${c.name || 'unknown'}' effect must be read, write or destructive`);
        } else if (c.effect === 'read' && c.background === true) {
          errors.push(`Command '${c.name || 'unknown'}' cannot declare a read effect because background execution writes reports`);
        }
        if (c.background !== undefined && typeof c.background !== 'boolean') {
          errors.push(`Command '${c.name || 'unknown'}' background must be boolean`);
        }
      }
    }
  }

  if (manifest.ui !== undefined) {
    errors.push(...validateUiSpec(manifest.ui));
  }

  if (manifest.runtime !== undefined) {
    const runtime = manifest.runtime;
    if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) errors.push('runtime must be an object');
    else {
      if (runtime.modules !== undefined && (!runtime.modules || typeof runtime.modules !== 'object' || Array.isArray(runtime.modules))) errors.push('runtime.modules must be an object');
      else for (const [name, file] of Object.entries(runtime.modules || {})) {
        if (!/^[a-z][a-z0-9-]*$/.test(name) || !isSafeRelativePath(file)) errors.push(`Invalid runtime module ${name}`);
      }
      if (runtime.routers !== undefined && (!Array.isArray(runtime.routers) || runtime.routers.some(file => !isSafeRelativePath(file)))) errors.push('runtime.routers must contain safe relative paths');
      if (runtime.upgrades !== undefined) {
        if (!Array.isArray(runtime.upgrades)) errors.push('runtime.upgrades must be an array');
        else {
          const paths = new Set();
          for (const entry of runtime.upgrades) {
            if (!entry || typeof entry.path !== 'string' || !/^\/(?:[A-Za-z0-9_/-]*)$/.test(entry.path) || paths.has(entry.path)) errors.push('runtime.upgrades requires unique absolute URL paths');
            if (!entry || typeof entry.module !== 'string' || !Object.hasOwn(runtime.modules || {}, entry.module)) errors.push('runtime.upgrades names undeclared module');
            paths.add(entry?.path);
          }
        }
      }
      // Daemon services name declared runtime modules; the daemon starts each one.
      if (runtime.daemon !== undefined) {
        if (!Array.isArray(runtime.daemon)) errors.push('runtime.daemon must be an array of runtime module names');
        else for (const name of runtime.daemon) {
          if (typeof name !== 'string' || !Object.hasOwn(runtime.modules || {}, name)) errors.push(`runtime.daemon names undeclared module ${name}`);
        }
      }
    }
  }

  if (manifest.app_cli !== undefined) {
    errors.push(...validateAppCliSpec(manifest.app_cli));
  }

  if (manifest.openwiki_hubs !== undefined) {
    if (!Array.isArray(manifest.openwiki_hubs)) {
      errors.push("'openwiki_hubs' must be an array");
    } else {
      for (const hub of manifest.openwiki_hubs) {
        if (!hub || !hub.path || !isSafeRelativePath(hub.path)) {
          errors.push("Each entry in 'openwiki_hubs' must have a safe relative 'path'");
        }
      }
    }
  }

  if (manifest.monetization !== undefined) {
    if (typeof manifest.monetization !== 'object' || manifest.monetization === null) {
      errors.push("'monetization' must be an object");
    } else {
      const allowedModels = ['free', 'one-time', 'subscription', 'metered', 'take-rate'];
      if (!manifest.monetization.model || !allowedModels.includes(manifest.monetization.model)) {
        errors.push(`'monetization.model' must be one of: ${allowedModels.join(', ')}`);
      }
      if (manifest.monetization.price_cents !== undefined) {
        if (typeof manifest.monetization.price_cents !== 'number' || manifest.monetization.price_cents < 0 || !Number.isInteger(manifest.monetization.price_cents)) {
          errors.push("'monetization.price_cents' must be a non-negative integer");
        }
      }
      if (manifest.monetization.take_rate_basis_points !== undefined) {
        if (typeof manifest.monetization.take_rate_basis_points !== 'number' || manifest.monetization.take_rate_basis_points < 0 || manifest.monetization.take_rate_basis_points > 10000 || !Number.isInteger(manifest.monetization.take_rate_basis_points)) {
          errors.push("'monetization.take_rate_basis_points' must be an integer between 0 and 10000");
        }
      }
      if (manifest.monetization.license_key_secret !== undefined) {
        if (typeof manifest.monetization.license_key_secret !== 'string' || !/^[A-Z0-9_]{1,64}$/.test(manifest.monetization.license_key_secret)) {
          errors.push("'monetization.license_key_secret' must be an uppercase alphanumeric identifier");
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings: contract.warnings
  };
}

/** Read and validate every `<dir>/<name>/plugin.json` under one plugins directory. */
export function readPluginsDir(dir, scope) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    // Staging directories from an in-flight install are never plugins.
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const pluginDir = path.join(dir, entry.name);
    const manifestPath = path.join(pluginDir, 'plugin.json');
    if (!fs.existsSync(manifestPath)) {
      // A link whose target is gone is a broken install, not "nothing here": report it so
      // `plugin list` shows it and `plugin remove` can clear it. Plain folders without a
      // manifest are still ignored.
      if (entry.isSymbolicLink() && !fs.existsSync(pluginDir)) {
        let target = '';
        try { target = fs.readlinkSync(pluginDir); } catch { /* unreadable link */ }
        out.push({
          id: entry.name,
          manifest: {},
          dir: pluginDir,
          pluginsDir: dir,
          manifestPath,
          scope,
          linked: true,
          broken: true,
          valid: false,
          errors: [`Linked plugin target is missing${target ? `: ${target}` : ''}. Remove it with: total-recall plugin remove ${entry.name}`],
          warnings: []
        });
      }
      continue;
    }

    out.push(readPlugin(entry.name, pluginDir, scope, entry.isSymbolicLink()));
  }
  return out;
}

function readPlugin(id, dir, scope, linked) {
  const manifestPath = path.join(dir, 'plugin.json');
  const location = { dir, pluginsDir: path.dirname(dir), manifestPath, scope, linked };
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const validation = validatePluginManifest(manifest);
    return { id: manifest.id || id, manifest, ...location, ...validation };
  } catch (err) {
    return { id, manifest: {}, ...location, valid: false, errors: [`JSON parse error: ${err.message}`] };
  }
}

function readNpmDefaultPlugins(scope) {
  return Object.keys(NPM_DEFAULT_PLUGIN_EXPORTS).map(id => {
    const plugin = readPlugin(id, bundledPluginSource(id), scope, false);
    if (plugin.id === id) return plugin;
    return { ...plugin, id, valid: false, errors: [...plugin.errors, `Expected plugin identity ${id}`] };
  });
}

/**
 * Discover installed plugins across project and global directories.
 * A project plugin shadows a global plugin with the same id.
 * @param {string|null} [projectRoot] - Current project root, or null for only shared and bundled plugins
 */
export function discoverPlugins(projectRoot = process.cwd()) {
  const seen = new Set();
  const plugins = [];
  const global = globalPluginsDir();
  // Nothing is installed per repository: every plugin lives in the shared
  // folder, and a repository only switches it on or off. A leftover repository
  // plugin folder is never read (`plugin copies` reports and removes it).
  // `projectRoot` stays in the signature for callers; discovery no longer depends on it.
  const sources = [
    [global, 'global'],
    [bundledPluginsDir(), 'scaffold']
  ];
  const visited = new Set();
  for (const [dir, scope] of sources) {
    const resolved = path.resolve(dir);
    if (visited.has(resolved)) continue;
    visited.add(resolved);
    for (const p of readPluginsDir(dir, scope)) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      plugins.push(p);
    }
  }
  for (const plugin of readNpmDefaultPlugins('scaffold')) {
    if (!seen.has(plugin.id)) plugins.push(plugin);
  }
  return plugins;
}

/** Plugins shipped inside the total-recall package or repository, installable on any node. */
export function listBundledPlugins(projectRoot = process.cwd()) {
  const out = readNpmDefaultPlugins('bundled');
  const seen = new Set(out.map(plugin => plugin.id));
  // Each plugin repository owns its own manifest, and nothing keeps a second
  // copy of it. A shared fixture describing a plugin would be a competing
  // definition of that plugin, and it drifts.
  const dirs = [bundledPluginsDir(), path.join(PACKAGE_ROOT, '.agent', 'skills', 'total-recall', 'plugins')];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const p of readPluginsDir(dir, 'bundled')) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        out.push(p);
      }
    }
  }
  return out;
}

/**
 * Retrieve a specific plugin by id.
 */
export function getPlugin(id, projectRoot = process.cwd()) {
  const plugins = discoverPlugins(projectRoot);
  return plugins.find(p => p.id === id) || null;
}

export const getPluginById = getPlugin;

/**
 * Collect all SSSS categories declared across all active, valid plugins.
 */
export function getPluginCategories(projectRoot = process.cwd()) {
  const plugins = discoverPlugins(projectRoot);
  const categories = [];

  for (const p of plugins) {
    if (!p.valid) continue;
    const cats = p.manifest.ssss_schemas?.categories || [];
    for (const c of cats) {
      categories.push({
        pluginId: p.id,
        name: c.name,
        description: c.description || '',
        node_type: c.node_type || 'memory',
        template: c.template ? path.resolve(p.dir, c.template) : null
      });
    }
  }

  return categories;
}

/**
 * Collect all filesystem paths watched by installed plugins for plugin-directed compilation.
 */
export function getPluginWatchPaths(projectRoot = process.cwd(), vaultDir) {
  const resolvedProjectRoot = resolveProjectRoot(projectRoot, vaultDir);
  const plugins = discoverPlugins(resolvedProjectRoot);
  const paths = new Set();

  for (const plugin of plugins) {
    if (!plugin.valid) continue;
    const { manifest, dir } = plugin;
    if (manifest.compile?.watch && Array.isArray(manifest.compile.watch)) {
      for (const item of manifest.compile.watch) {
        // Resolve relative to plugin dir or project root
        const p1 = path.resolve(dir, item);
        if (fs.existsSync(p1)) {
          paths.add(p1);
        } else {
          const p2 = path.resolve(resolvedProjectRoot, item);
          if (fs.existsSync(p2)) {
            paths.add(p2);
          }
        }
      }
    }
  }

  return Array.from(paths);
}

/**
 * Return normalized monetization parameters and pricing description.
 */
export function getPluginMonetization(plugin) {
  if (!plugin?.manifest?.monetization) {
    return {
      model: 'free',
      requiresLicense: false,
      priceFormatted: 'Free'
    };
  }
  const m = plugin.manifest.monetization;
  const isPaid = m.model !== 'free';
  return {
    ...m,
    requiresLicense: isPaid && Boolean(m.license_key_secret),
    priceFormatted: m.price_cents !== undefined
      ? `$${(m.price_cents / 100).toFixed(2)}`
      : (m.model === 'take-rate' ? `${(m.take_rate_basis_points || 0) / 100}% platform fee` : 'Custom')
  };
}
