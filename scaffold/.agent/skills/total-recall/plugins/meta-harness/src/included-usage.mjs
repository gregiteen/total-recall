/** Admission for the operator's included-usage policy. No provider generation happens here. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { configDir } from './paths.mjs';
import { agentEnvironment, AGY_PAID_ENV, AGY_PLAN_ARGS, CODEX_PLAN_ARGS, findBinary, isAgyForbiddenModel, OPENROUTER_AGENTS, probeClaudeIncludedTurn, readClaudeMaxOrganization, readClaudeTokenAccount, claudeTokenAccepted, runProcess } from './worker.mjs';
import { activeAgyBucketWalls, activeAuthWalls, activeQuotaWalls, AUTH_WALL_REPROBE_MS, includedBillingReceipts, quotaWallCanRecheck, quotaWallRecheckMs, readReceipts, recordRunReceipt, STORED_QUOTA_MESSAGE } from './learner.mjs';
import { agyModelBucket, parseAgyUsage } from './telemetry.mjs';
import { retryStoreBusyAsync, storeBusy } from './store-busy.mjs';
import { createHarnessStatusStore } from '../capability/harness-plugin-kit.mjs';
import { discoverHarnessProviderManifests } from './harness-providers.mjs';

export const INCLUDED_AGENTS = ['claude', 'codex', 'agy'];
const AGY_PLAN = 'google-personal';
const VERSION = 1;
const DEFAULT = { version: VERSION, enabled: false, claude: null };
const sha256 = key => createHash('sha256').update(key).digest('hex');
const validKeyName = name => typeof name === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(name);
const validModel = model => typeof model === 'string' && /^[\w.-]+\/[\w./:-]+$/.test(model) && model.length <= 180;
const validOpenRouterBinding = (agent, binding) => OPENROUTER_AGENTS.includes(agent) &&
  validKeyName(binding?.keyName) && validModel(binding?.model);

export function allowedOpenRouterBinding(agent, binding) {
  return agent === 'dsh' && validOpenRouterBinding(agent, binding);
}

async function policyStore() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'included-usage.json'), 'meta-harness');
}

export async function readIncludedPolicy(store) {
  store ??= await policyStore();
  const state = store.read(DEFAULT);
  if (state?.version !== VERSION || typeof state.enabled !== 'boolean' ||
      (state.claude !== null && (!/^[a-f0-9]{64}$/.test(state.claude?.fingerprint || '') ||
        typeof state.claude.keyName !== 'string' || typeof state.claude.organization !== 'string' ||
        !Number.isFinite(Date.parse(state.claude.expiresAt)))) ||
      (state.claudePlan !== undefined && (!/^[\w-]{1,100}$/.test(state.claudePlan?.organization || '') ||
        state.claudePlan.usageCreditsEnabled !== false || !Number.isFinite(Date.parse(state.claudePlan.verifiedAt)))) ||
      (state.claudeToken !== undefined && (!validKeyName(state.claudeToken?.keyName) ||
        !/^[a-f0-9]{64}$/.test(state.claudeToken.fingerprint || '') || !Number.isFinite(Date.parse(state.claudeToken.verifiedAt)) ||
        (state.claudeToken.organization != null && !/^[\w-]{1,100}$/.test(state.claudeToken.organization)))) ||
      (state.agy !== undefined && (state.agy?.plan !== AGY_PLAN || !Number.isFinite(Date.parse(state.agy.boundAt)))) ||
      (state.openRouter !== undefined && (!state.openRouter || typeof state.openRouter !== 'object' ||
        Array.isArray(state.openRouter) || !Object.entries(state.openRouter).every(([agent, binding]) => validOpenRouterBinding(agent, binding)))) ||
      (state.disabledHarnesses !== undefined && (!Array.isArray(state.disabledHarnesses) ||
        !state.disabledHarnesses.every(id => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id))))) {
    throw new Error('Included usage policy is invalid; dispatch stopped.');
  }
  return state;
}

function requireOperator() {
  if (process.env.TR_META_HARNESS_RUN) throw new Error('Only the operator may change the included usage policy.');
}

async function resetReportStore() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'operator-usage-resets.json'), 'meta-harness');
}

export async function operatorUsageResets() {
  return (await resetReportStore()).read({});
}

export async function recordOperatorUsageResets(harness, remaining, { now = Date.now() } = {}) {
  requireOperator();
  if (!INCLUDED_AGENTS.includes(harness) || !Number.isSafeInteger(remaining) || remaining < 0) {
    throw new Error('Select an included harness and a nonnegative integer reset count.');
  }
  const store = await resetReportStore();
  const reports = store.read({});
  const report = { remaining, reportedAt: new Date(now).toISOString(), source: 'operator' };
  store.write({ ...reports, [harness]: report });
  return { ok: true, harness, report };
}

export async function enforceIncludedUsage() {
  requireOperator();
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  if (!state.enabled) store.write({ ...state, enabled: true });
  return includedUsageStatus();
}

async function authRuntime() {
  const root = process.env.TR_PACKAGE_ROOT;
  if (!root || !path.isAbsolute(root) ||
      JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name !== 'total-recall-brain') {
    throw new Error('Verified Total Recall Auth runtime required.');
  }
  const { loadPluginModule } = await import(pathToFileURL(path.join(root, 'src/core/plugin-runtime.mjs')).href);
  const { hostSecretsBrainDir } = await loadPluginModule('auth', 'host-secrets-store', { activeRequired: true });
  return { brain: hostSecretsBrainDir(), load: module => loadPluginModule('auth', module, { activeRequired: true }) };
}

export async function authValue(keyName) {
  const { brain, load } = await authRuntime();
  const { getSecret } = await load('secrets-store');
  const result = await getSecret(brain, keyName, { action: 'use', actor: 'meta-harness' });
  return result.found && typeof result.value === 'string' ? result.value : '';
}

async function authKey(keyName) {
  const value = await authValue(keyName);
  if (!/^sk-ant-api[0-9]+-[\w-]+$/.test(value)) {
    throw new Error('The selected Anthropic API key is missing or invalid in Total Recall Auth.');
  }
  return value;
}

/** The Claude subscription token (claude setup-token) stored in Total Recall Auth. Never an API key. */
async function authClaudeToken(keyName) {
  const value = (await authValue(keyName)).trim();
  if (!/^sk-ant-oat[0-9]+-[\w-]+$/.test(value)) {
    throw new Error(`${keyName} in Total Recall Auth is missing or is not a Claude subscription token (create one with claude setup-token).`);
  }
  return value;
}

