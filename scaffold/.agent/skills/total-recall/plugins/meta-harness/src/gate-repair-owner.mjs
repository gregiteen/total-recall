/** Code Quality owns the reservation; Metaharness owns admission and the retained repair result. */
import { hostModule } from './executor.mjs';

export async function reservedGateRepair(caseId) {
  const { loadPluginModule } = await hostModule('plugin-runtime');
  const owner = await loadPluginModule('code-quality', 'repair-owner', { activeRequired: true });
  if (typeof owner.readReservedRepair !== 'function') throw new Error('Installed Code Quality repair owner is unavailable.');
  return owner.readReservedRepair(caseId);
}

export function matchesGateRepair(contract, request, jobId) {
  return Boolean(contract && request && contract.caseId === request.caseId && contract.cwd === request.cwd &&
    contract.revision === request.revision && contract.branch === request.branch &&
    contract.goal === request.goal && 'request-' + contract.key === jobId);
}
