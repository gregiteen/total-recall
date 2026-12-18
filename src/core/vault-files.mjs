/** Pure filesystem helpers. Importing these must not load auth or configuration. */
import fs from 'node:fs';
import crypto from 'node:crypto';

// Host-local metadata, never YAML/frontmatter or JSON. Ordinary object spread
// preserves the symbol, while serialization deliberately drops it.
const observedSource = Symbol('observed-memory-source');
const sourceBindings = new WeakSet();
const digestBytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const projectionDigest = node => digestBytes(JSON.stringify(Object.fromEntries(
  Object.entries(node).filter(([key]) => !key.startsWith('_')).sort(([a],[b]) => a.localeCompare(b))
)));
export function bindObservedMemorySource(node, bytes) {
  const source = Object.freeze({ documentHash: digestBytes(bytes), projectionHash: projectionDigest(node) });
  sourceBindings.add(source);
  Object.defineProperty(node, observedSource, { value: source, enumerable: true });
  return node;
}
export function observedMemorySource(node) {
  const source = node?.[observedSource];
  try {
    if (!source || !sourceBindings.has(source) || source.projectionHash !== projectionDigest(node)) return null;
    return { documentHash: source.documentHash };
  } catch { return null; }
}

export function isSafeVaultName(name) {
  const value = String(name);
  return /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value) && !value.includes('..');
}

export function atomicWrite(filePath, content) {
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    // A leftover copy is untracked and unignored, so a commit of everything would publish it.
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}