async function verifyOpenRouterKey(keyName) {
  const { brain, load } = await authRuntime();
  const { syncSecretAccount } = await load('provider-account-sync');
  const result = await syncSecretAccount(brain, keyName);
  return result.provider === 'openrouter' && result.key_valid === true && result.tracking_status === 'ok';
}

/** OpenRouter opt-in is per harness and per destination, with no subscription fallback. */
export async function bindOpenRouter(agent, keyName, model, { verify = verifyOpenRouterKey } = {}) {
  requireOperator();
  const binding = { keyName, model };
  if (!allowedOpenRouterBinding(agent, binding)) throw new Error('OpenRouter requires DSH, an operator-selected model and a Total Recall Auth key.');
  if (!(await verify(keyName))) throw new Error('Total Recall Auth could not verify this OpenRouter key.');
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  store.write({ ...state, enabled: true, openRouter: { ...state.openRouter, [agent]: binding } });
  return { ok: true, agent, ...binding };
}

export async function openRouterAdmission(agent, policy, { readKey = authValue } = {}) {
  const binding = policy.openRouter?.[agent];
  if (!allowedOpenRouterBinding(agent, binding)) return { ok: false, failureKind: 'billing-policy', error: 'OpenRouter requires an operator-configured DSH model binding.' };
  const key = await readKey(binding.keyName);
  if (!/^sk-or-v1-[\w-]+$/.test(key)) return { ok: false, failureKind: 'auth', error: 'The approved OpenRouter key is unavailable in Total Recall Auth.' };
  return { ok: true, openRouter: { key, keyName: binding.keyName, model: binding.model } };
}

/** Bind the operator's Console observation to the actual secret without recording its value or hint. */
export async function bindClaudeIncludedKey(evidence, { readKey = authKey, now = Date.now() } = {}) {
  requireOperator();
  const { keyName, organization, keyHint, expiresAt, creditSource, autoReload, paymentMethod, invoiced, paidBalanceCents } = evidence || {};
  const expiry = Date.parse(expiresAt);
  const hint = typeof keyHint === 'string' && /^(sk-ant-api[0-9]+-[\w-]{2,20})(?:\.{3}|…)([\w-]{4,12})$/.exec(keyHint);
  if (!/^[A-Z][A-Z0-9_]{1,100}$/.test(keyName || '') || !/^[\w-]{1,100}$/.test(organization || '') ||
      !hint || !Number.isFinite(expiry) || expiry <= now || expiry > now + 35 * 86400000 ||
      creditSource !== 'claude-max' || autoReload !== false || paymentMethod !== false || invoiced !== false || paidBalanceCents !== 0) {
    throw new Error('Binding requires verified Max credit expiry, Console key hint, and a prepaid organization with no paid balance, auto-reload, or payment method.');
  }
  const key = await readKey(keyName);
  if (!key.startsWith(hint[1]) || !key.endsWith(hint[2])) throw new Error('The Console key hint does not match the selected Total Recall Auth key.');
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  store.write({ ...state, enabled: true, claude: { keyName, organization, expiresAt: new Date(expiry).toISOString(),
    verifiedAt: new Date(now).toISOString(), fingerprint: sha256(key) } });
  await clearAuthWallReceipt('claude');
  return includedUsageStatus();
}

export const claudeProofCurrent = (policy, now = Date.now()) => Date.parse(policy.claude?.expiresAt) > now;
export const claudeTokenCurrent = policy => Boolean(policy?.claudeToken?.fingerprint);
export const readClaudeToken = keyName => authClaudeToken(keyName).catch(() => null);

function policyAuthClearedAt(agent, policy) {
  if (!policy) return 0;
  if (agent === 'claude') {
    const times = [policy.claudeToken?.verifiedAt, policy.claudePlan?.verifiedAt, policy.claude?.verifiedAt]
      .map(ts => Date.parse(ts || ''))
      .filter(Number.isFinite);
    return times.length ? Math.max(...times) : 0;
  }
  if (agent === 'agy') {
    const at = Date.parse(policy.agy?.boundAt || '');
    return Number.isFinite(at) ? at : 0;
  }
  return 0;
}

