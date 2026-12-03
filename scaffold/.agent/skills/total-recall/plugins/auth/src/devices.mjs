import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseDocument, serializeDocument } from '@gregiteen/ssss-cli/frontmatter';
import { FileSystemVfs } from '@gregiteen/ssss-cli/vfs';
import { containsAccessToken } from './access-keys.mjs';
import { authState } from './metadata-state.mjs';
import { loadDocumentStore } from './ssss-store.mjs';

const registry = JSON.parse(readFileSync(new URL('./device.registry.json', import.meta.url), 'utf8'));
const deviceType = 'device:record';
const definition = registry.document_primitives.record;
const kinds = definition.enums.kind;
const deviceIdPattern = new RegExp(definition.patterns.id, 'u');
const codePattern = /^[A-Za-z0-9_-]{43}$/;
const digest = code => createHash('sha256').update(code).digest('hex');
const directory = 'system/devices';
const devicePath = id => directory + '/' + id + '.md';
const expiryMs = 120_000;
const maxPendingCodes = 32;

function cleanLabel(value, maxLength) {
  if (typeof value !== 'string' || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value) || containsAccessToken(value)) return null;
  return value.trim() || null;
}

export function pairingDevice(input) {
  const name = cleanLabel(input?.name, 128);
  const platform = cleanLabel(input?.platform, 64);
  return name && platform && kinds.includes(input.kind) ? { name, kind: input.kind, platform } : null;
}

export function createPairingCodes(brainDir) {
  const state = authState(path.join(brainDir, 'config', 'device-pairing'));

  function change(transform) {
    for (let attempt = 0; ; attempt++) {
      const now = Date.now();
      const active = state.read([]).filter(entry => entry.expiresAt > now);
      const next = transform(active, now);
      if (!next) return false;
      try {
        state.write(next);
        return true;
      } catch (error) {
        if (attempt >= 2 || error.message !== 'Plugin state version conflict; reload before retrying') throw error;
      }
    }
  }

  function start() {
    const code = randomBytes(32).toString('base64url');
    let expiresAt;
    const saved = change((active, now) => {
      if (active.length >= maxPendingCodes) return null;
      expiresAt = now + expiryMs;
      return [...active, { digest: digest(code), expiresAt }];
    });
    return saved ? { code, expires_at: new Date(expiresAt).toISOString() } : null;
  }

  function consume(code) {
    if (typeof code !== 'string' || !codePattern.test(code)) return false;
    const hash = digest(code);
    return change(active => {
      const remaining = active.filter(entry => entry.digest !== hash);
      return remaining.length < active.length ? remaining : null;
    });
  }

  return { start, consume };
}

export function createDeviceStore(brainDir) {
  const vaultRoot = path.join(brainDir, 'memory-vault');
  const options = { plugin: registry.registry, vaultRoot, extension: registry };
  const vfs = new FileSystemVfs(vaultRoot, { createRoot: false });

  async function read(id) {
    if (typeof id !== 'string' || id.length > 252 || !deviceIdPattern.test(id)) return null;
    const target = devicePath(id);
    const { resolvePluginAssetPath } = await loadDocumentStore();
    resolvePluginAssetPath(vaultRoot, target);
    const entry = await vfs.read(target);
    if (!entry) return null;
    const { data } = parseDocument(entry.bytes.toString('utf8'));
    if (data.type !== deviceType || data.id !== id) throw new Error('Device record identity mismatch');
    const { name = data.title, kind, platform, key_id, paired_at, last_seen, status, revoked_at } = data;
    return { device: { id, name, kind, platform, key_id, paired_at, last_seen, status, revoked_at }, hash: entry.hash };
  }

  async function write(envelope) {
    const { executePluginDocument } = await loadDocumentStore();
    return executePluginDocument({ ...options, envelope });
  }

  async function create(id, label, keyId, pairedAt) {
    const content = serializeDocument({
      type: deviceType,
      title: label.name,
      description: 'Paired device',
      timestamp: pairedAt,
      id,
      ...label,
      key_id: keyId,
      paired_at: pairedAt,
      last_seen: pairedAt,
      status: 'active',
    }, '');
    await write({ type: 'operation', path: devicePath(id), expected_before_hash: null, content });
  }

  async function list() {
    const { resolvePluginAssetPath } = await loadDocumentStore();
    resolvePluginAssetPath(vaultRoot, directory);
    const devices = [];
    for await (const entry of vfs.list(directory)) {
      const id = path.basename(entry.path, '.md');
      if (entry.path !== devicePath(id)) continue;
      const record = await read(id);
      if (record) devices.push(record.device);
    }
    return devices;
  }

  async function update(id, keyId, changes) {
    for (let attempt = 0; ; attempt++) {
      const current = await read(id);
      if (!current || current.device.key_id !== keyId || current.device.status !== 'active') return false;
      const patches = changes(current.device);
      if (!patches) return true;
      try {
        await write({ type: 'patch', path: devicePath(id), expected_before_hash: current.hash, patches });
        return true;
      } catch (error) {
        const conflict = error.message === 'Lease conflict.' || error.message.startsWith('SSSS document rejected: version_conflict:');
        if (!conflict || attempt >= 3) throw error;
        await delay(10);
      }
    }
  }

  function markRevoked(id, keyId) {
    return update(id, keyId, () => ({ status: 'revoked', revoked_at: new Date().toISOString() }));
  }

  function seen(id, keyId) {
    const now = Date.now();
    return update(id, keyId, device => {
      const elapsed = now - Date.parse(device.last_seen);
      if (elapsed <= 0 || (elapsed < 60_000 && device.last_seen !== device.paired_at)) return null;
      return { last_seen: new Date(now).toISOString() };
    });
  }

  return { create, read, list, markRevoked, seen };
}
