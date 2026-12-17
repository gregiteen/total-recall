import manifest from '../plugin.json' with { type: 'json' };
import path from 'node:path';
import { hostModule } from './executor.mjs';
import { isAgyForbiddenModel } from './worker.mjs';

const defaults = Object.fromEntries(manifest.configuration.fields.filter(field => field.default !== undefined)
  .map(field => [field.name, field.default]));
const profiles = new Set(['default', 'review', 'repair', 'quota', 'cloudroom', 'council', 'race']);

export const validCloudroomWorkspace = name =>
  /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name ?? '') && !['root', 'legacy'].includes(name);

async function installedPlugin() {
  const [{ getPlugin }, store] = await Promise.all([hostModule('plugin-loader'), hostModule('plugin-store')]);
  return { plugin: getPlugin(manifest.id), ...store };
}

export async function readMetaharnessConfiguration(env = process.env) {
  if (env.TR_PLUGIN_CONFIG && (!env.TR_PLUGIN_ID || env.TR_PLUGIN_ID === manifest.id)) {
    return { ...defaults, ...JSON.parse(env.TR_PLUGIN_CONFIG) };
  }
  let values;
  try {
    const { plugin, readPluginRecord } = await installedPlugin();
    if (plugin) values = readPluginRecord(plugin)?.configuration;
  } catch (error) {
    if (env.TR_PACKAGE_ROOT) throw error;
  }
  return { ...defaults, ...values };
}

/** Re-read the shared activation record, never a repository override or cached request configuration. */
export async function sharedSubmissionRefusal() {
  let reason = 'Shared Metaharness activation policy is unavailable.';
  try {
    const [{ globalBrainDirFor }, { readActivationRecord }] = await Promise.all([
      hostModule('brain-registry'), hostModule('plugin-state'),
    ]);
    // A staged runtime or repository plugin directory does not own global policy.
    const file = path.join(globalBrainDirFor(), 'memory-vault', 'system', 'plugins', manifest.id + '.md');
    const record = readActivationRecord(file, manifest.id);
    if (record && record.runtime_enabled !== false) return null;
    if (record?.runtime_enabled === false) reason = 'Metaharness is held by shared activation policy.';
  } catch {
    // An unreadable or invalid owner policy cannot authorize a launch.
  }
  return { ok: false, failureKind: 'submission-held', launchPrevented: true, recoverable: false, error: reason };
}

export async function assertSubmissionOpen() {
  const refusal = await sharedSubmissionRefusal();
  if (refusal) throw Object.assign(new Error(refusal.error), refusal, { status: 403 });
}

export async function manualOrchestrationRefusal(manual = false, configuration) {
  const held = await sharedSubmissionRefusal();
  if (held) return held;
  if (manual || !(configuration ?? await readMetaharnessConfiguration()).manualOrchestrationOnly) return null;
  return {
    ok: false,
    failureKind: 'manual-orchestration-only',
    launchPrevented: true,
    recoverable: false,
    error: 'Automatic Metaharness jobs are off. Use orchestrate --manual --execute for an operator-requested job.',
  };
}

export function routingProfiles(value) {
  if (!value) return {};
  const parsed = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Routing profiles require a JSON object.');
  for (const [name, pairs] of Object.entries(parsed)) {
    if (!profiles.has(name) || !Array.isArray(pairs) || pairs.length > 64 || pairs.some(pair =>
      !pair || !/^[a-z][a-z0-9-]{0,63}$/.test(pair.harness || '') ||
      typeof pair.model !== 'string' || !pair.model.trim() || pair.model.length > 180 ||
      /[\x00-\x20]/.test(pair.model) || Object.keys(pair).some(key => !['harness', 'model'].includes(key)))) {
      throw new Error('Routing profiles require lists of exact harness and model pairs.');
    }
    if (new Set(pairs.map(({ harness, model }) => `${harness}:${model}`)).size !== pairs.length) {
      throw new Error(`The ${name} routing profile contains a duplicate pair.`);
    }
  }
  return parsed;
}

export function lessonQueueMaxAgeMs(configuration) {
  const age = configuration.lessonQueueMaxAgeHours * 3_600_000;
  if (!Number.isSafeInteger(age) || age <= 0) throw new Error('Lesson queue age requires a positive duration in hours.');
  return age;
}

/** Cap and exponential backoff for queued jobs that fail for a reason other than quota or capacity. */
export function retryPolicy(configuration) {
  const maxAttempts = Number(configuration.retryMaxAttempts);
  const baseMs = Number(configuration.retryBackoffBaseMinutes) * 60_000;
  const maxMs = Number(configuration.retryBackoffMaxMinutes) * 60_000;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('Retry cap requires a positive whole number of attempts.');
  if (!Number.isFinite(baseMs) || baseMs < 0 || !Number.isFinite(maxMs) || maxMs < baseMs) {
    throw new Error('Retry backoff requires a non-negative base delay and a maximum no shorter than the base.');
  }
  const policy = { maxAttempts, baseMs, maxMs };
  if (configuration.retryMaxQuotaHolds !== undefined && configuration.retryMaxQuotaHolds !== null) {
    const maxQuotaHolds = Number(configuration.retryMaxQuotaHolds);
    if (!Number.isSafeInteger(maxQuotaHolds) || maxQuotaHolds < 1) throw new Error('Quota hold cap requires a positive whole number of holds.');
    policy.maxQuotaHolds = maxQuotaHolds;
  }
  return policy;
}

export async function saveMetaharnessConfiguration(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('Plugin settings require a JSON object.');
  const [{ plugin, readPluginRecord, patchPluginRecord }, { configurationValues }] = await Promise.all([
    installedPlugin(), hostModule('plugin-contracts/configuration'),
  ]);
  if (!plugin) throw new Error('The installed Metaharness plugin is unavailable.');
  const values = configurationValues(manifest.configuration, { ...readPluginRecord(plugin)?.configuration, ...overrides });
  const parsedProfiles = routingProfiles(values.routingProfiles);
  for (const [name, pairs] of Object.entries(parsedProfiles)) {
    const forbidden = pairs.find(pair => pair.harness === 'agy' && isAgyForbiddenModel(pair.model));
    if (forbidden) throw new Error(`The ${name} routing profile cannot assign ${forbidden.model} to agy; Antigravity only admits Gemini models.`);
  }
  lessonQueueMaxAgeMs(values);
  retryPolicy(values);
  if (!Number.isFinite(values.maxLoadPerCore) || values.maxLoadPerCore < 0 || !Number.isSafeInteger(values.maxManagedJobs) || values.maxManagedJobs < 0) {
    throw new Error('Host admission requires a non-negative load threshold and a non-negative whole managed-job limit; zero removes that limit.');
  }
  if (!Number.isSafeInteger(values.minDiskFreeBytes) || values.minDiskFreeBytes <= 0) throw new Error('Disk admission requires a positive whole byte floor.');
  if (values.openRouterManagementCredential && !/^[A-Z][A-Z0-9_]{1,100}$/.test(values.openRouterManagementCredential)) {
    throw new Error('Use a credential name from Total Recall Auth.');
  }
  if (values.cloudroomWorkspace && !validCloudroomWorkspace(values.cloudroomWorkspace)) {
    throw new Error('Set a dedicated Cloudroom workspace ID.');
  }
  await patchPluginRecord(plugin, { configuration: values });
  return values;
}
