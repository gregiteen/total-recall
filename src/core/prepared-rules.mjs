/** Disposable, brain-local Markdown artifacts. These never decide rule applicability. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assembleContext, curatedRules, mergeGlobalRuleNodes, ruleFingerprint, RULE_CATEGORIES, selectRules } from './context-policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const readSource = relative => fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)));
const compiler = digest(Buffer.concat([
  readSource('./prepared-rules.mjs'),
  readSource('./context-policy.mjs'),
  readSource('../../ssss-registry.lock.json'),
]));
const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const directory = derivedDir => path.join(derivedDir, 'prepared-rules');

export const RULE_JOURNAL_SEGMENT = /^default(?:\.(\d+))?\.jsonl$/;

export function ruleJournalSnapshot(eventsDir) {
  return fs.readdirSync(eventsDir).flatMap(name => {
    const match = RULE_JOURNAL_SEGMENT.exec(name);
    if (!match) return [];
    try {
      const stat = fs.lstatSync(path.join(eventsDir, name));
      if (!stat.isFile()) throw new Error('Unsafe rule journal segment');
      return [{ name, archive: match[1] ? Number(match[1]) : Infinity,
        identity: `${stat.dev}:${stat.ino}`, size: stat.size, stamp: `${stat.mtimeMs}:${stat.ctimeMs}` }];
    } catch (error) {
      // The live segment can be renamed while the journal snapshot is taken.
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }).sort((a, b) => a.archive - b.archive);
}

const isRule = node => RULE_CATEGORIES.has(node.category);
const isPolicy = node => node.category === 'decisions' && node.tags?.includes('context:policy');
// Inactive project rules still shadow shared ones. Bind all canonical inputs used by that selection.
const sourceHash = nodes => digest(JSON.stringify(nodes.filter(node => isRule(node) || isPolicy(node))
  .map(ruleFingerprint).sort()));

function ruleParts(node) {
  const body = (node._directive || node.body || node.content || '').trim();
  const heading = node._directive ? `[${node.slug}] ` : `## ${node.title || node.slug} [${node.slug}]\n\n`;
  return { body, heading, key: digest(JSON.stringify([compiler, node.category, heading, body])) };
}

function readPrivate(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const status = fs.fstatSync(fd);
    if (!status.isFile() || status.nlink !== 1 || (status.mode & 0o077)) throw new Error('Unsafe rule artifact');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function writePrivate(file, content) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readManifest(dir) {
  const { version, revision, inputs, expirations, artifacts, journalManaged } = JSON.parse(readPrivate(path.join(dir, 'active.json')));
  if (version !== compiler || !isDigest(revision) || !isDigest(inputs) ||
    !Array.isArray(expirations) || !expirations.every(Number.isFinite) ||
    (journalManaged !== undefined && journalManaged !== true) ||
    !Array.isArray(artifacts) ||
    !artifacts.every(entry => Array.isArray(entry) && entry.length === 2 && entry.every(isDigest))) {
    throw new Error('Prepared local rules are unavailable or need rebuilding');
  }
  return { revision, inputs, expirations, artifacts: new Map(artifacts), journalManaged };
}

function readableManifest(dir) {
  try { return readManifest(dir); } catch { return null; }
}

const journalFile = dir => path.join(dir, 'journal-active.json');
const journalDigest = snapshot => digest(JSON.stringify(snapshot));

/** Advance the observed journal only after the daemon has processed every recorded segment. */
export function publishPreparedRuleJournal(derivedDir, snapshot) {
  const dir = directory(derivedDir);
  const { revision, journalManaged } = readManifest(dir);
  if (!journalManaged) throw new Error('Cannot bind a journal to an unmanaged rule generation');
  const file = journalFile(dir);
  const marker = JSON.stringify({ revision, digest: journalDigest(snapshot) });
  try { if (readPrivate(file) === marker) return; } catch { /* Recreate a missing or unsafe marker. */ }
  writePrivate(file, marker);
}

