import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEngine } from '@gregiteen/ssss-cli/engine';
import { loadRegistries, verifyRegistryLock } from '@gregiteen/ssss-cli/registry';
import { importHostModule } from '../host-runtime.mjs';

const registryDir = new URL('../../registry/', import.meta.url);
const registrySet = loadRegistries(fileURLToPath(registryDir));
const lock = JSON.parse(readFileSync(new URL('ssss-registry.lock.json', registryDir), 'utf8'));
const verification = verifyRegistryLock(registrySet, lock);
if (!verification.valid) throw new Error(`Mesh SSSS registry lock mismatch: expected ${verification.expected_integrity}, found ${verification.actual_integrity}`);

// The host bridge registers a generic mesh_node and refuses a second
// definition. Compose the Mesh definition directly, and keep the host's
// principal mapping, protocol-path rule and envelope preparation.
const hostBridge = await importHostModule('src/core/ssss-kernel-bridge.mjs');
const engine = createEngine({ registrySet });

function refused(envelope, errors, warnings = []) {
  return {
    success: false, type: envelope.type, operation_id: null, path: envelope.path, committed_at: null,
    dry_run: !!envelope.dry_run, validation: { valid: false, type: null, errors, warnings },
  };
}

export async function processViaPackageKernel(envelope, vaultRoot, options = {}) {
  const role = options.agentRole || envelope.actor?.role;
  const actor = envelope.actor || (role ? { role } : undefined);
  if (hostBridge.isProtocolPath(envelope.path) && role !== 'admin' && role !== 'system') {
    return refused(envelope, [`Protocol path '${envelope.path}' requires admin role.`]);
  }
  const prepared = hostBridge.prepareEnvelopeForKernel({ ...envelope, actor }, { ...options, agentRole: role });
  if (prepared.errors.length) return refused(envelope, prepared.errors, prepared.warnings);
  const response = await engine.processOperation(prepared.envelope, vaultRoot, {
    ...options,
    principal: hostBridge.mapTrPrincipal(prepared.envelope, options, vaultRoot),
  });
  if (prepared.warnings.length && response?.validation) {
    response.validation.warnings = [...(response.validation.warnings || []), ...prepared.warnings];
  }
  return response;
}