/** Durable auth/subscription-failure walls, cleared by a later success receipt or operator re-bind. */
export function activeIncludedAuthWalls(entries = [], policy = null) {
  const walls = activeAuthWalls(entries);
  const active = {};
  for (const [harness, wall] of Object.entries(walls)) {
    const observedMs = Date.parse(wall.observedAt || '');
    const clearedMs = policyAuthClearedAt(harness, policy);
    if (clearedMs > (Number.isFinite(observedMs) ? observedMs : 0)) continue;
    active[harness] = wall;
  }
  return active;
}

async function clearAuthWallReceipt(harness, { receipts = readReceipts, record = recordRunReceipt } = {}) {
  try {
    const current = activeAuthWalls(includedBillingReceipts(await receipts()))[harness];
    if (!current) return;
    await record({
      harness, role: 'AuthBind', task: `Operator re-bound ${harness} included credential`,
      success: true, billingMode: 'included',
    });
  } catch { /* policy verifiedAt/boundAt already clears the wall */ }
}

/**
 * Bind Claude to the subscription token in Total Recall Auth (use the auth
 * plugin). Claude must accept it as a first-party login, never an API key. Only its fingerprint is kept,
 * so a replaced token must be bound again before it is used.
 */
export async function bindClaudeToken({ keyName = 'CLAUDE_CODE_OAUTH_TOKEN' } = {}, { readKey = authClaudeToken, readAccount = readClaudeTokenAccount } = {}) {
  requireOperator();
  if (!validKeyName(keyName)) throw new Error('Name the Total Recall Auth key that holds the Claude token.');
  const token = await readKey(keyName);
  const account = await readAccount(token);
  if (!claudeTokenAccepted(account)) {
    throw new Error(`Claude did not accept ${keyName} as a subscription login${account?.authMethod ? ` (it reported ${account.authMethod})` : ''}.`);
  }
  if (account.subscriptionType && account.subscriptionType !== 'max') throw new Error(`${keyName} belongs to a ${account.subscriptionType} plan, not Max.`);
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  const organization = /^[\w-]{1,100}$/.test(account.orgId || '') ? account.orgId : null;
  store.write({ ...state, enabled: true, claudeToken: { keyName, organization, verifiedAt: new Date().toISOString(), fingerprint: sha256(token) } });
  await clearAuthWallReceipt('claude');
  return includedUsageStatus();
}

/** Bind the observed account setting to this host's native Claude Max login. */
export async function bindClaudeMaxPlan(evidence, { readOrganization = readClaudeMaxOrganization } = {}) {
  requireOperator();
  const { organization, usageCreditsEnabled } = evidence || {};
  if (!/^[\w-]{1,100}$/.test(organization || '') || usageCreditsEnabled !== false) {
    throw new Error('Confirm Usage credits are off in the signed-in Max account before binding it.');
  }
  if (organization !== await readOrganization(process.cwd())) {
    throw new Error('The native Claude Max login does not match the verified organization.');
  }
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  store.write({ ...state, enabled: true, claudePlan: { organization, usageCreditsEnabled, verifiedAt: new Date().toISOString() } });
  await clearAuthWallReceipt('claude');
  return includedUsageStatus();
}

/**
 * Why Antigravity's saved CLI settings would bill something other than the signed-in personal Google plan.
 * Keys from the official CLI reference ("Configuration keys (settings.json)", read 2026-12-01): an empty
 * modelProvider uses the plan and "gemini" bills GEMINI_API_KEY; useG1Credits spends paid AI credits after
 * the plan's quota; gcp is saved by the Google Cloud project sign-in. No file means every default.
 */
