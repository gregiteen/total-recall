import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { projectIdentities } from './project-identity.mjs';
import { deleteCommandDocument, parseDocument, writeCommandDocument } from './ssss-documents.mjs';
import { assertStoreWrite, atomicStoreWrite, bucketFor, sha256 } from './store-paths.mjs';
import { commandNamePattern, directoryEntries } from './store.mjs';

function readArtifact(file) {
  assertStoreWrite(file);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`);
  return { bytes: fs.readFileSync(file), mode: stat.mode & 0o777 };
}

function historyFiles(bucket, relative) {
  const dir = assertStoreWrite(path.join(bucket, relative));
  return directoryEntries(dir).flatMap(entry => {
    const child = path.join(relative, entry.name);
    return entry.isDirectory() ? historyFiles(bucket, child) : [child];
  });
}

function compatible(source, target) {
  return source.code_sha256 === target.code_sha256 && source.version === target.version &&
    source.risk === target.risk && source.released === target.released &&
    Boolean(source.background_allowed) === Boolean(target.background_allowed) &&
    isDeepStrictEqual(source.nodes ?? [], target.nodes ?? []);
}

function verifySource(code, metadata, name) {
  if (!code || sha256(code.bytes) !== metadata.code_sha256) {
    throw new Error(`Missing command source or SHA-256 mismatch for '${name}'`);
  }
}

function rekeyCommand(name, source, target, from, to) {
  const filename = `${name}.md`;
  const sourceDoc = path.join(source, filename);
  const old = readArtifact(sourceDoc);
  const { data, body } = parseDocument(old.bytes.toString('utf8'));
  if (data.type !== 'cli_command' || data.scope !== 'project' || data.project !== from || data.name !== name) return false;
  const targetDoc = path.join(target, filename);
  const existing = readArtifact(targetDoc);
  const current = existing && parseDocument(existing.bytes.toString('utf8')).data;
  if (current && (current.type !== 'cli_command' || current.scope !== 'project' || current.project !== to || current.name !== name)) {
    throw new Error(`Destination registry conflict for '${name}'`);
  }

  const currentCode = readArtifact(path.join(target, `${name}.mjs`));
  if (current) verifySource(currentCode, current, name);
  const history = path.join('.history', name);
  const sourceHash = sha256(old.bytes);
  const receiptPath = path.join(target, history, `rekey-${sourceHash}.json`);
  const receipt = readArtifact(receiptPath);
  const entry = receipt && JSON.parse(receipt.bytes.toString('utf8'));
  const targetId = current?.id ?? data.id;
  if (entry && (entry.from !== from || entry.to !== to || entry.source_document_sha256 !== sourceHash || entry.target_id !== targetId)) {
    throw new Error(`History receipt conflict for '${name}'`);
  }

  const files = [`${name}.mjs`, `${name}.test.mjs`, ...historyFiles(source, history)];
  if (!entry || !current) {
    const writes = [];
    for (const relative of files) {
      const input = readArtifact(path.join(source, relative));
      const destination = path.join(target, relative);
      const output = readArtifact(destination);
      if (relative === `${name}.mjs`) verifySource(input, data, name);
      if (!input) continue;
      if (output && !output.bytes.equals(input.bytes)) throw new Error(`Destination file conflict for '${relative}'`);
      if (!output) writes.push({ destination, ...input });
    }
    if (current && !compatible(data, current)) throw new Error(`Destination registry conflict for '${name}'`);
    for (const { destination, bytes, mode } of writes) atomicStoreWrite(destination, bytes, mode);
    if (!entry) atomicStoreWrite(receiptPath, JSON.stringify({
      from, to, at: new Date().toISOString(), source_id: data.id, target_id: targetId,
      source_document_sha256: sourceHash, code_sha256: data.code_sha256,
    }, null, 2) + '\n');
    if (!current) writeCommandDocument(targetDoc, { ...data, project: to }, body);
  }

  // Keep the source document until cleanup completes so an interrupted move can resume.
  for (const relative of files) fs.rmSync(assertStoreWrite(path.join(source, relative)), { force: true });
  fs.rmSync(assertStoreWrite(path.join(source, history)), { recursive: true, force: true });
  deleteCommandDocument(sourceDoc);
  return true;
}

export function rekeyCommands({ cwd = process.cwd(), from } = {}) {
  const { current: to, previous } = projectIdentities(cwd);
  const result = { to, moved: 0, errors: [] };
  const target = bucketFor({ scope: 'project', project: to });
  for (const owner of new Set([...previous, from].filter(identity => identity && identity !== to))) {
    const source = assertStoreWrite(bucketFor({ scope: 'project', project: owner }));
    for (const { name: filename } of directoryEntries(source)) {
      const name = filename.endsWith('.md') ? filename.slice(0, -3) : '';
      if (!commandNamePattern.test(name)) continue;
      try {
        if (rekeyCommand(name, source, target, owner, to)) result.moved++;
      } catch (error) {
        result.errors.push({ name, from: owner, error: error.message });
      }
    }
  }
  return result;
}
