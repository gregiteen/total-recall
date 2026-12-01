import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { builtinCommandNames } from './command.mjs';
import { parseDocument } from './ssss-documents.mjs';
import { ALL_RISKS } from './risk.mjs';
import { assertStoreWrite, atomicStoreWrite, bucketName, sha256, storeRoot } from './store-paths.mjs';
import { commandNamePattern, directoryEntries, nodeId, releasedGeneration, storeEntries, targetsNode } from './store.mjs';

const FORMAT = 'composable-cli-commands/1';
const HEX_DIGEST = /^[a-f0-9]{64}$/;
const filesFor = name => [`${name}.mjs`, `${name}.md`, `${name}.test.mjs`];

function readText(file) {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  if (!bytes.equals(Buffer.from(text))) throw new Error(`Command file is not valid UTF-8: ${file}`);
  return text;
}

export function releaseCommands() {
  const commands = storeEntries().map(({ name, dir, metadata }) => {
    const files = {};
    for (const filename of filesFor(name)) {
      const file = path.join(dir, filename);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat && filename.endsWith('.test.mjs')) continue;
      if (!stat?.isFile()) throw new Error(`Release requires a regular command file: ${file}`);
      files[filename] = readText(file);
    }
    return { metadata, files, sha256: Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)])) };
  });
  const payload = { format: FORMAT, source_node: nodeId(), created: new Date().toISOString(), commands };
  verifyCommands(commands);
  const bundle_sha256 = sha256(JSON.stringify(payload));
  const bundle = path.join(storeRoot(), 'releases', 'commands.bundle.json');
  atomicStoreWrite(bundle, JSON.stringify({ ...payload, bundle_sha256 }, null, 2) + '\n');
  return { bundle, bundle_sha256, commands: commands.length, published: false };
}

function verifyCommands(commands) {
  const owners = new Set();
  for (const { metadata, files, sha256: hashes } of commands) {
    const { name, type, id, risk, version, nodes, code_sha256 } = metadata ?? {};
    if (type !== 'cli_command' || typeof name !== 'string' || !commandNamePattern.test(name) ||
        builtinCommandNames().has(name) || typeof id !== 'string' || !id || !ALL_RISKS.has(risk) ||
        !Number.isSafeInteger(version) || version < 1 ||
        (nodes !== undefined && (!Array.isArray(nodes) || !nodes.every(node => typeof node === 'string' && node.trim())))) {
      throw new Error('Invalid released command metadata');
    }
    const bucket = bucketName(metadata);
    const key = `${bucket.toLowerCase()}/${name}`;
    if (owners.has(key)) throw new Error(`Duplicate command in bundle: ${name}`);
    owners.add(key);

    const [source, document, test] = filesFor(name);
    if (!files || typeof files[source] !== 'string' || typeof files[document] !== 'string' ||
        !hashes || Object.keys(hashes).length !== Object.keys(files).length) {
      throw new Error(`Missing released command files or hashes for '${name}'`);
    }
    for (const [file, text] of Object.entries(files)) {
      if (![source, document, test].includes(file) || typeof text !== 'string' ||
          !Object.hasOwn(hashes, file) || hashes[file] !== sha256(text)) {
        throw new Error(`Command file SHA-256 mismatch or invalid file: ${file}`);
      }
    }
    if (code_sha256 !== hashes[source] || !isDeepStrictEqual(parseDocument(files[document]).data, metadata)) {
      throw new Error(`Command registry SHA-256 or metadata mismatch: ${name}`);
    }
  }
}

export function syncCommands(bundle, { node, expectedHash } = {}) {
  const { bundle_sha256, ...payload } = JSON.parse(fs.readFileSync(bundle, 'utf8'));
  if (payload.format !== FORMAT || !Array.isArray(payload.commands)) throw new Error('Invalid composable-cli command bundle');
  if (!HEX_DIGEST.test(bundle_sha256 ?? '') || sha256(JSON.stringify(payload)) !== bundle_sha256 ||
      (expectedHash !== undefined && expectedHash !== bundle_sha256)) throw new Error('Command bundle SHA-256 mismatch');
  verifyCommands(payload.commands);

  const target = nodeId(node);
  const selected = payload.commands.filter(({ metadata }) => targetsNode(metadata, target));
  const root = storeRoot();
  const previous = releasedGeneration(root);
  const id = randomUUID();
  const staging = assertStoreWrite(path.join(root, `.sync-${id}`));
  const generation = assertStoreWrite(path.join(root, `.release-${id}`));
  const pointer = path.join(root, 'released');
  const nextPointer = assertStoreWrite(path.join(root, `.released-${id}`));
  if (previous === pointer) throw new Error('The released command store must be a managed generation pointer');

  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  let installed = false;
  try {
    for (const { metadata, files } of selected) {
      const dir = path.join(staging, bucketName(metadata));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const [file, contents] of Object.entries(files)) {
        const output = assertStoreWrite(path.join(dir, file));
        fs.writeFileSync(output, contents, { flag: 'wx', mode: 0o444 });
        fs.chmodSync(output, 0o444);
      }
    }
    fs.renameSync(staging, generation);
    fs.symlinkSync(path.basename(generation), nextPointer, 'dir');
    fs.renameSync(nextPointer, pointer);
    installed = true;
  } finally {
    fs.rmSync(nextPointer, { force: true });
    if (!installed) {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(generation, { recursive: true, force: true });
    }
  }
  // Keep the preceding generation for readers that resolved paths before the swap.
  for (const entry of directoryEntries(root)) {
    const old = path.join(root, entry.name);
    if (entry.isDirectory() && /^\.release-[a-f0-9-]{36}$/.test(entry.name) && old !== previous && old !== generation) {
      fs.rmSync(assertStoreWrite(old), { recursive: true, force: true });
    }
  }
  return { bundle_sha256, node: target, installed: selected.length };
}