export function agyPlanProblems({ home = process.env.HOME || os.homedir(), read = file => fs.readFileSync(file, 'utf8') } = {}) {
  let settings;
  try { settings = JSON.parse(read(path.join(home, '.gemini', 'antigravity-cli', 'settings.json'))); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    return ['Antigravity settings.json cannot be read, so its billing route is unknown.'];
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return ['Antigravity settings.json is not a settings object, so its billing route is unknown.'];
  const problems = [];
  if (settings.modelProvider) problems.push(`Antigravity is set to the "${String(settings.modelProvider).slice(0, 40)}" model provider, which bills an API key; clear modelProvider to use the Google plan.`);
  if (settings.useG1Credits === true) problems.push('Antigravity is set to spend paid AI credits after the plan quota (useG1Credits); turn it off.');
  if (settings.gcp && typeof settings.gcp === 'object' && Object.keys(settings.gcp).length) problems.push('Antigravity is signed in through a Google Cloud project, which is billed per use; sign in with the personal Google account.');
  return problems;
}

/**
 * Let Antigravity run on the operator's personal Google plan. The CLI has no account read that sends no
 * model request, so the plan tier is not verified here: the operator states it by binding, and every run
 * is launched so it can use that sign-in and nothing that bills.
 */
export async function bindAgyPlan({ problems = agyPlanProblems, find = findBinary, now = Date.now() } = {}) {
  requireOperator();
  if (!find('agy', process.env)) throw new Error('Antigravity (agy) is not installed on this node.');
  const found = problems();
  if (found.length) throw new Error(found.join(' '));
  const store = await policyStore();
  const state = await readIncludedPolicy(store);
  store.write({ ...state, enabled: true, agy: { plan: AGY_PLAN, boundAt: new Date(now).toISOString() } });
  await clearAuthWallReceipt('agy');
  return includedUsageStatus();
}

/** Clear stale Claude subscription/plan/token bindings and optionally disable Claude routing. */
export async function unbindClaude({ disable = true, store } = {}) {
  requireOperator();
  store ??= await policyStore();
  const state = await readIncludedPolicy(store);
  const next = { ...state, claude: null };
  delete next.claudePlan;
  delete next.claudeToken;
  if (disable) {
    next.disabledHarnesses = [...new Set([...(state.disabledHarnesses || []), 'claude'])].sort();
  }
  store.write(next);
  return includedUsageStatus();
}

/** Enable or disable a harness for Metaharness routing and admission (persisted in both policy and harness plugin state). */
export async function setHarnessEnabled(harness, enabled, { store, stateDir } = {}) {
  requireOperator();
  const id = String(harness || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
    throw new Error('Specify a valid lowercase harness ID (e.g. agy, codex, claude, dsh).');
  }
  store ??= await policyStore();
  const state = await readIncludedPolicy(store);
  const current = new Set(state.disabledHarnesses || []);
  if (enabled) current.delete(id);
  else current.add(id);
  const disabledHarnesses = [...current].sort();
  const next = { ...state, disabledHarnesses };
  store.write(next);
  try {
    createHarnessStatusStore(id, stateDir ? { stateDir } : {}).write({ enabled: Boolean(enabled) });
  } catch { /* plugin status sync is best-effort when running in synthetic memory stores */ }
  return { ok: true, harness: id, enabled: Boolean(enabled), disabledHarnesses };
}

/** List known harnesses with their operator enable/disable state, plugin installation status, and subscription bindings. */
export async function listHarnessStates({ store } = {}) {
  store ??= await policyStore();
  const policy = await readIncludedPolicy(store);
  const disabled = new Set(policy.disabledHarnesses || []);
  const plugins = new Map(discoverHarnessProviderManifests().map(m => [m.id, m]));
  const ids = [...new Set([...INCLUDED_AGENTS, ...Object.keys(policy.openRouter || {}), ...plugins.keys(), ...disabled])].sort();
  const harnesses = ids.map(id => {
    const plugin = plugins.get(id) || null;
    return {
      id,
      enabled: !disabled.has(id),
      disabledByOperator: disabled.has(id),
      included: INCLUDED_AGENTS.includes(id),
      pluginInstalled: Boolean(plugin),
      pluginVersion: plugin?.version ?? null,
      bound: id === 'agy' ? Boolean(policy.agy)
        : id === 'claude' ? Boolean(claudeTokenCurrent(policy) || policy.claudePlan || claudeProofCurrent(policy))
        : id === 'codex' ? true
        : Boolean(policy.openRouter?.[id]),
      plan: id === 'agy' ? (policy.agy?.plan ?? null)
        : id === 'claude' ? (policy.claudePlan ? 'max' : policy.claudeToken ? 'token' : policy.claude ? 'grant' : null)
        : id === 'codex' ? 'chatgpt'
        : policy.openRouter?.[id] ? 'openrouter' : null,
    };
  });
  return { ok: true, policyEnabled: policy.enabled, disabledHarnesses: [...disabled].sort(), harnesses };
}

export async function includedUsageStatus({ probe = false, cwd = process.cwd(), codex = readCodexAllowance,
  agy = readAgyAllowance, claude = readClaudeAllowance, receipts = readReceipts, record = recordRunReceipt,
  now = Date.now(), probeStore } = {}) {
  const policy = await readIncludedPolicy();
  const claudeInfo = policy.claude ? { organization: policy.claude.organization, verifiedAt: policy.claude.verifiedAt,
    expiresAt: policy.claude.expiresAt, current: claudeProofCurrent(policy, now) } : null;
  const claudeToken = policy.claudeToken ? { keyName: policy.claudeToken.keyName, organization: policy.claudeToken.organization,
    verifiedAt: policy.claudeToken.verifiedAt } : null;
  let probed = {};
  if (probe) {
    const codexResult = await codex(cwd);
    const agyResult = policy.agy ? await agy(cwd) : null;
    const preloaded = { codex: codexResult, ...(agyResult ? { agy: agyResult } : {}) };
    const wallReprobe = await reprobeQuotaWalls({ cwd, force: true, now, policy, receipts, record, codex, agy, claude, preloaded, probeStore });
    for (const [harness, res] of [['codex', codexResult], ['agy', agyResult]]) {
      if (res && !res.ok && res.failureKind === 'auth' && !wallReprobe.probed[harness]) {
        try {
          await record({
            harness, role: 'AuthProbe', task: 'Included usage probe',
            success: false, failureKind: 'auth', billingMode: 'included',
            error: res.error || `${harness} authentication or subscription access failed.`,
          });
        } catch { /* probe result is still returned */ }
      }
    }
    probed = {
      codex: codexResult,
      ...(agyResult ? { agyProbe: agyResult } : {}),
      ...(wallReprobe.probed.claude ? { claudeProbe: wallReprobe.probed.claude } : {}),
      wallReprobe,
    };
  }
  return { ok: true, policyVersion: VERSION, enabled: policy.enabled, claude: claudeInfo, claudePlan: policy.claudePlan ?? null, claudeToken,
    openRouter: allowedOpenRouterBinding('dsh', policy.openRouter?.dsh) ? { dsh: policy.openRouter.dsh } : {}, agy: policy.agy ?? null,
    disabledHarnesses: policy.disabledHarnesses ?? [],
    ...probed };
}

/** Use only the documented account reads on stdio. No turn/start is sent. */
export function queryCodexAccount(cwd, { env = process.env, timeoutMs = 10000 } = {}) {
  const binary = findBinary('codex', env);
  if (!binary) throw new Error('Codex CLI is unavailable.');
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...CODEX_PLAN_ARGS, 'app-server', '--listen', 'stdio://'], {
      cwd, env: agentEnvironment(env), stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let account, limits, size = 0, outcome;
    const send = message => child.stdin.write(JSON.stringify(message) + '\n');
    const fail = error => {
      outcome ||= { error };
      child.kill('SIGTERM');
    };
    const timer = setTimeout(() => { outcome ||= { error: 'Codex account read timed out.' }; child.kill('SIGKILL'); }, timeoutMs);
    const closed = () => {
      clearTimeout(timer);
      lines.close();
      if (outcome?.result) resolve(outcome.result);
      else reject(new Error(outcome?.error || 'Codex account read ended without a complete result.'));
    };
    child.once('error', () => { outcome = { error: 'Could not start Codex account read.' }; });
    child.once('close', closed);
    child.stdin.on('error', () => fail('Codex account read input closed.'));
    child.stdout.on('data', chunk => { size += chunk.length; if (size > 256 * 1024) fail('Codex account response exceeded its bound.'); });
    lines.on('line', line => {
      if (outcome) return;
      let frame;
      try { frame = JSON.parse(line); } catch { fail('Codex returned invalid account data.'); return; }
      if (![1, 2, 3].includes(frame?.id)) return;
      if (!frame.result || frame.error) { fail('Codex could not read the signed-in account or its limits.'); return; }
      if (frame.id === 1) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
        send({ id: 3, method: 'account/rateLimits/read' });
      } else if (frame.id === 2) account = frame.result;
      else limits = frame.result;
      if (account && limits) {
        outcome = { result: { account, limits } };
        child.stdin.end();
        child.kill('SIGTERM');
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'meta_harness', title: 'Metaharness', version: '1' } } });
  });
}

