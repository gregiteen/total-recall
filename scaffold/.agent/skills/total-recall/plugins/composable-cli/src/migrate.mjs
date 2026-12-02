import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { builtinCommandNames } from './command.mjs';
import { validateRisk } from './risk.mjs';
import { listHistory, unreleasedOnThisNode } from './registry.mjs';
import { readRegisteredProjects, writeCommandDocument, parseDocument } from './ssss-documents.mjs';
import { assertStoreWrite, atomicStoreWrite, bucketFor, globalAgentDir, globalBrain, groupIdPattern, sha256, storeRoot } from './store-paths.mjs';
import { commandNamePattern, directoryEntries, legacyGroupDir, projectIdentity, projectRoot, resolveStoreCommand } from './store.mjs';

function locations(cwd) {
  const brain = globalBrain();
  const globalDir = path.join(globalAgentDir(), 'commands');
  const roots = new Set([projectRoot(cwd), ...readRegisteredProjects(brain)
    .map(record => record.path).filter(candidate => typeof candidate === 'string' && path.isAbsolute(candidate))
    .map(root => fs.existsSync(root) ? fs.realpathSync(root) : root)]);
  const sources = [];
  for (const root of roots) {
    sources.push({ dir: path.join(root, '.agent/commands'), cwd: root, scope: 'project' });
    sources.push({ dir: path.join(root, '.agent/skills/total-recall/integrations'), cwd: root, scope: 'global', integration: true });
  }
  for (const group of directoryEntries(path.join(globalDir, 'groups'))) {
    if (group.isDirectory() && groupIdPattern.test(group.name)) {
      sources.push({ dir: legacyGroupDir(group.name), scope: 'group', group: group.name, cwd });
    }
  }
  sources.push({ dir: globalDir, scope: 'global', cwd });
  sources.push({ dir: path.join(brain, 'integrations'), scope: 'global', cwd, integration: true });
  return { roots, globalDir, sources: [...new Map(sources.map(source => [source.dir, source])).values()]
    .filter(source => fs.lstatSync(source.dir, { throwIfNoEntry: false })?.isDirectory()) };
}

function companion(dir, name, suffix) {
  const file = path.join(dir, name + suffix);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Not a regular legacy command file: ${file}`);
  return fs.readFileSync(file);
}

function candidate(dir, name) {
  const file = path.join(dir, `${name}.mjs`);
  const code = companion(dir, name, '.mjs');
  if (!code) return null;
  const test = companion(dir, name, '.test.mjs');
  const document = companion(dir, name, '.md');
  const { data, body } = document ? parseDocument(document.toString('utf8')) : {};
  const metadata = data?.type === 'cli_command' && data.name === name ? data : {};
  const date = Date.parse(metadata.updated);
  return { file, code, test, metadata, body, hash: sha256(code), time: Number.isFinite(date) ? date : fs.statSync(file).mtimeMs };
}

function writeJson(file, value) {
  atomicStoreWrite(file, JSON.stringify(value, null, 2) + '\n');
}

function readRecords(file) {
  assertStoreWrite(file);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
}

function keepHistory(dir, name, incoming, version) {
  const history = path.join(dir, '.history', name);
  let slot = version;
  let file = path.join(history, `v${slot}.mjs`);
  while (fs.existsSync(assertStoreWrite(file)) && sha256(fs.readFileSync(file)) !== incoming.hash) {
    file = path.join(history, `v${++slot}.mjs`);
  }
  if (!fs.existsSync(file)) atomicStoreWrite(file, incoming.code);
  const test = path.join(history, `v${slot}.test.mjs`);
  if (incoming.test && !fs.existsSync(assertStoreWrite(test))) atomicStoreWrite(test, incoming.test);
  return slot;
}

function keepLegacyHistory(source, dest, name) {
  const history = path.join(source, '.history', name);
  if (!fs.lstatSync(path.join(source, '.history'), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(history, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of directoryEntries(history)) {
    const match = /^v([1-9]\d*)\.mjs$/.exec(entry.name);
    if (!entry.isFile() || !match || !Number.isSafeInteger(Number(match[1]))) continue;
    const code = fs.readFileSync(path.join(history, entry.name));
    keepHistory(dest, name, { code, hash: sha256(code), test: companion(history, `v${match[1]}`, '.test.mjs') }, Number(match[1]));
  }
}

function installCandidate(dir, owner, name, incoming, current) {
  const { metadata, code, test, body, hash, time, file } = incoming;
  const tag = key => code.toString('utf8').match(new RegExp(`^// @${key} (.+)$`, 'm'))?.[1];
  const risk = validateRisk(metadata.risk || tag('risk') || 'write');
  const version = Math.max(metadata.version || 1, current ? (current.metadata.version || 1) + 1 : 1,
    (listHistory(name, dir).at(-1) || 0) + 1);
  const date = new Date(time).toISOString();
  const content = { ...metadata, ...owner, type: 'cli_command', name, risk, version,
    id: current?.metadata.id || metadata.id || randomUUID(), code_sha256: hash,
    migrated_from: file, description: metadata.description || tag('description') || '',
    author: metadata.author || 'migration', created: metadata.created || date, updated: date,
    ...(unreleasedOnThisNode() ? { released: false } : {}) };
  if (owner.scope !== 'project') delete content.project;
  if (owner.scope !== 'group') delete content.group;
  const destination = path.join(dir, `${name}.mjs`);
  const testDestination = assertStoreWrite(path.join(dir, `${name}.test.mjs`));
  atomicStoreWrite(destination, code, 0o644);
  try {
    writeCommandDocument(path.join(dir, `${name}.md`), content, body || `# Command: ${name}\n`);
  } catch (error) {
    if (current) atomicStoreWrite(destination, current.code, 0o644);
    else fs.rmSync(destination, { force: true });
    throw error;
  }
  if (test) atomicStoreWrite(testDestination, test, 0o644);
  else fs.rmSync(testDestination, { force: true });
  return { ...incoming, file: destination, metadata: content };
}

