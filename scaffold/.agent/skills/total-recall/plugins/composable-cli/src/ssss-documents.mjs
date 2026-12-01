import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { assertStoreWrite, storeRoot } from './store-paths.mjs';
import { resolveHostModule } from './host-package.mjs';

const source = resolveHostModule('core/plugin-document-store.mjs');
export const { pluginDocumentOperation, parseDocument, serializeDocument } = await import(pathToFileURL(source).href);
export const { readRegisteredProjects } = await import(pathToFileURL(path.join(path.dirname(source), 'brain-registry.mjs')).href);
const { FileLeaseStore } = await import(pathToFileURL(createRequire(source).resolve('@ssss/cli/leases')).href);
export const extension = { registry: 'composable-cli', extends: 'ssss', version: '1.0.0', document_primitives: {
  cli_command: { family: 'capability', append_only: false, portability: 'tenant_private',
    required_fields: ['type', 'id', 'name', 'scope', 'risk', 'version', 'code_sha256'], immutable_fields: ['id'],
    patterns: { name: '^[a-z][a-z0-9-]{0,63}$', code_sha256: '^[a-f0-9]{64}$' },
    optional_fields: ['project', 'group', 'nodes', 'released', 'migrated_from'],
    enums: { scope: ['project', 'group', 'global'], risk: ['read', 'write', 'money', 'dns-cert', 'production-deploy', 'secret-revoke'] } },
} };
export function writeCommandDocument(file, metadata, body) {
  const now = new Date().toISOString();
  const vaultRoot = storeRoot();
  return pluginDocumentOperation({ type: 'operation', path: path.relative(vaultRoot, assertStoreWrite(file)),
    content: serializeDocument({ ...metadata, title: metadata.title || `Command ${metadata.name}`,
      description: metadata.description || `CLI command ${metadata.name}`, timestamp: now }, body) },
  { plugin: 'composable-cli', vaultRoot, extension });
}
export function deleteCommandDocument(file) {
  const vaultRoot = storeRoot();
  return pluginDocumentOperation({ type: 'delete', path: path.relative(vaultRoot, assertStoreWrite(file)) },
    { plugin: 'composable-cli', vaultRoot, extension });
}

export async function withCommandStoreLease(callback) {
  const root = storeRoot();
  const leaseDir = assertStoreWrite(path.join(root, '.leases'));
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const leases = new FileLeaseStore(leaseDir);
  const input = { workspace_id: 'composable-cli', target: 'command-store', principal_id: 'plugin:composable-cli', operation_id: randomUUID() };
  const { lease_id } = await leases.acquire(input, 125_000);
  try { return await callback(); }
  finally { await leases.release({ ...input, lease_id }); }
}