export function evaluateCodexAllowance({ account, limits }, now = Date.now()) {
  const plan = account?.account?.planType;
  if (account?.account?.type !== 'chatgpt' || !/^(plus|pro|prolite|go|free)(?:[_-]\w+)?$/i.test(plan || '')) {
    return { ok: false, failureKind: 'auth', error: 'Codex requires a verified personal ChatGPT plan with included limits.' };
  }
  const rate = limits?.rateLimits;
  const buckets = [rate, ...Object.values(limits?.rateLimitsByLimitId || {})].filter(Boolean);
  const windows = [rate?.primary, rate?.secondary].filter(Boolean);
  if (!windows.length || windows.some(window => typeof window.usedPercent !== 'number')) {
    return { ok: false, plan, failureKind: 'billing-policy', error: 'Codex did not report current included usage.' };
  }
  const credits = buckets.map(bucket => bucket.credits).filter(Boolean);
  if (!credits.length || credits.some(c => c.hasCredits !== false || c.unlimited !== false ||
      (c.balance != null && !/^0(?:\.0+)?$/.test(String(c.balance))))) {
    return { ok: false, plan, failureKind: 'billing-policy', error: 'Codex did not confirm that paid credits are unavailable.' };
  }
  const full = windows.filter(window => window.usedPercent >= 100);
  const observedAt = new Date(now).toISOString();
  const observedWindows = windows.map(window => ({
    usedPercent: window.usedPercent, windowMinutes: window.windowDurationMins ?? null,
    resetsAt: Number.isFinite(window.resetsAt) ? new Date(window.resetsAt * 1000).toISOString() : null,
  }));
  const usagePercent = Math.max(...windows.map(window => window.usedPercent));
  if (full.length) {
    const resets = full.map(window => window.resetsAt * 1000);
    return { ok: false, plan, usagePercent, observedAt, windows: observedWindows, failureKind: 'quota', error: 'Codex has reached an included usage limit.',
      resetsAt: resets.every(reset => Number.isFinite(reset) && reset > now) ? new Date(Math.max(...resets)).toISOString() : null };
  }
  return { ok: true, plan, usagePercent, observedAt, windows: observedWindows };
}

export async function readCodexAllowance(cwd, { query = queryCodexAccount } = {}) {
  let report;
  try { report = await query(cwd); }
  catch (error) { return { ok: false, failureKind: 'admission-unavailable', error: error.message }; }
  return evaluateCodexAllowance(report || {});
}

/** Zero-token Antigravity quota read using personal-plan settings and no paid API env. */
export async function queryAgyUsage(cwd, { env = process.env, probe = runProcess, timeoutMs = 90000 } = {}) {
  const binary = findBinary('agy', env);
  if (!binary) throw new Error('Antigravity CLI is unavailable.');
  if (probe === runProcess && env.TR_META_HARNESS_TEST_MODE === '1') {
    throw new Error('Antigravity live usage probe is skipped in test mode.');
  }
  const home = env.HOME || os.homedir();
  if (probe === runProcess && home && !fs.existsSync(path.join(home, '.gemini'))) {
    throw new Error('Antigravity is not configured in this home directory.');
  }
  const cleanEnv = agentEnvironment(env);
  for (const key of AGY_PAID_ENV) delete cleanEnv[key];
  const result = await probe(binary, [...AGY_PLAN_ARGS, 'usage', '--json'], { cwd, env: cleanEnv, timeoutMs });
  if (result.reason || result.exitCode !== 0) {
    const detail = [result.stderr, result.stdout, result.reason].filter(Boolean).join(' ').trim();
    throw new Error(detail.slice(0, 300) || `Antigravity usage read exited ${result.exitCode}.`);
  }
  try { return JSON.parse(String(result.stdout || '').trim()); }
  catch { throw new Error('Antigravity returned invalid usage JSON.'); }
}

