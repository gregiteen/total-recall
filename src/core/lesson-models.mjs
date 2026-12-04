import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { globalBrainDirFor } from './brain-registry.mjs';
import { acquireBrainUpdateLock } from './brain-updates.mjs';
import { LESSON_HOLD_MS } from './internal-sessions.mjs';
import { discoverPlugins } from './plugin-loader.mjs';
import { runPluginCommand } from './plugin-runner.mjs';
import { PluginStateStore } from './plugin-state-store.mjs';

// Provider IDs from AI Models and their included-plan adapter IDs in Metaharness.
// Metered providers and automatic targets cannot authorize an exact included-plan call.
const INCLUDED_ADAPTERS = new Map([['anthropic', 'claude'], ['openai', 'codex'], ['agy', 'agy']]);
const PROFILE = 'total-recall/lessons';
const FIRST_RECHECK_MS = 60_000;

export function selectLessonRuntime(config, profile) {
  const configured = new Map((config?.agents || []).map(agent => [agent.name, agent]));
  const branches = [profile.primary, ...(profile.fallbacks || [])].map(({ provider, model, credential }) => {
    const name = INCLUDED_ADAPTERS.get(provider);
    const agent = configured.get(name);
    let excluded;
    if (!name || credential) excluded = 'Target is outside the included-plan provider policy';
    else if (!agent || agent.enabled === false) excluded = 'Adapter is not enabled for background reasoning';
    else if (!model || (agent.model && agent.model !== model)) excluded = 'Target does not match the configured model scope';
    return { provider, model, name, ...(excluded ? { excluded } : { agent: { ...agent, model } }) };
  });
  // Keep diagnostics for locally configured adapters absent from the authorized tree.
  const unprofiled = [...configured.values()].filter(agent => !branches.some(branch => branch.name === agent.name))
    .map(agent => ({ name: agent.name, model: agent.model ?? null,
      reason: agent.enabled === false ? 'Adapter is disabled' : 'Adapter has no approved included-plan profile target' }));
  return { ...config, branches, unprofiled, agents: branches.flatMap(branch => branch.agent ? [branch.agent] : []) };
}

export function deferLessons(message, retryAfterMs = LESSON_HOLD_MS) {
  return Object.assign(new Error(message), { code: 'REASONING_DEFERRED', retryAfterMs });
}

export async function resolveLessonRuntime(config, {
  cwd = globalBrainDirFor(), discover = discoverPlugins, run = runPluginCommand,
} = {}) {
  let owner;
  try { owner = discover(cwd).find(plugin => plugin.id === 'ai-models' && plugin.valid); }
  catch (error) { throw deferLessons(`AI Models discovery failed in the daemon's global scope: ${error.message}`); }
  if (!owner) throw deferLessons("AI Models is unavailable in the daemon's global scope.");
  let result, reply;
  try {
    result = await run(owner, { subcommand: 'profile', args: ['get', '--app', 'total-recall', '--use', 'lessons', '--json'], cwd });
    reply = JSON.parse(result.stdout || result.output);
  } catch (error) {
    const condition = result ? `invalid response (exit ${result.exitCode ?? 'unknown'})` : error.message;
    throw deferLessons(`Could not read the approved AI Models ${PROFILE} profile: ${condition}`);
  }
  if (!result.ok || result.truncated || reply?.ok !== true || reply.profile?.key !== PROFILE ||
      typeof reply.profile.primary?.provider !== 'string' ||
      !Array.isArray(reply.profile.fallbacks) || reply.profile.fallbacks.some(target => typeof target?.provider !== 'string')) {
    const code = typeof reply?.code === 'string' ? `: ${reply.code}` : '';
    throw deferLessons(`AI Models did not return the approved ${PROFILE} profile${code}`);
  }
  return selectLessonRuntime(config, reply.profile);
}

function branchState(brainDir, config, branch) {
  const key = createHash('sha256').update(JSON.stringify([
    branch.provider, branch.name, branch.model, branch.agent.binary, config.maxUsagePercent,
  ])).digest('hex');
  const dir = path.join(brainDir, 'lesson-reviews', 'runtime');
  return { dir, key, store: new PluginStateStore(path.join(dir, key), 'lessons') };
}

/** Recheck each authorized branch only after its own recovery window. */
export async function runLessonBranches(prompt, system, config, {
  attempts, brainDir = globalBrainDirFor(), call, now = Date.now, stateFor = branchState,
}) {
  const retryTimes = [];
  const reasons = [];
  for (const [index, branch] of config.branches.entries()) {
    const identity = { rank: index + 1, provider: branch.provider, harness: branch.name, model: branch.model };
    const record = (status, detail = {}) => {
      attempts.push({ ...identity, at: new Date(now()).toISOString(), status, ...detail });
      if (detail.retryAt) retryTimes.push(Date.parse(detail.retryAt));
      if (detail.reason) reasons.push(`${branch.provider}/${branch.model || 'default'}: ${detail.reason}`);
    };
    if (branch.excluded) {
      record('excluded', { reason: branch.excluded });
      continue;
    }

    const { dir, key, store } = stateFor(brainDir, config, branch);
    const skipHeld = prior => {
      if (!(Date.parse(prior?.retryAt) > now())) return false;
      record('cooldown', { kind: prior.kind, reason: prior.reason, retryAt: prior.retryAt });
      return true;
    };
    if (skipHeld(store.read(null))) continue;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = path.join(dir, `${key}.lock`);
    let fd;
    try { fd = acquireBrainUpdateLock(lock, { waitMs: 0 }); }
    catch (error) {
      if (!error.message.startsWith('Another update (')) throw error;
      record('busy', { reason: 'Another review is checking this branch', retryAt: new Date(now() + FIRST_RECHECK_MS).toISOString() });
      continue;
    }
    try {
      const prior = store.read(null);
      if (skipHeld(prior)) continue;
      let output;
      try {
        output = await call(prompt, system, { ...config, agents: [branch.agent], lessonReview: true });
        if (typeof output !== 'string' || !output.trim()) throw new Error('Metaharness returned an empty response');
      } catch (error) {
        const reportedDelay = Number(error.retryAfterMs);
        const kind = error.failureKind || (error.code === 'REASONING_DEFERRED' ? 'throttled' : 'unavailable');
        const failures = (prior?.failures || 0) + 1;
        const delay = Number.isFinite(reportedDelay) && reportedDelay > 0 ? reportedDelay
          : Math.min(LESSON_HOLD_MS, FIRST_RECHECK_MS * 2 ** Math.min(failures - 1, 5));
        const retryAt = new Date(now() + delay).toISOString();
        const reason = String(error.message || error).slice(0, 1000);
        store.write({ failures, kind, reason, retryAt });
        record('unavailable', { kind, reason, retryAt });
        continue;
      }
      if (prior?.retryAt) store.write(null);
      record(prior?.retryAt ? 'recovered' : 'succeeded', prior?.retryAt ? { previousRetryAt: prior.retryAt } : {});
      return output;
    } finally {
      try { if (fs.statSync(lock).ino === fs.fstatSync(fd).ino) fs.unlinkSync(lock); }
      finally { fs.closeSync(fd); }
    }
  }
  const retryAfterMs = retryTimes.length ? Math.max(1, Math.min(...retryTimes) - now()) : LESSON_HOLD_MS;
  throw deferLessons(`Lesson Review has no available authorized branch. ${reasons.join(' | ')}`, retryAfterMs);
}