function requireSettledJournal(derivedDir, manifest) {
  if (!manifest.journalManaged) return;
  const dir = directory(derivedDir);
  const eventsDir = path.join(path.dirname(derivedDir), 'memory-vault', '.events');
  let settled;
  try { settled = JSON.parse(readPrivate(journalFile(dir))); }
  catch { throw new Error('Prepared rules have no readable settled journal marker'); }
  if (settled?.revision !== manifest.revision ||
      settled.digest !== journalDigest(ruleJournalSnapshot(eventsDir))) {
    const error = new Error('Prepared rules are stale while the canonical journal is settling');
    error.code = 'ERR_PREPARED_RULES_PENDING';
    throw error;
  }
}

/** This identifies an activation, including expiry transitions without a journal write. */
export function activePreparedRuleRevision(derivedDir, now = Date.now()) {
  let manifest;
  try { manifest = readManifest(directory(derivedDir)); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  requireSettledJournal(derivedDir, manifest);
  return manifest.revision + ':' + manifest.expirations.filter(expiry => expiry <= now).length;
}

function readArtifact(dir, hash, { key, heading, body }) {
  if (!isDigest(hash)) return null;
  try {
    const text = readPrivate(path.join(dir, `${key}.md`));
    if (digest(text) === hash && text.startsWith(heading) && text.slice(heading.length) === body) return text;
  } catch { /* Evicted, damaged or unreadable cache. */ }
  return null;
}

/** Readers still select rules from current scoped source nodes using context-policy. */
export function preparedRuleReader(derivedDirs = []) {
  const generations = [...new Set(derivedDirs.filter(Boolean))].flatMap(derivedDir => {
    const dir = directory(derivedDir);
    const manifest = readableManifest(dir);
    return manifest ? [{ dir, artifacts: manifest.artifacts }] : [];
  });
  return node => {
    const parts = ruleParts(node);
    for (const { dir, artifacts } of generations) {
      const text = readArtifact(dir, artifacts.get(parts.key), parts);
      if (text !== null) return { body: parts.body, text, reused: true };
    }
    return { body: parts.body, text: parts.heading + parts.body, reused: false };
  };
}

/** One daemon writer per brain. Stage complete Markdown before swapping the pointer. */
export function prepareRuleArtifacts(derivedDir, nodes, { journalManaged = false } = {}) {
  const dir = directory(derivedDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const status = fs.lstatSync(dir);
  if (!status.isDirectory() || (status.mode & 0o077)) throw new Error('Unsafe prepared-rule directory');
  const active = readableManifest(dir);
  const before = active?.artifacts || new Map();
  const after = new Map();
  const now = Date.now();
  const eligible = node => node.status === 'active' && !node.superseded_by &&
    !(node.expires_at && Date.parse(node.expires_at) <= now);
  const activeRule = node => isRule(node) && eligible(node);
  const policyInputs = nodes.filter(node => eligible(node) && (isRule(node) || isPolicy(node)));
  const inputs = sourceHash(nodes);
  const expirations = [...new Set(policyInputs.map(node => Date.parse(node.expires_at)).filter(Number.isFinite))].sort((a, b) => a - b);
  let compiled = 0;

  // The local source remains useful if a consuming project applies different curation.
  for (const rule of [...nodes.filter(activeRule), ...curatedRules(nodes, now).filter(node => node._directive && activeRule(node))]) {
    const parts = ruleParts(rule);
    if (after.has(parts.key)) continue;
    const hash = before.get(parts.key);
    if (readArtifact(dir, hash, parts) !== null) {
      after.set(parts.key, hash);
    } else {
      const text = parts.heading + parts.body;
      writePrivate(path.join(dir, `${parts.key}.md`), text);
      after.set(parts.key, digest(text));
      compiled++;
    }
  }

  const artifacts = [...after].sort(([a], [b]) => a.localeCompare(b));
  const activated = !active || Boolean(active.journalManaged) !== journalManaged || active.inputs !== inputs || compiled > 0 || before.size !== after.size ||
    [...after].some(([key, hash]) => before.get(key) !== hash);
  if (activated) {
    const revision = digest(JSON.stringify([compiler, inputs, artifacts, randomUUID()]));
    writePrivate(path.join(dir, 'active.json'), JSON.stringify({ version: compiler, revision, inputs, expirations, artifacts,
      ...(journalManaged && { journalManaged }) }));
  }
  for (const name of fs.readdirSync(dir)) {
    const key = name.endsWith('.md') ? name.slice(0, -3) : null;
    if (isDigest(key) && !after.has(key)) fs.rmSync(path.join(dir, name), { force: true });
  }
  return { compiled, reused: after.size - compiled, activated };
}

// Prepared instructions are a local projection. They never confer session standing.
const instructionPointer = dir => path.join(dir, 'instructions-active.json');
const instructionFile = (dir, digest) => path.join(dir, `instructions-${digest}.md`);

function instructionBinding({ projectRoot, project, shared }, now) {
  const layer = derivedDir => {
    const manifest = readManifest(directory(derivedDir));
    requireSettledJournal(derivedDir, manifest);
    const expired = manifest.expirations.filter(expiry => expiry <= now).length;
    return { derivedDir, revision: manifest.revision + ':' + expired, inputs: manifest.inputs };
  };
  return { projectRoot: path.resolve(projectRoot), project: layer(project), shared: shared ? layer(shared) : null };
}

function readInstructionPointer(dir) {
  const record = JSON.parse(readPrivate(instructionPointer(dir)));
  if (record.version !== compiler || !isDigest(record.content) || !isDigest(record.revision) ||
      record.revision !== digest(JSON.stringify([record.version, record.binding, record.content]))) {
    throw new Error('Prepared instructions are invalid');
  }
  return record;
}

function readInstructionText(dir, hash) {
  const text = readPrivate(instructionFile(dir, hash));
  if (digest(text) !== hash) throw new Error('Prepared instruction bytes are invalid');
  return text;
}

/** The consumer reads only prepared files and checks both selected rule revisions. */
export function readPreparedInstructions(scope, now) {
  const clock = () => now ?? Date.now();
  const dir = directory(scope.project);
  const active = readInstructionPointer(dir);
  const binding = JSON.stringify(active.binding);
  const current = () => binding === JSON.stringify(instructionBinding(scope, clock()));
  if (!current()) throw new Error('Prepared instruction revision is stale or belongs to a different scope');
  const text = readInstructionText(dir, active.content);
  if (!current()) throw new Error('Prepared instruction revision changed during the read');
  return { revision: active.revision, text };
}

/** Build off the consumer path. The supplied vault reader is only called by the daemon. */
export function prepareEffectiveInstructions(scope, readNodes, now = Date.now) {
  const dir = directory(scope.project);
  const binding = instructionBinding(scope, now());
  let previous;
  try {
    previous = readInstructionPointer(dir);
    if (JSON.stringify(previous.binding) === JSON.stringify(binding)) {
      readInstructionText(dir, previous.content);
      return false;
    }
  } catch { /* Cold start or repair. */ }

  const checked = (name, layer) => {
    const nodes = readNodes(name);
    if (sourceHash(nodes) !== layer.inputs) throw new Error('Canonical instructions changed during preparation');
    return nodes;
  };
  const own = checked('project', binding.project);
  const nodes = binding.shared ? mergeGlobalRuleNodes(own, checked('shared', binding.shared)) : own;
  const readRule = preparedRuleReader([scope.project, scope.shared]);
  const text = assembleContext(selectRules(curatedRules(nodes, now()), {
    projectRoot: binding.projectRoot, now: now(),
  }).map(node => {
    const rule = readRule(node);
    // A project can curate an inherited rule; its directive belongs to the
    // checked project policy and may have no matching shared-layer artifact.
    if (!rule.reused && !node._directive) throw new Error('Canonical rule fragment is unavailable');
    return { id: `${node._layer || 'project'}:${node.slug}`, required: true, text: rule.text };
  })).context;
  const content = digest(text);
  const revision = digest(JSON.stringify([compiler, binding, content]));
  const file = instructionFile(dir, content);
  let cached;
  try { cached = readPrivate(file); } catch { /* Rebuild a missing or unsafe artifact. */ }
  if (cached !== text) writePrivate(file, text);
  if (JSON.stringify(binding) !== JSON.stringify(instructionBinding(scope, now()))) {
    throw new Error('Prepared rule revision changed before instruction activation');
  }
  writePrivate(instructionPointer(dir), JSON.stringify({ version: compiler, binding, content, revision }));
  for (const name of fs.readdirSync(dir)) {
    const hash = /^instructions-([a-f0-9]{64})\.md$/.exec(name)?.[1];
    if (hash && hash !== content && hash !== previous?.content) fs.rmSync(path.join(dir, name), { force: true });
  }
  return true;
}