export function evaluateAgyAllowance(report, now = Date.now(), { model } = {}) {
  if (model && isAgyForbiddenModel(model)) {
    return { ok: false, failureKind: 'model', error: `Antigravity (agy) only admits Gemini models; ${model} is not permitted on agy.` };
  }
  const groups = report?.command?.data?.groups;
  if (report?.status !== 'SUCCESS' || !Array.isArray(groups) || !groups.length) {
    return { ok: false, failureKind: 'admission-unavailable', error: 'Antigravity did not report current quota groups.' };
  }
  const observedAt = new Date(now).toISOString();
  const parsedGroups = groups.map(group => {
    const buckets = (Array.isArray(group?.buckets) ? group.buckets : [])
      .filter(bucket => typeof bucket?.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction))
      .map(bucket => {
        const remainingFraction = Math.max(0, Math.min(1, bucket.remaining_fraction));
        const usedPercent = Math.round((1 - remainingFraction) * 100);
        const resetMs = Date.parse(bucket.reset_time || '');
        return {
          id: bucket.id || null,
          window: bucket.window || null,
          remainingFraction,
          usedPercent,
          resetsAt: Number.isFinite(resetMs) && resetMs > 0 ? new Date(resetMs).toISOString() : null,
        };
      });
    return {
      name: group?.name || null,
      available: buckets.length > 0 && buckets.every(bucket => bucket.remainingFraction > 0),
      buckets,
    };
  });
  const allBuckets = parsedGroups.flatMap(group => group.buckets);
  if (!allBuckets.length) {
    return { ok: false, failureKind: 'admission-unavailable', error: 'Antigravity reported no quota buckets.' };
  }
  const parsedBuckets = parseAgyUsage(report, { now })?.buckets || {};
  const availableBucketKeys = Object.values(parsedBuckets).filter(b => !b.exhausted).map(b => b.key);
  const exhaustedBucketKeys = Object.values(parsedBuckets).filter(b => b.exhausted).map(b => b.key);
  // Antigravity only admits Gemini models; claudeGpt exhaustion must never hold or stop agy.
  if (parsedBuckets.gemini) {
    const target = parsedBuckets.gemini;
    if (target.exhausted) {
      const targetResets = [
        ...(target.fiveHourRemainingPercent === 0 && target.fiveHourResetsAt ? [Date.parse(target.fiveHourResetsAt)] : []),
        ...(target.weeklyRemainingPercent === 0 && target.weeklyResetsAt ? [Date.parse(target.weeklyResetsAt)] : []),
      ].filter(ms => Number.isFinite(ms) && ms > now);
      const resetsAt = targetResets.length ? new Date(Math.min(...targetResets)).toISOString() : (target.resetsAt || null);
      return {
        ok: false,
        plan: AGY_PLAN,
        usagePercent: 100,
        observedAt,
        groups: parsedGroups,
        buckets: parsedBuckets,
        bucket: 'gemini',
        availableBuckets: availableBucketKeys,
        exhaustedBuckets: exhaustedBucketKeys,
        failureKind: 'quota',
        error: `Antigravity ${target.label} quota is exhausted${resetsAt ? ` until ${resetsAt}` : ''}.`,
        resetsAt,
      };
    }
    const usagePercent = Math.max(target.fiveHourUsedPercent ?? 0, target.weeklyUsedPercent ?? 0);
    return {
      ok: true,
      plan: AGY_PLAN,
      usagePercent,
      observedAt,
      groups: parsedGroups,
      buckets: parsedBuckets,
      bucket: 'gemini',
      availableBuckets: availableBucketKeys,
      exhaustedBuckets: exhaustedBucketKeys,
    };
  }
  const availableGroups = parsedGroups.filter(group => group.available);
  if (availableGroups.length) {
    const usagePercent = Math.max(...availableGroups.flatMap(group => group.buckets.map(bucket => bucket.usedPercent)));
    return {
      ok: true,
      plan: AGY_PLAN,
      usagePercent,
      observedAt,
      groups: parsedGroups,
      buckets: parsedBuckets,
      availableBuckets: availableBucketKeys,
      exhaustedBuckets: exhaustedBucketKeys,
    };
  }
  const exhaustedResets = allBuckets
    .filter(bucket => bucket.remainingFraction <= 0 && bucket.resetsAt && Date.parse(bucket.resetsAt) > now)
    .map(bucket => Date.parse(bucket.resetsAt));
  return {
    ok: false,
    plan: AGY_PLAN,
    usagePercent: 100,
    observedAt,
    groups: parsedGroups,
    buckets: parsedBuckets,
    availableBuckets: availableBucketKeys,
    exhaustedBuckets: exhaustedBucketKeys,
    failureKind: 'quota',
    error: 'Antigravity has reached an included usage limit.',
    resetsAt: exhaustedResets.length ? new Date(Math.min(...exhaustedResets)).toISOString() : null,
  };
}

