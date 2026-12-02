import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { FileSystemVfs } from '@ssss/cli/vfs';
import { parseDocument } from '@ssss/cli/frontmatter';
import { JsonlEventStore } from '@ssss/cli/events';
import { writeVfsDocument } from '../core/ssss-operation-service.mjs';
import { resolvePluginAssetPath } from '../core/plugin-document-store.mjs';
import { logger } from '../core/logger.mjs';

export const FILE_RECEIPTS_PATH = 'system/file-receipts';
const UPLOADS = '.total-recall-uploads';
const SHA256 = /^[a-f0-9]{64}$/i;
const BLOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const FILE_RECEIPT_TYPE = 'file:receipt';
const RECEIPT_ENTRY = /^[0-9]{15}\.md$/;
const NOFOLLOW = constants.O_NOFOLLOW || 0;

function refusal(status, message) {
  return Object.assign(new Error(message), { status });
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function checkedFileName(name) {
  if (!name || name === '.' || name === '..' || name.toLowerCase() === UPLOADS ||
      /[\/\\:\u0000-\u001f\u007f]/u.test(name) || Buffer.byteLength(name) > 255) {
    throw refusal(400, 'File name must be a single safe path segment');
  }
  return name;
}

export function uploadConditions(req, maxBytes) {
  const sha256 = req.get('x-content-sha256');
  const expected = req.get('x-expected-version');
  const create = req.get('if-none-match');
  if (!SHA256.test(sha256 || '')) throw refusal(400, 'A valid x-content-sha256 header is required');
  if ((create !== undefined && (create !== '*' || expected !== undefined)) ||
      (create === undefined && !SHA256.test(expected || ''))) {
    throw refusal(400, 'Use if-none-match: * to create or x-expected-version to replace');
  }
  if (Number(req.get('content-length')) > maxBytes) throw refusal(413, 'File exceeds the upload size limit');
  return { sha256: sha256.toLowerCase(), expected: expected?.toLowerCase() ?? null };
}

async function lstat(target) {
  try { return await fs.lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function directory(target, create = false) {
  if (create) await fs.mkdir(target, { recursive: true, mode: 0o700 });
  const info = await lstat(target);
  if (info && !info.isDirectory()) throw refusal(400, 'Unsafe file directory');
  return !!info;
}

async function syncDirectory(target) {
  const handle = await fs.open(target, constants.O_RDONLY | NOFOLLOW);
  try { await handle.sync(); }
  catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF'].includes(error.code)) throw error;
  } finally { await handle.close(); }
}

async function openRegularFile(target) {
  let handle;
  try {
    handle = await fs.open(target, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') throw refusal(400, 'Only regular files are supported');
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw refusal(400, 'Only regular files are supported');
    return { handle, size: info.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function hashFile(handle) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(null, { fd: handle.fd, start: 0, autoClose: false })) hash.update(chunk);
  return hash.digest('hex');
}

async function stageUpload(req, target, { maxBytes, sha256 }) {
  const hash = createHash('sha256');
  let size = 0;
  async function* checkedChunks() {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > maxBytes) throw refusal(413, 'File exceeds the upload size limit');
      hash.update(chunk);
      yield chunk;
    }
  }
  const handle = await fs.open(target, 'wx', 0o600);
  try {
    await handle.writeFile(checkedChunks());
    if (hash.digest('hex') !== sha256) throw refusal(400, 'Content SHA-256 does not match the uploaded bytes');
    await handle.sync();
  } finally {
    await handle.close();
  }
  return size;
}

export function createFileStore({ filesDir, vaultDir, maxBytes }) {
  const uploads = path.join(filesDir, UPLOADS);
  const pending = new Map();
  let journal;
  const vfs = () => new FileSystemVfs(vaultDir, { createRoot: false });
  const receiptDirectory = name => `${FILE_RECEIPTS_PATH}/${digest(name)}`;

  // Do not serve a receipt while the kernel is appending its commit event.
  async function serialize(name, action) {
    const previous = pending.get(name);
    const run = (previous || Promise.resolve()).catch(() => {}).then(action);
    pending.set(name, run);
    try { return await run; }
    finally { if (pending.get(name) === run) pending.delete(name); }
  }

  async function latestReceipt(relative) {
    const directoryPath = resolvePluginAssetPath(vaultDir, relative);
    if (!(await directory(directoryPath))) return null;
    const names = (await fs.readdir(directoryPath)).filter(name => RECEIPT_ENTRY.test(name)).sort().reverse();
    if (!names.length) return null;
    const adapter = vfs();
    journal ??= new JsonlEventStore(path.join(vaultDir, '.events'), { createRoot: false });
    for (const name of names) {
      const subject = `${relative}/${name}`;
      const entry = await adapter.read(subject);
      if (!entry) continue;
      const { data } = parseDocument(entry.bytes.toString('utf8'));
      if (data.type !== FILE_RECEIPT_TYPE || typeof data.name !== 'string' || receiptDirectory(data.name) !== relative ||
          typeof data.sha256 !== 'string' || !SHA256.test(data.sha256) ||
          !Number.isSafeInteger(data.size) || data.size < 0 ||
          typeof data.blob_id !== 'string' || !BLOB_ID.test(data.blob_id)) {
        throw new Error('Invalid file receipt');
      }
      // The kernel writes the document before it appends its event. After a
      // process dies in that window only the previous commit is visible.
      const event = await journal.findByIdempotencyKey('default', data.blob_id);
      if (!event) continue;
      if (event.primitive_id !== FILE_RECEIPT_TYPE || event.subject !== subject ||
          event.after_hash !== entry.hash || event.principal.id !== data.principal) {
        throw new Error('File receipt does not match its commit event');
      }
      return { data, sequence: Number.parseInt(name, 10) };
    }
    return null;
  }

  async function removeBinary(target) {
    try { await fs.rm(target, { force: true }); }
    catch (error) { logger.warn('files', 'Could not remove private upload bytes', { code: error.code }); }
  }

  async function legacyVersion(name, expected) {
    const target = path.join(filesDir, name);
    const info = await lstat(target);
    if (!info) return null;
    if (!info.isFile()) throw refusal(400, 'Only regular files are supported');
    if (expected === null) throw refusal(409, 'File version does not match the upload condition');
    const file = await openRegularFile(target);
    if (!file) return null;
    try { return await hashFile(file.handle); }
    finally { await file.handle.close(); }
  }

  return {
    async list() {
      const result = new Map();
      if (await directory(filesDir)) {
        for (const entry of await fs.readdir(filesDir, { withFileTypes: true })) {
          if (entry.name.toLowerCase() === UPLOADS || !(entry.isFile() || entry.isDirectory())) continue;
          const info = await lstat(path.join(filesDir, entry.name));
          if (info) result.set(entry.name, { name: entry.name, size: info.size, modified: info.mtime, isDirectory: info.isDirectory() });
        }
      }
      const receipts = resolvePluginAssetPath(vaultDir, FILE_RECEIPTS_PATH);
      if (await directory(receipts)) {
        for (const entry of await fs.readdir(receipts, { withFileTypes: true })) {
          if (!entry.isDirectory() || !SHA256.test(entry.name)) continue;
          const current = await latestReceipt(`${FILE_RECEIPTS_PATH}/${entry.name}`);
          if (!current) continue;
          const { data } = current;
          result.set(data.name, { name: data.name, size: data.size, modified: data.timestamp, isDirectory: false });
        }
      }
      return [...result.values()];
    },

    async download(name) {
      return serialize(name, async () => {
        const receipt = await latestReceipt(receiptDirectory(name));
        if (!(await directory(filesDir)) && !receipt) return null;
        if (receipt) {
          if (!(await directory(uploads))) throw new Error('File receipt binary directory is missing');
          const file = await openRegularFile(path.join(uploads, receipt.data.blob_id));
          if (!file) throw new Error('File receipt binary is missing');
          if (file.size !== receipt.data.size) {
            await file.handle.close();
            throw new Error('File receipt binary size is invalid');
          }
          return { ...file, sha256: receipt.data.sha256 };
        }
        const file = await openRegularFile(path.join(filesDir, name));
        if (!file) return null;
        try { return { ...file, sha256: await hashFile(file.handle) }; }
        catch (error) { await file.handle.close(); throw error; }
      });
    },

    async upload(req, name, conditions) {
      const { expected, sha256 } = conditions;
      const relative = receiptDirectory(name);
      const blobId = randomUUID();
      const target = path.join(uploads, blobId);
      await directory(filesDir, true);
      await directory(uploads, true);
      let keepBinary = false;
      try {
        const size = await stageUpload(req, target, { maxBytes, sha256 });
        return await serialize(name, async () => {
          const current = await latestReceipt(relative);
          const version = current?.data.sha256 ?? await legacyVersion(name, expected);
          if (expected !== version) throw refusal(409, 'File version does not match the upload condition');

          // The binary and its directory entries must survive before the
          // kernel makes its receipt visible.
          await syncDirectory(uploads);
          await syncDirectory(filesDir);
          const device = req.auth.device_id;
          const keyId = req.auth.key_id;
          const receipt = { name, sha256, size, timestamp: new Date().toISOString() };
          const principal = {
            id: device ? `device:${device}` : keyId ? `pat:${keyId}` : 'dashboard',
            kind: keyId ? 'agent' : 'human',
            workspaceIds: ['default'],
            capabilities: [`${FILE_RECEIPT_TYPE}:create`],
            authentication: { provider: 'total-recall-auth', assurance: 'verified' },
          };
          try {
            // Once the kernel starts, retain the binary unless it definitively
            // refused the write. Its durable intent may still need recovery.
            keepBinary = true;
            // The next receipt path is deterministic. Concurrent writers
            // must create that one path, so only one can publish new bytes.
            const next = String((current?.sequence ?? 0) + 1).padStart(15, '0');
            await writeVfsDocument(`${relative}/${next}.md`, {
              type: FILE_RECEIPT_TYPE, title: name, description: 'Receipt for one accepted file write.',
              ...receipt,
              principal: principal.id,
              ...(device && { device }),
              ...(version && { replaced_sha256: version }),
              blob_id: blobId,
            }, '', {
              vaultRoot: vaultDir, actorRole: 'file-transfer', idempotencyKey: blobId,
              expectedBeforeHash: null, principal,
            });
          } catch (error) {
            if (error.result?.error?.code === 'version_conflict') {
              keepBinary = false;
              throw refusal(409, 'File version does not match the upload condition');
            }
            throw error;
          }
          if (current) await removeBinary(path.join(uploads, current.data.blob_id));
          return { ...receipt, device_id: device || keyId || 'dashboard' };
        });
      } finally {
        if (!keepBinary) await removeBinary(target);
      }
    },
  };
}