function archiveExtras(source, extras) {
  if (!extras.length) return;
  const archive = assertStoreWrite(path.join(storeRoot(), '.legacy', sha256(source.dir)));
  const stage = assertStoreWrite(`${archive}-${randomUUID()}`);
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  try {
    for (const entry of extras) {
      fs.cpSync(path.join(source.dir, entry.name), path.join(stage, entry.name), {
        recursive: true,
        filter(file) {
          const stat = fs.lstatSync(file);
          if (!stat.isFile() && !stat.isDirectory()) throw new Error(`Cannot archive a nonregular legacy asset: ${file}`);
          return true;
        },
      });
    }
    // Preserve earlier archives if an operator recreates this legacy directory.
    const destination = fs.existsSync(archive) ? `${archive}-${randomUUID()}` : archive;
    fs.renameSync(stage, assertStoreWrite(destination));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

// A release that links its .agent to one shared project brain (blue/green deploys) reaches its legacy
// commands through that link. Remove the real folder only when it is itself a project .agent/commands
// directory, the commands folder is not a link of its own, and it is not the global legacy folder.
function removableTarget(source, globalDir) {
  const real = fs.realpathSync(source.dir);
  if (real === source.dir) return real;
  if (source.scope !== 'project' || !fs.lstatSync(source.dir).isDirectory()) return null;
  if (path.basename(real) !== 'commands' || path.basename(path.dirname(real)) !== '.agent') return null;
  const globalReal = fs.existsSync(globalDir) ? fs.realpathSync(globalDir) : globalDir;
  return real === globalReal ? null : real;
}

function cleanupSource(source, files, imports, { roots, globalDir }) {
  if (!files.length || imports.length !== files.length) return false;
  const target = removableTarget(source, globalDir);
  if (!target) return false;
  const entries = directoryEntries(source.dir);
  if (source.dir === globalDir && directoryEntries(path.join(globalDir, 'groups')).length) return false;
  if (source.integration && entries.some(entry => entry.isFile() && entry.name.endsWith('.md') &&
      parseDocument(fs.readFileSync(path.join(source.dir, entry.name), 'utf8')).data.type === 'integration')) return false;
  if (entries.filter(entry => entry.name.endsWith('.mjs') && !entry.name.endsWith('.test.mjs')).length !== files.length) return false;
  const removable = new Set();
  for (const { name, incoming, owner } of imports) {
    const contexts = owner.group ? [...roots] : [source.cwd];
    const matched = contexts.map(cwd => resolveStoreCommand(name, { cwd, owner, localOnly: true })).find(entry => entry.path);
    if (!matched || sha256(fs.readFileSync(matched.path)) !== incoming.hash ||
        sha256(fs.readFileSync(incoming.file)) !== incoming.hash) return false;
    removable.add(`${name}.mjs`);
    if (incoming.test?.equals(companion(path.dirname(matched.path), name, '.test.mjs') ?? Buffer.alloc(0))) removable.add(`${name}.test.mjs`);
  }
  archiveExtras(source, entries.filter(entry => !removable.has(entry.name)));
  fs.rmSync(target, { recursive: true });
  return true;
}

export function migrateCommands({ cwd = process.cwd(), dryRun = false, removeLegacy = false } = {}) {
  const result = { dryRun, imported: 0, skipped: 0, conflicts: [], errors: [], removed: [], retained: [] };
  const planned = new Map();
  const cleanup = [];
  const inventory = locations(cwd);
  for (const source of inventory.sources) {
    const files = directoryEntries(source.dir).filter(({ name }) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'));
    const imported = [];
    for (const file of files) {
      const name = file.name.slice(0, -4);
      try {
        if (!file.isFile() || !commandNamePattern.test(name) || builtinCommandNames().has(name)) throw new Error('Invalid or built-in command name or file');
        const owner = { scope: source.scope, ...(source.group ? { group: source.group } : {}),
          ...(source.scope === 'project' ? { project: projectIdentity(source.cwd) } : {}) };
        const dir = bucketFor(owner);
        const incoming = candidate(source.dir, name);
        const key = assertStoreWrite(path.join(dir, file.name));
        const journal = path.join(dir, '.history', name, 'migrations.json');
        const records = readRecords(journal);
        const recorded = records.find(item => item.path === incoming.file && item.sha256 === incoming.hash);
        const current = planned.get(key) ?? candidate(dir, name);
        imported.push({ name, incoming, owner });
        if (recorded) {
          result.skipped++;
          continue;
        }

        const same = current?.hash === incoming.hash;
        const wins = !current || (!same && incoming.time > current.time);
        const at = new Date().toISOString();
        const conflict = current && !same ? { name, scope: owner.scope, path: incoming.file, kept: wins ? incoming.hash : current.hash,
          archived: wins ? current.hash : incoming.hash } : null;
        if (conflict) result.conflicts.push(conflict);
        if (wins) result.imported++;
        else result.skipped++;
        if (dryRun) {
          if (wins) planned.set(key, incoming);
          continue;
        }
        keepLegacyHistory(source.dir, dir, name);
        if (conflict) {
          const loser = wins ? current : incoming;
          conflict.version = keepHistory(dir, name, loser, loser.metadata.version || 1);
        }
        if (wins) installCandidate(dir, owner, name, incoming, current);
        else if (same && incoming.test) {
          if (!current.test) atomicStoreWrite(path.join(dir, `${name}.test.mjs`), incoming.test, 0o644);
          else if (!current.test.equals(incoming.test)) keepHistory(dir, name, incoming, incoming.metadata.version || 1);
        }
        writeJson(journal, [...records, { path: incoming.file, sha256: incoming.hash, at, ...(conflict ? { conflict } : {}) }]);
      } catch (error) {
        result.errors.push({ path: path.join(source.dir, file.name), error: error.message });
        const index = imported.findIndex(item => item.name === name);
        if (index >= 0) imported.splice(index, 1);
      }
    }
    cleanup.push({ source, files, imported });
  }
  for (const { source, files, imported } of cleanup) {
    try {
      if (removeLegacy && !dryRun && cleanupSource(source, files, imported, inventory)) {
        result.removed.push(source.dir);
        continue;
      }
    } catch (error) {
      result.errors.push({ path: source.dir, error: error.message });
    }
    result.retained.push(source.dir);
  }
  return result;
}