export async function readAgyAllowance(cwd, { query = queryAgyUsage, problems = agyPlanProblems, now = Date.now(), model } = {}) {
  const found = problems();
  if (found.length) return { ok: false, failureKind: 'billing-policy', error: found[0] };
  let report;
  try { report = await query(cwd); }
  catch (error) { return { ok: false, failureKind: 'admission-unavailable', error: error.message }; }
  return evaluateAgyAllowance(report || {}, now, { model });
}

export async function readClaudeAllowance(cwd, policy, { readKey = authKey, readToken = authClaudeToken,
  probe = probeClaudeIncludedTurn, retry } = {}) {
  let admission;
  if (claudeTokenCurrent(policy)) {
    try {
      const token = await retryStoreBusyAsync(() => readToken(policy.claudeToken.keyName), retry);
      if (sha256(token) !== policy.claudeToken.fingerprint) {
        return { ok: false, failureKind: 'auth', error: `${policy.claudeToken.keyName} changed in Total Recall Auth; bind it again with included-bind-claude-token.` };
      }
      admission = { claudeToken: token };
    } catch (error) {
      return { ok: false, failureKind: admissionFailure(error), error: error.message };
    }
  } else if (policy.claudePlan) {
    admission = { claudePlan: policy.claudePlan.organization };
  } else if (claudeProofCurrent(policy)) {
    try {
      const key = await retryStoreBusyAsync(() => readKey(policy.claude.keyName), retry);
      if (sha256(key) !== policy.claude.fingerprint) {
        return { ok: false, failureKind: 'auth', error: 'The Claude key changed; verify the new key against the Max grant.' };
      }
      admission = { key };
    } catch (error) {
      return { ok: false, failureKind: admissionFailure(error), error: error.message };
    }
  } else {
    return { ok: false, failureKind: 'billing-policy', error: 'Store a Claude subscription token (claude setup-token) in Total Recall Auth and bind it with included-bind-claude-token.' };
  }
  return probe({ cwd, admission });
}

async function probeStateStore() {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  return new PluginStateStore(path.join(configDir(), 'quota-probe-state.json'), 'meta-harness');
}

/**
 * Periodically re-probe quota-walled included harnesses (agy, claude, codex) so subscription upgrades
 * or quota renewals clear stale walls automatically without manual learn --void.
 */
export async function reprobeQuotaWalls({ cwd = process.cwd(), force = false, now = Date.now(), policy,
  receipts = readReceipts, record = recordRunReceipt, codex = readCodexAllowance, agy = readAgyAllowance,
  claude = readClaudeAllowance, preloaded = {}, probeStore } = {}) {
  policy ??= await readIncludedPolicy();
  if (!policy.enabled) return { ok: true, probed: {}, cleared: [], stillWalled: [] };
  const billingReceipts = includedBillingReceipts(await receipts());
  const walls = activeQuotaWalls(billingReceipts, now);
  const authWalls = activeIncludedAuthWalls(billingReceipts, policy);
  const walledHarnesses = INCLUDED_AGENTS.filter(harness => Boolean(walls[harness] || authWalls[harness]));
  if (!walledHarnesses.length) return { ok: true, probed: {}, cleared: [], stillWalled: [] };
  const stateStore = probeStore ?? await probeStateStore();
  const state = stateStore.read({});
  const nextState = { ...state };
  let stateChanged = false;
  const probed = {};
  const cleared = [];
  const stillWalled = [];

  for (const harness of walledHarnesses) {
    const wall = walls[harness];
    const authWall = authWalls[harness];
    const lastAttempt = Date.parse(state[harness]?.attemptedAt) || 0;
    const quotaCooling = wall && Math.max(Date.parse(wall.observedAt) || 0, lastAttempt) > now - quotaWallRecheckMs(harness, wall);
    const authCooling = authWall && Math.max(Date.parse(authWall.observedAt) || 0, lastAttempt) > now - AUTH_WALL_REPROBE_MS;
    if (!force && (quotaCooling || authCooling)) {
      const source = authCooling ? authWall : wall;
      probed[harness] = { skipped: true, reason: 'within-recheck-window', until: source.until, observedAt: source.observedAt };
      continue;
    }
    if (harness === 'agy' && !policy.agy) {
      probed[harness] = { skipped: true, reason: 'unbound' };
      continue;
    }
    if (harness === 'claude' && !claudeTokenCurrent(policy) && !policy.claudePlan && !claudeProofCurrent(policy, now)) {
      probed[harness] = { skipped: true, reason: 'unbound' };
      continue;
    }
    let check;
    if (preloaded[harness]) check = preloaded[harness];
    else if (harness === 'codex') check = await codex(cwd);
    else if (harness === 'agy') check = await agy(cwd);
    else check = await claude(cwd, policy);

    nextState[harness] = { attemptedAt: new Date(now).toISOString(), ok: check.ok === true, failureKind: check.failureKind || null };
    stateChanged = true;

    if (check.ok) {
      await record({
        harness, role: 'QuotaProbe', task: 'Periodic quota wall recovery probe',
        success: true, billingMode: 'included',
      });
      cleared.push(harness);
      probed[harness] = { ...check, cleared: true };
    } else if (check.failureKind === 'quota') {
      await record({
        harness, role: 'QuotaProbe', task: 'Periodic quota wall recovery probe',
        success: false, failureKind: 'quota', billingMode: 'included',
        error: check.error || 'Harness is still at its included usage limit.',
        resetsAt: check.resetsAt || (wall?.resetReported ? wall.until : null),
      });
      stillWalled.push(harness);
      probed[harness] = { ...check, cleared: false };
    } else if (check.failureKind === 'auth') {
      await record({
        harness, role: 'AuthProbe', task: 'Included auth/subscription recovery probe',
        success: false, failureKind: 'auth', billingMode: 'included',
        error: check.error || `${harness} authentication or subscription access failed.`,
      });
      stillWalled.push(harness);
      probed[harness] = { ...check, cleared: false };
    } else {
      probed[harness] = { ...check, cleared: false };
    }
  }
  if (stateChanged) {
    try { stateStore.write(nextState); } catch { /* cooldown state is best-effort */ }
  }
  return { ok: true, probed, cleared, stillWalled };
}

