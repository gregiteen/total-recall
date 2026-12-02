#!/usr/bin/env node
/**
 * Composable CLI CLI Handler
 * Executed via: npx total-recall composable-cli <subcommand>
 *
 * Also serves as the `command` subcommand entry point:
 * total-recall command <create|read|update|remove|list|show|history|rollback|test|promote>
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  commandCreate,
  commandRead,
  commandUpdate,
  commandRemove,
  commandList,
  builtinCommandNames,
  COMMAND_NAME,
  safeCommandName,
} from './src/command.mjs';
import { writeRegistry, readRegistry, listHistory, rollback, snapshotForHistory } from './src/registry.mjs';
import { getCommandTargets, legacyCommandTargets, noticeLegacy, shadowWarning } from './src/resolve.mjs';
import { ALL_RISKS } from './src/risk.mjs';
import { EXIT_CODES } from './src/contract.mjs';
import fs from 'node:fs';
import { buildCliLibrary } from './src/library.mjs';
import { MUTATIONS, compileCommandMutation } from './src/compile.mjs';
import { deleteCommandDocument, withCommandStoreLease } from './src/ssss-documents.mjs';
import { assertOutsideRepoAgent, assertStoreWrite, atomicStoreWrite, bucketFor, groupIdPattern, storeRoot } from './src/store-paths.mjs';
import { groupIds, legacyGroupDir, projectIdentity, projectRoot, resolveStoreCommand } from './src/store.mjs';
import { migrateCommands } from './src/migrate.mjs';
import { rekeyCommands } from './src/rekey.mjs';
import { releaseCommands, syncCommands } from './src/release.mjs';
import { isNativeCommandInvocation, nativeCommands, nativeList, parseNativeCommand, printCommandHelp, printPluginOperationHelp, usageError } from './src/native-command.mjs';

function resolveCommandsDir() {
  return bucketFor({ scope: 'project', project: projectIdentity() });
}

function detectScope(args) {
  if (args.includes('--global') && args.includes('--group')) throw new Error('Select one command scope');
  if (args.includes('--global')) return { scope: 'global' };
  const gi = args.indexOf('--group');
  if (gi >= 0) {
    const groupId = args[gi + 1];
    if (!groupIdPattern.test(groupId ?? '')) throw new Error('Invalid group identifier');
    if (!groupIds(process.cwd(), projectIdentity()).includes(groupId)) throw new Error('The selected project is not a member of that command group');
    return { scope: 'group', group: groupId };
  }
  return { scope: 'project', project: projectIdentity() };
}

function writeDir(owner, name) {
  safeCommandName(name);
  const dir = bucketFor(owner);
  for (const suffix of ['.mjs', '.md']) assertStoreWrite(path.join(dir, name + suffix));
  return dir;
}

function readDir(owner, name, suffix = '.mjs') {
  safeCommandName(name);
  const resolved = resolveStoreCommand(name, { owner });
  if (resolved.path) return path.dirname(resolved.path);
  const targets = legacyCommandTargets({ groupDirs: owner.group ? [legacyGroupDir(owner.group)] : [] });
  const legacy = targets.find(target => target.scope === owner.scope && fs.existsSync(path.join(target.dir, name + suffix)));
  if (legacy) {
    noticeLegacy();
    return legacy.dir;
  }
  const dir = bucketFor(owner);
  if (fs.existsSync(path.join(dir, name + suffix))) {
    throw new Error(`Custom command '${name}' does not exist in ${dir}.`);
  }
  return dir;
}

function readNodes(args) {
  const nodes = new Set();
  for (const [index, value] of args.entries()) {
    if (value !== '--node') continue;
    const node = args[index + 1];
    if (!node?.trim() || node.startsWith('--')) throw Object.assign(new Error('Expected a node identifier after --node'), { exitCode: EXIT_CODES.USAGE });
    nodes.add(node);
  }
  return nodes.size ? [...nodes] : undefined;
}

function locateTest(args) {
  const name = safeCommandName(args[0]);
  const owner = detectScope(args);
  const { scope } = owner;
  const dir = readDir(owner, name, '.test.mjs');
  const testFile = path.join(dir, `${name}.test.mjs`);
  if (!fs.existsSync(testFile) || !fs.lstatSync(testFile).isFile() || fs.realpathSync(testFile) !== path.join(fs.realpathSync(dir), path.basename(testFile))) {
    throw new Error(`No regular test file found for '${name}' in the selected ${scope} scope`);
  }
  return { name, scope, testFile };
}

const IMPLEMENTED = {
  status: async (args) => {
    const status = {
      plugin: 'composable-cli',
      implemented: Object.keys(IMPLEMENTED),
      store: storeRoot(),
      scope: {
        project: resolveCommandsDir(),
        global: bucketFor({ scope: 'global' }),
      },
    };
    if (args.includes('--json')) console.log(JSON.stringify(status));
    else {
      console.log(`Composable CLI v0.2.0 — implemented subcommands: ${status.implemented.join(', ')}`);
      console.log(`Project commands: ${status.scope.project}`);
      if (status.scope.global) console.log(`Global commands: ${status.scope.global}`);
    }
  },
  library: async (args) => {
    const catalog = await buildCliLibrary();
    const index = args.indexOf('--plugin');
    if (index >= 0) {
      const id = args[index + 1];
      if (!id || !catalog.plugins.some(plugin => plugin.id === id)) throw new Error('Selected plugin is not installed');
      catalog.plugins = catalog.plugins.filter(plugin => plugin.id === id);
      catalog.commands = catalog.commands.filter(command => command.plugin === id);
      catalog.composedCommands = [];
    }
    if (args.includes('--json')) console.log(JSON.stringify(catalog));
    else {
      for (const command of catalog.commands) console.log(`${command.command} [${command.effect || 'undeclared effect'}] — ${command.description}`);
      for (const command of catalog.composedCommands) console.log(`${command.command} [${command.risk || 'undeclared risk'}] — ${command.description}`);
    }
  },
  create: async (args, { native, code }) => {
    const name = args[0];

    // Parse description, risk from args
    const di = args.indexOf('--description');
    const description = di >= 0 ? args[di + 1] : undefined;
    const ri = args.indexOf('--risk');
    const risk = ri >= 0 ? args[ri + 1] : native ? undefined : 'write';
    const fromPlugin = args.findIndex((a) => a === '--from-plugin');
    const pluginDir = fromPlugin >= 0 ? args[fromPlugin + 1] : undefined;
    const configForSkill = args.findIndex((a) => a === '--config-for-skill');
    const skillId = configForSkill >= 0 ? args[configForSkill + 1] : undefined;

    // Detect scope
    const owner = detectScope(args);
    const { scope } = owner;

    const warning = shadowWarning(name);
    if (warning && builtinCommandNames().has(name)) throw usageError(warning);
    if (warning) {
      console.error(warning);
    }
    const dir = writeDir(owner, name);
    const nodes = readNodes(args.slice(1));

    const commandPath = commandCreate({
      name,
      code,
      description,
      risk,
      commandsDir: dir,
      fromPlugin: pluginDir,
      configForSkill: skillId,
      repoRoot: projectRoot(),
      native,
    });

    // Write registry document
    const author = process.env.AGENT_ID || 'user';
    try {
      writeRegistry({
        ...owner, name, commandsDir: dir, nodes, risk: risk || 'write', version: 1, author,
        description: description || '',
        source: pluginDir ? 'from-plugin' : skillId ? 'config-for-skill' : 'inline',
      });
    } catch (error) {
      commandRemove(name, dir);
      throw error;
    }

    if (!native) return ` Created command: ${name} -> ${commandPath} (${scope})`;
    if (skillId) return `✔ Generated npx total-recall ${name} config|detect|init; saved to: ${commandPath}`;
    if (pluginDir) return `✔ Generated npx total-recall ${name} from plugin; saved to: ${commandPath}`;
    return `\x1b[32m✔ Successfully created custom command: \x1b[1mnpx total-recall ${name}\x1b[0m\n  Saved to: ${commandPath}`
      + (description ? '' : '\n  Tip: add --description "<when to use it>" so the instruction surfaces say when to use this command.');
  },

  read: async (args) => {
    const name = args[0];
    console.log(commandRead(name, readDir(detectScope(args), name)));
  },

  update: async (args, { native, code }) => {
    const name = args[0];

    // Parse optional metadata tags
    const di = args.indexOf('--description');
    const description = di >= 0 ? args[di + 1] : undefined;
    const ri = args.indexOf('--risk');
    const risk = ri >= 0 ? args[ri + 1] : undefined;

    const owner = detectScope(args);
    const dir = writeDir(owner, name);
    const nodes = readNodes(args.slice(2));
    const previous = commandRead(name, dir);

    // Snapshot current version before updating
    snapshotForHistory(name, dir);

    const commandPath = commandUpdate({
      name,
      code,
      description,
      risk,
      commandsDir: dir,
      native,
    });

    // Bump registry version
    const doc = readRegistry(name, dir);
    try {
      writeRegistry({
        ...owner,
        name,
        commandsDir: dir,
        nodes,
        risk: risk || doc?.risk || 'write',
        version: (doc?.version || 0) + 1,
        author: doc?.author || 'user',
        description: description || doc?.description || '',
        source: doc?.source || 'inline',
        background: doc?.background_allowed || false,
      });
    } catch (error) {
      atomicStoreWrite(path.join(dir, `${name}.mjs`), previous, 0o644);
      throw error;
    }

    return native ? `\x1b[32m✔ Successfully updated custom command: \x1b[1m${name}\x1b[0m\n  Saved to: ${commandPath}`
      : ` Updated command: ${name}`;
  },

  remove: async (args, { native }) => {
    const name = args[0];
    const dir = writeDir(detectScope(args), name);
    const docPath = path.join(dir, `${name}.md`);
    if (fs.existsSync(docPath)) deleteCommandDocument(docPath);
    commandRemove(name, dir);
    return native ? `\x1b[32m✔ Successfully removed custom command: \x1b[1m${name}\x1b[0m` : ` Removed command: ${name}`;
  },

  list: async (args, { native }) => {
    const json = args.includes('--json');
    const targets = getCommandTargets({ cwd: process.cwd() })
      .filter(target => !native || !args.includes('--global') || target.scope === 'global');
    const items = commandList(targets);
    if (json) {
      console.log(JSON.stringify(native ? await nativeList(items, COMMAND_NAME) : items));
    } else if (!items.length) {
      console.log('No custom commands found.');
    } else if (native) {
      let lastDir;
      for (const { name, scope, path: file } of items) {
        const dir = path.dirname(file);
        if (dir !== lastDir) console.log(`\x1b[1m${scope[0].toUpperCase()}${scope.slice(1)} CLI commands (${dir}):\x1b[0m`);
        console.log(`  - \x1b[36m${name}\x1b[0m (npx total-recall ${name})`);
        lastDir = dir;
      }
    } else {
      for (const item of items) {
        console.log(`  - ${item.name} (${item.scope}, ${item.path})${item.description ? ' — ' + item.description : ''}${item.risk ? ' [' + item.risk + ']' : ''}`);
      }
    }
  },

  show: async (args) => {
    const name = args[0];
    const json = args.includes('--json');
    const dir = readDir(detectScope(args), name);

    const code = commandRead(name, dir);
    const doc = readRegistry(name, dir);

    if (json) {
      console.log(JSON.stringify({ registry: doc || null, code }));
    } else {
      if (doc) {
        console.log(`Command: ${doc.name}`);
        console.log(`Scope: ${doc.scope}`);
        console.log(`Risk: ${doc.risk}`);
        console.log(`Version: ${doc.version}`);
        console.log(`Author: ${doc.author}`);
        console.log(`Created: ${doc.created}`);
        console.log(`Updated: ${doc.updated}`);
        if (doc.description) console.log(`Description: ${doc.description}`);
        console.log('');
      }
      console.log(code);
    }
  },

  history: async (args, { native }) => {
    const name = args[0];
    const json = args.includes('--json');
    const owner = detectScope(args);
    const versions = !native && !COMMAND_NAME.test(name || '') ? [] : listHistory(name, readDir(owner, name));
    if (json) {
      console.log(JSON.stringify({ name, versions }));
    } else {
      if (!versions.length) {
        console.log(`No history for '${name}'.`);
      } else {
        console.log(`History for '${name}':`);
        for (const v of versions) {
          console.log(`  v${v}`);
        }
      }
    }
  },

  rollback: async (args) => {
    const name = args[0];
    const version = parseInt(args[1], 10);
    if (isNaN(version)) {
      const err = new Error('Usage: command rollback <name> <version>');
      err.exitCode = EXIT_CODES.USAGE;
      throw err;
    }
    const dir = writeDir(detectScope(args), name);
    rollback(name, version, dir);
    return ` Rolled back '${name}' to v${version}`;
  },

  'test-path': async (args) => {
    const found = locateTest(args);
    console.log(args.includes('--json') ? JSON.stringify({ ok: true, ...found }) : found.testFile);
  },

  test: async (args, { nativeJson }) => {
    const found = locateTest(args);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const execution = spawnSync(process.execPath, ['--test', found.testFile], {
      cwd: process.cwd(), env, encoding: 'utf8', timeout: 120_000, maxBuffer: 128 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = { ok: !execution.error && execution.status === 0, ...found,
      exitCode: execution.status ?? null, signal: execution.signal ?? null,
      stdout: execution.stdout ?? '', stderr: execution.stderr ?? '', error: execution.error?.code ?? null };
    if (!result.ok) process.exitCode = result.exitCode || EXIT_CODES.ERROR;
    if (args.includes('--json') && (!nativeJson || result.ok)) console.log(JSON.stringify(result));
    else {
      const report = nativeJson && !result.ok ? console.error : console.log;
      if (result.stdout) report(result.stdout.trimEnd());
      if (result.stderr) console.error(result.stderr.trimEnd());
      if (result.error) console.error(`Could not finish the test process: ${result.error}`);
      if (nativeJson && result.signal) console.error(`Test process stopped by ${result.signal}`);
    }
  },

  promote: async (args, { packageRoot = process.env.TR_PACKAGE_ROOT } = {}) => {
    const name = safeCommandName(args[0]);
    const pi = args.indexOf('--to-plugin');
    const pluginDir = pi >= 0 ? args[pi + 1] : undefined;
    if (!pluginDir || pluginDir.startsWith('--')) throw Object.assign(new Error('Usage: command promote <name> --to-plugin <dir>'), { exitCode: EXIT_CODES.USAGE });
    const dir = readDir(detectScope(args), name);
    const sourceRoot = fs.realpathSync(dir);
    const cmdPath = path.join(dir, `${name}.mjs`);
    const registryPath = path.join(dir, `${name}.md`);
    const localRegularFile = file => fs.lstatSync(file).isFile() && fs.realpathSync(file) === path.join(sourceRoot, path.basename(file));
    if (!localRegularFile(cmdPath) || !localRegularFile(registryPath)) throw new Error('Promotion needs regular command and registry files');
    const registry = readRegistry(name, dir);
    const code = fs.readFileSync(cmdPath);
    // Older inline commands used the same generated header but were misclassified as from-plugin.
    if (registry?.name !== name || registry.code_sha256 !== createHash('sha256').update(code).digest('hex') || !code.toString().startsWith(`// Auto-generated custom CLI command: ${name}\n`)) {
      throw new Error('Promotion requires a registered inline command whose digest matches its source');
    }
    if (!['read', 'write'].includes(registry.risk)) throw new Error('Promotion of gated commands requires a destination handler that preserves the risk gate');
    const testPath = path.join(dir, `${name}.test.mjs`);
    const testSource = fs.lstatSync(testPath, { throwIfNoEntry: false });
    if (testSource && !localRegularFile(testPath)) throw new Error('Promotion test must be a regular file');
    if (!packageRoot || !path.isAbsolute(packageRoot) || JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8')).name !== 'total-recall-brain') {
      throw new Error('Verified Total Recall host package context required to validate the promoted manifest');
    }
    const { validatePluginManifest } = await import(pathToFileURL(path.join(packageRoot, 'src/core/plugin-loader.mjs')).href);
    const root = fs.realpathSync(pluginDir);
    const manifestPath = path.join(root, 'plugin.json');
    const lock = path.join(root, '.command-promotion.lock');
    for (const target of [lock, manifestPath, path.join(root, 'commands', `${name}.mjs`)]) assertOutsideRepoAgent(target);
    const lockFd = fs.openSync(lock, 'wx', 0o600);
    const stagedManifest = path.join(root, `.plugin-promotion-${randomUUID()}.json`);
    const created = [];
    try {
      const stat = fs.lstatSync(manifestPath);
      if (!stat.isFile()) throw new Error('Destination manifest must be a regular file');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const initial = validatePluginManifest(manifest);
      if (!initial.valid) throw new Error(`Destination manifest is invalid: ${initial.errors.join('; ')}`);
      if ([manifest.id, manifest.cli?.command, manifest.cli?.alias].includes(name) || manifest.commands?.some(command => command.name === name)) throw new Error(`Destination already declares '${name}'`);
      const handler = `commands/${name}.mjs`;
      manifest.commands = [...(manifest.commands || []), { name, handler, description: registry.description || '', risk: registry.risk }];
      const validation = validatePluginManifest(manifest);
      if (!validation.valid) throw new Error(`Promoted manifest is invalid: ${validation.errors.join('; ')}`);
      const destination = path.join(root, 'commands');
      if (!fs.existsSync(destination)) fs.mkdirSync(destination);
      if (!fs.lstatSync(destination).isDirectory()) throw new Error('Destination commands directory must be a real directory');
      const target = path.join(root, handler);
      fs.writeFileSync(target, code, { flag: 'wx' });
      created.push(target);
      if (testSource) {
        const testTarget = path.join(destination, path.basename(testPath));
        fs.copyFileSync(testPath, testTarget, fs.constants.COPYFILE_EXCL);
        created.push(testTarget);
      }
      fs.writeFileSync(stagedManifest, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: stat.mode & 0o777 });
      fs.renameSync(stagedManifest, manifestPath);
      return { name, plugin: manifest.id, handler, risk: registry.risk };
    } catch (error) {
      for (const file of created) fs.rmSync(file, { force: true });
      throw error;
    } finally {
      fs.rmSync(stagedManifest, { force: true });
      fs.closeSync(lockFd);
      fs.unlinkSync(lock);
    }
  },
  migrate: async (args) => {
    const result = migrateCommands({ dryRun: args.includes('--dry-run'), removeLegacy: args.includes('--remove-legacy') });
    if (result.errors.length) process.exitCode = EXIT_CODES.ERROR;
    return result;
  },
  rekey: async (args) => {
    const flags = args.filter(arg => arg !== '--json');
    if (flags.length && (flags.length !== 2 || flags[0] !== '--from' ||
        !flags[1].trim() || flags[1].startsWith('--'))) {
      throw usageError('Usage: command rekey [--from <previous-identity>] [--json]');
    }
    const result = rekeyCommands({ from: flags[1] });
    if (result.errors.length) process.exitCode = EXIT_CODES.ERROR;
    return result;
  },
  release: async () => releaseCommands(),
  sync: async (args) => {
    if (!args[0] || args[0].startsWith('--')) throw Object.assign(new Error('Usage: command sync <bundle> [--node <id>] [--sha256 <digest>]'), { exitCode: EXIT_CODES.USAGE });
    const nodes = readNodes(args.slice(1));
    if (nodes?.length > 1) throw Object.assign(new Error('Select one sync target node'), { exitCode: EXIT_CODES.USAGE });
    const pin = args.indexOf('--sha256');
    const expectedHash = pin >= 0 ? args[pin + 1] : undefined;
    if (pin >= 0 && !/^[a-f0-9]{64}$/.test(expectedHash ?? '')) {
      throw Object.assign(new Error('Expected a SHA-256 digest after --sha256'), { exitCode: EXIT_CODES.USAGE });
    }
    return syncCommands(args[0], { node: nodes?.[0], expectedHash });
  },
};

const STORE_MUTATIONS = new Set(['create', 'update', 'remove', 'rollback', 'migrate', 'rekey', 'release', 'sync']);

function validateNativeCommand({ sub, name, code, named }) {
  const riskIndex = named.indexOf('--risk');
  const risk = riskIndex >= 0 ? named[riskIndex + 1] : undefined;
  if (risk !== undefined && !ALL_RISKS.has(risk)) {
    throw usageError(`--risk must be one of ${[...ALL_RISKS].join(', ')}`);
  }
  if (!name && sub !== 'list') throw new Error(`Missing command name.\nUsage: total-recall command ${sub} <name> [--global]`);
  if (name && !COMMAND_NAME.test(name)) throw usageError('Command name must be lowercase kebab-case (1–64 characters)');
  if (sub === 'create' && builtinCommandNames().has(name)) {
    throw usageError(`${shadowWarning(name)} Choose another name.`);
  }
  if (sub === 'create') {
    for (const [flag, subject] of [['--config-for-skill', 'skill id'], ['--from-plugin', 'plugin directory']]) {
      const i = named.indexOf(flag);
      if (i < 0) continue;
      if (!named[i + 1] || named[i + 1].startsWith('--')) throw new Error(`Missing ${subject} after ${flag}`);
      if (flag === '--config-for-skill' && named.includes('--global')) {
        throw new Error('Repo-layer config commands belong to one repository; omit --global');
      }
      return;
    }
  }
  if ((sub === 'create' || sub === 'update') && !code) {
    throw new Error(`Missing code snippet for the command.\nUsage: total-recall command ${sub} <name> "<code>" [--global]`);
  }
}

export async function run(argv = [], dependencies = {}) {
  const raw = Array.isArray(argv) ? argv.slice(3) : [];
  const native = Array.isArray(argv) && isNativeCommandInvocation(argv);
  const invocation = parseNativeCommand(raw);
  const sub = native ? invocation.sub : raw[0] || 'status';
  const hasOperation = Object.hasOwn(IMPLEMENTED, sub);
  const nativeSyntax = native && (nativeCommands.has(sub) || !hasOperation);
  const args = nativeSyntax ? invocation.args : raw.slice(1);
  const json = raw.includes('--json');
  const nativeJson = native && json;
  const help = raw.includes('--help') || raw.includes('-h');

  try {
    if (!native && (help || sub === 'help')) return await printPluginOperationHelp('', raw);
    if (native && (!sub || sub === '--help' || sub === '-h')) return await printCommandHelp();
    if (native && help && hasOperation && !nativeSyntax) return await printPluginOperationHelp(sub, args);
    if (native && help && hasOperation && invocation.name !== '--help' && invocation.name !== '-h') return await printCommandHelp();

    if (nativeSyntax) validateNativeCommand(invocation);
    if (!hasOperation) {
      if (native) {
        console.error(`Unknown action: ${sub}`);
        if (!nativeJson) await printCommandHelp();
        process.exitCode = EXIT_CODES.ERROR;
      } else {
        console.error(`Composable CLI: "${sub}" is not implemented.`);
        process.exitCode = EXIT_CODES.USAGE;
      }
      return;
    }
    const execute = () => IMPLEMENTED[sub](args, { ...dependencies, native, nativeJson, code: native ? invocation.code : args[1] });
    const leased = STORE_MUTATIONS.has(sub) && !(sub === 'migrate' && args.includes('--dry-run'));
    const result = await (leased ? withCommandStoreLease(execute) : execute());
    // The legacy host compiler writes repository state without discovering store commands.
    if (MUTATIONS.has(sub) && dependencies.compile) await compileCommandMutation(args, dependencies);
    if (typeof result === 'string') console.log(result);
    if (sub === 'promote') console.log(json ? JSON.stringify({ ok: true, ...result }) : `Promoted '${result.name}' to ${result.plugin} (${result.handler})`);
    if (sub === 'migrate') {
      if (json && (!nativeJson || !result.errors.length)) console.log(JSON.stringify({ ok: result.errors.length === 0, ...result }));
      if (!json) {
        console.log(`${result.dryRun ? 'Dry run: ' : ''}${result.imported} import(s), ${result.skipped} skip(s), ${result.conflicts.length} conflict(s), ${result.removed.length} legacy folder(s) removed.`);
        for (const conflict of result.conflicts) console.log(`Conflict: ${conflict.path} — kept ${conflict.kept}, archived ${conflict.archived}`);
      }
      if (nativeJson || !json) for (const error of result.errors) console.error(`${error.path}: ${error.error}`);
    }
    if (sub === 'rekey') {
      if (json && (!nativeJson || !result.errors.length)) console.log(JSON.stringify({ ok: result.errors.length === 0, ...result }));
      if (!json) console.log(`Moved ${result.moved} command(s) to ${result.to}.`);
      if (nativeJson || !json) for (const error of result.errors) console.error(`${error.name}: ${error.error}`);
    }
    if (sub === 'release') console.log(json ? JSON.stringify({ ok: true, ...result }) : `Wrote ${result.commands} command(s) to ${result.bundle} (SHA-256 ${result.bundle_sha256}, published: false)`);
    if (sub === 'sync') console.log(json ? JSON.stringify({ ok: true, ...result }) : `Installed ${result.installed} released command(s) for ${result.node}`);
  } catch (err) {
    if (json && !nativeJson) console.log(JSON.stringify({ ok: false, error: err.message }));
    else console.error(`Error: ${err.message}`);
    process.exitCode = err.exitCode || 1;
  }
}

export default run;
