/** Held-state operator maintenance: prepare routing without opening execution.
 * Uses existing owner configuration/usage APIs; never imports the CLI dispatcher.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { openLegacyHeldQueue, resolveHost } from './held-queue-inspect.mjs';
import { allowedOpenRouterBinding, bindOpenRouter, readIncludedPolicy, setHarnessEnabled } from './included-usage.mjs';
import { readMetaharnessConfiguration, routingProfiles, saveMetaharnessConfiguration } from './configuration.mjs';

const exhausted = ['agy', 'claude', 'codex'];
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function ownerRead(args) {
  const result = spawnSync('total-recall', [...args, '--json'], {
    encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error('Owner read failed: ' + args.join(' '));
  return JSON.parse(result.stdout);
}

function readSelectedModel(binding) {
  const selection = ownerRead(['ai-models','profile','get','--app','dsh','--use','default']);
  const primary = selection.profile?.primary;
  if (!selection.ok || primary?.provider !== 'openrouter' ||
      !allowedOpenRouterBinding('dsh', { keyName: binding.keyName, model: primary.model }) ||
      (primary.credential && primary.credential !== binding.keyName)) {
    throw new Error('AI Models DSH selection is missing or disagrees with the admitted Auth binding.');
  }
  const catalog = ownerRead(['ai-models','models','--provider','openrouter','--credential',binding.keyName,'--search',primary.model]);
  const models = catalog.providers?.openrouter;
  if (!catalog.ok || !models?.ok || models.models?.filter(row => row.id === primary.model).length !== 1) {
    throw new Error('Selected model is not verified in the live OpenRouter catalogue.');
  }
  const native = ownerRead(['dsh','model']);
  const headless = native.defaults?.filter(row => row.home === '~/.dsh' && row.profile === 'headless') || [];
  if (native.preference !== primary.model || headless.length !== 1 ||
      headless[0].provider !== 'openrouter' || headless[0].model !== primary.model) {
    throw new Error('Native DSH preference and headless route must match AI Models.');
  }
  return primary.model;
}

export function planHeldDshRouting(policy, configuration, selectedModel = policy.openRouter?.dsh?.model) {
  const binding = policy.openRouter?.dsh;
  if (!policy.enabled || !allowedOpenRouterBinding('dsh', binding)) {
    throw new Error('An existing approved OpenRouter DSH binding is required; no model or key is inferred.');
  }
  if (!allowedOpenRouterBinding('dsh', { ...binding, model: selectedModel })) throw new Error('Invalid selected DSH model.');
  const profiles = routingProfiles(configuration.routingProfiles);
  const pair = { harness: 'dsh', model: selectedModel };
  // Preserve other role profiles and independent review policy; migrate only old DSH binding references.
  for (const [role, candidates] of Object.entries(profiles)) {
    const updated = candidates.map(candidate => candidate.harness === 'dsh' && candidate.model === binding.model ? pair : candidate);
    profiles[role] = [...new Map(updated.map(candidate => [candidate.harness + ':' + candidate.model, candidate])).values()];
  }
  for (const role of ['default', 'repair', 'quota']) profiles[role] = [pair];
  const disabledHarnesses = [...new Set([...(policy.disabledHarnesses || []), ...exhausted])]
    .filter(id => id !== 'dsh').sort();
  return { routingProfiles: profiles, disabledHarnesses, manualOrchestrationOnly: true,
    fingerprint: digest({ policy, configuration, selectedModel }) };
}

export async function prepareHeldDshRouting({ applyFingerprint } = {}, {
  openHeld = openLegacyHeldQueue, readPolicy = readIncludedPolicy,
  readConfig = readMetaharnessConfiguration, saveConfig = saveMetaharnessConfiguration,
  setEnabled = setHarnessEnabled, selectModel = readSelectedModel, bindModel = bindOpenRouter,
} = {}) {
  const held = await openHeld();
  if (held.rows.some(row => ['waiting','running'].includes(row.status))) throw new Error('Reconcile the existing queue before changing routing.');
  const policy = await readPolicy();
  const configuration = await readConfig();
  if (!allowedOpenRouterBinding('dsh', policy.openRouter?.dsh)) throw new Error('An existing approved OpenRouter DSH binding is required.');
  const selectedModel = await selectModel(policy.openRouter.dsh);
  const plan = planHeldDshRouting(policy, configuration, selectedModel);
  held.assertHeld();
  if (applyFingerprint === undefined) return { ok: true, sharedDisabled: true, applied: false, ...plan };
  if (applyFingerprint !== plan.fingerprint) throw new Error('Policy/configuration changed; inspect again.');
  // Exclude exhausted routes before updating preference. No activation flag is written.
  for (const id of exhausted) {
    held.assertHeld();
    if (!(await readPolicy()).disabledHarnesses?.includes(id)) await setEnabled(id, false);
  }
  held.assertHeld();
  const latest = await readPolicy();
  if (latest.openRouter?.dsh?.model !== policy.openRouter.dsh.model ||
      latest.openRouter?.dsh?.keyName !== policy.openRouter.dsh.keyName ||
      digest(await readConfig()) !== digest(configuration)) throw new Error('Routing inputs changed during maintenance; hold retained.');
  if (await selectModel(policy.openRouter.dsh) !== selectedModel) throw new Error('AI Models selection changed; hold retained.');
  held.assertHeld();
  if (selectedModel !== policy.openRouter.dsh.model) await bindModel('dsh', policy.openRouter.dsh.keyName, selectedModel);
  held.assertHeld();
  await saveConfig({ routingProfiles: JSON.stringify(plan.routingProfiles), manualOrchestrationOnly: true });
  held.assertHeld();
  if ((await readPolicy()).disabledHarnesses?.includes('dsh')) await setEnabled('dsh', true);
  held.assertHeld();
  const finalPolicy = await readPolicy(), finalConfig = await readConfig();
  if (!exhausted.every(id => finalPolicy.disabledHarnesses?.includes(id)) ||
      finalPolicy.disabledHarnesses?.includes('dsh') ||
      finalPolicy.openRouter?.dsh?.model !== selectedModel ||
      finalPolicy.openRouter?.dsh?.keyName !== policy.openRouter.dsh.keyName ||
      finalConfig.manualOrchestrationOnly !== true ||
      digest(routingProfiles(finalConfig.routingProfiles)) !== digest(plan.routingProfiles)) {
    throw new Error('Held routing readback mismatch; hold retained.');
  }
  return { ok: true, sharedDisabled: true, applied: true, routingProfiles: plan.routingProfiles,
    disabledHarnesses: finalPolicy.disabledHarnesses, manualOrchestrationOnly: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.env.TR_META_HARNESS_RUN || process.env.TR_MANAGED_AGENT_UNTRUSTED) throw new Error('Operator maintenance required.');
    // Resolve the native host from the same verified installation used for held queue reads.
    // Do not relax executor or Auth host validation.
    const { root } = resolveHost();
    process.env.TR_PACKAGE_ROOT = root;
    const args = process.argv.slice(2);
    if (args.length === 0) console.log(JSON.stringify(await prepareHeldDshRouting(), null, 2));
    else if (args.length === 2 && args[0] === '--apply' && /^[a-f0-9]{64}$/.test(args[1])) {
      console.log(JSON.stringify(await prepareHeldDshRouting({ applyFingerprint: args[1] }), null, 2));
    } else throw new Error('Usage: node held-routing-policy.mjs [--apply <preview-fingerprint>]');
  } catch (error) { console.error(JSON.stringify({ ok:false, error:error.message })); process.exitCode = 1; }
}