/** A busy state guard says nothing about the credential, so it is never an authentication failure. */
const admissionFailure = error => (storeBusy(error) ? 'admission-unavailable' : 'auth');

export async function includedAdmission(agent, cwd, policy, { readKey = authKey, readToken = authClaudeToken, codex = readCodexAllowance,
  agyAllowance = readAgyAllowance, receipts = readReceipts, agy = agyPlanProblems, model, retry } = {}) {
  if (Array.isArray(policy?.disabledHarnesses) && policy.disabledHarnesses.includes(agent)) {
    return { ok: false, failureKind: 'disabled', error: `Harness "${agent}" is disabled by operator. Enable it with: total-recall meta-harness harness enable ${agent}` };
  }
  if (!INCLUDED_AGENTS.includes(agent)) return { ok: false, failureKind: 'billing-policy', error: 'This harness is outside the included usage policy.' };
  if (agent === 'agy' && !policy.agy) {
    return { ok: false, failureKind: 'billing-policy', error: 'Antigravity is not bound to a Google plan on this node; the operator binds it with: total-recall meta-harness included-bind-agy' };
  }
  if (agent === 'claude' && !claudeTokenCurrent(policy) && !policy.claudePlan && !claudeProofCurrent(policy)) {
    return { ok: false, failureKind: 'billing-policy', error: 'Store a Claude subscription token (claude setup-token) in Total Recall Auth and bind it with included-bind-claude-token.' };
  }
  if (agent === 'agy' && model && isAgyForbiddenModel(model)) {
    return { ok: false, failureKind: 'model', error: `Antigravity (agy) only admits Gemini models; ${model} is not permitted on agy.` };
  }
  const billingReceipts = includedBillingReceipts(await receipts());
  const authWall = activeIncludedAuthWalls(billingReceipts, policy)[agent];
  if (authWall) {
    return { ok: false, failureKind: 'auth', error: authWall.message, fromWall: true, observedAt: authWall.observedAt };
  }
  const wall = activeQuotaWalls(billingReceipts)[agent];
  if (wall && !quotaWallCanRecheck(agent, wall)) {
    return { ok: false, failureKind: 'quota', error: STORED_QUOTA_MESSAGE, fromWall: true, resetsAt: wall.resetReported ? wall.until : null };
  }
  if (agent === 'codex') return codex(cwd);
  if (agent === 'agy') {
    // Checked on every run: the saved settings can change after the binding.
    const problems = agy();
    if (problems.length) return { ok: false, failureKind: 'billing-policy', error: problems[0] };
    const geminiWall = activeAgyBucketWalls(billingReceipts).gemini || null;
    if (geminiWall && !quotaWallCanRecheck('agy', geminiWall)) {
      return {
        ok: false, failureKind: 'quota', bucket: 'gemini',
        error: STORED_QUOTA_MESSAGE, fromWall: true,
        resetsAt: geminiWall.resetReported ? geminiWall.until : null,
      };
    }
    const bucketKey = model ? agyModelBucket(model) : null;
    if ((wall || geminiWall || bucketKey === 'gemini') && agyAllowance) {
      const check = await agyAllowance(cwd, { model });
      if (!check.ok) {
        if (check.failureKind === 'quota' || check.failureKind === 'billing-policy' || check.failureKind === 'auth' || wall || geminiWall) return check;
      } else if (check.buckets) {
        return { ok: true, agy: { plan: policy.agy.plan }, buckets: check.buckets, usagePercent: check.usagePercent, observedAt: check.observedAt };
      }
    }
    return { ok: true, agy: { plan: policy.agy.plan } };
  }
  // The token in Total Recall Auth comes first: it works on every node without a per-machine login.
  if (claudeTokenCurrent(policy)) {
    try {
      const token = await retryStoreBusyAsync(() => readToken(policy.claudeToken.keyName), retry);
      if (sha256(token) !== policy.claudeToken.fingerprint) throw new Error(`${policy.claudeToken.keyName} changed in Total Recall Auth; bind it again with included-bind-claude-token.`);
      return { ok: true, claudeToken: token };
    } catch (error) {
      return { ok: false, failureKind: admissionFailure(error), error: error.message };
    }
  }
  if (policy.claudePlan) return { ok: true, claudePlan: policy.claudePlan.organization };
  try {
    const key = await retryStoreBusyAsync(() => readKey(policy.claude.keyName), retry);
    if (sha256(key) !== policy.claude.fingerprint) throw new Error('The Claude key changed; verify the new key against the Max grant.');
    return { ok: true, key };
  } catch (error) {
    return { ok: false, failureKind: admissionFailure(error), error: error.message };
  }
}
