import { hostCore } from './host.mjs';

const [{ getPlugin }, { runPluginCommand }, { loadPluginModule }, { pluginExecutionEnabled }] = await Promise.all([
  hostCore('plugin-loader'), hostCore('plugin-runner'), hostCore('plugin-runtime'), hostCore('plugin-state'),
]);

// Project Manager submits one orchestration brief and reads it back. It never routes,
// dispatches, resumes or forks a worker: the orchestrator owns worker selection.
export const SANCTIONED_SUBCOMMANDS = Object.freeze(['orchestrate', 'watch']);
const TRACKING_TITLE = /^Project Manager [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function parseReply(reply) {
  for (const line of (reply.stdout ?? reply.output ?? '').trim().split('\n').reverse()) {
    try { return JSON.parse(line); } catch { /* progress can precede the result */ }
  }
  throw new Error((reply.stderr || 'Metaharness returned no structured result').trim());
}

function waitingOnOperator(progress) {
  return Object.values(progress.waiting ?? {}).flat().some(value => value && typeof value === 'object');
}

function parentOutcome(parent, progress) {
  if (parent.status === 'completed') return { state: 'finished' };
  if (parent.status === 'cancelled') return { state: 'cancelled', reason: 'Metaharness cancelled the parent.' };
  if (parent.status === 'failed') return { state: 'failed', reason: parent.lastError || 'Metaharness could not complete the parent.' };
  if (parent.status === 'running' && !waitingOnOperator(progress)) return { state: 'running' };
  return { state: 'waiting', reason: parent.lastError || (parent.needsReview
    ? 'Metaharness is waiting for review.' : 'Metaharness is waiting for recovery or operator input.') };
}

function hasOutstandingWork(result) {
  return result.queued || result.needsReview || result.needsLanding || result.recoverable || ['quota', 'lost'].includes(result.failureKind);
}

/**
 * Normalize the orchestrator's terminal record into the evidence the closure
 * checklist reads. The durable parent carries the same subtask results as the
 * immediate reply, so both paths produce the same checklist input.
 */
function terminalEvidence(result, parent) {
  const source = result && typeof result === 'object' ? result : {};
  const subtasks = source.subtasks ?? parent?.subtasks ?? [];
  return {
    ...(parent ? { parent: { id: parent.id, status: parent.status, needsReview: parent.needsReview ?? false } } : {}),
    ...(source.ok === undefined ? {} : { ok: source.ok }),
    ...(source.executed === undefined ? {} : { executed: source.executed }),
    ...(source.error ? { error: source.error } : {}),
    ...(source.failureKind ? { failureKind: source.failureKind } : {}),
    ...(source.gate ? { gate: source.gate } : {}),
    ...(source.review ? { review: source.review } : {}),
    ...(source.landing ? { landing: source.landing } : {}),
    ...(source.publication ? { publication: source.publication } : {}),
    ...(source.deployment ? { deployment: source.deployment } : {}),
    ...(source.release ? { release: source.release } : {}),
    subtasks: Array.isArray(subtasks) ? subtasks : [],
  };
}

export function metaharnessClient(projectRoot = process.cwd()) {
  const jobs = () => loadPluginModule('meta-harness', 'background-dispatch', { projectRoot, activeRequired: true });
  // The meta-harness plugin owns this exact tracking-title helper so an interrupted
  // submission is recovered rather than resubmitted. Keep a local fallback for an
  // older plugin that does not export it yet.
  const isTrackingTitle = title => {
    const helper = jobs().isProjectManagerTrackingTitle;
    return typeof helper === 'function' ? helper(title) === true : TRACKING_TITLE.test(title ?? '');
  };
  async function command(subcommand, args, cwd) {
    if (!SANCTIONED_SUBCOMMANDS.includes(subcommand)) {
      throw new Error(`Project Manager does not run meta-harness ${subcommand}; the orchestrator owns dispatch.`);
    }
    const plugin = getPlugin('meta-harness', cwd);
    if (!plugin?.valid) throw new Error('Metaharness is missing or invalid');
    const reply = await runPluginCommand(plugin, { subcommand, args: [...args, '--json'], cwd, projectRoot: cwd });
    const result = parseReply(reply);
    if (!reply.ok || result.ok === false) throw new Error(result.error || `Metaharness ${subcommand} failed`);
    return result;
  }

  return {
    availability(cwd = projectRoot) {
      const plugin = getPlugin('meta-harness', cwd);
      if (!plugin?.valid) return { state: 'unavailable', reason: 'Metaharness is missing or invalid.' };
      if (!pluginExecutionEnabled(plugin, { projectRoot: cwd })) {
        return { state: 'disabled', reason: 'Metaharness is disabled. Job results refresh when it is enabled.' };
      }
      return { state: 'enabled' };
    },
    async start(repo, brief, title, { manual = false, maxTokens } = {}) {
      if (maxTokens !== undefined && (!manual || !Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
        throw new Error('Invalid objective token allowance');
      }
      const result = await command('orchestrate', [brief, '--title', title, '--cwd', repo.path,
        '--execute', '--background', '--gate', '--tier', 'full', '--auto-review',
        ...(manual ? ['--manual', '--direct'] : []),
        ...(maxTokens !== undefined ? ['--max-tokens', String(maxTokens)] : [])], repo.path);
      if (result.background !== true || typeof result.job !== 'string' || !result.job) throw new Error('Metaharness did not confirm background dispatch');
      return result.job;
    },
    // Project Manager records this exact tracking title on every submission, so an
    // interrupted launch is recovered by title instead of being resubmitted.
    isTrackingTitle,
    async find(title) {
      // Anything that is not this plugin's own tracking title cannot be a Project
      // Manager submission, so it must never be adopted as a recovered job.
      if (!isTrackingTitle(title)) return null;
      const { exactJob, jobPage } = await jobs();
      for (let offset = 0; ; offset += 100) {
        const ids = jobPage({ limit: 100, offset });
        const match = ids.find(id => {
          const record = exactJob(id)?.record;
          return record?.operation === 'orchestrate' && record.title === title;
        });
        if (match || ids.length < 100) return match ?? null;
      }
    },
    // A vanished job is distinct from a slow one: the durable record itself is gone.
    async exists(id) {
      if (!id) return false;
      const { exactJob } = await jobs();
      return Boolean(exactJob(id));
    },
    async inspect(id, { evidence = false } = {}) {
      // Watch exposes the durable parent even before the initial process has written a result.
      const progress = await command('watch', [id, '--tail', '1'], projectRoot);
      const parent = progress.orchestration;
      const attach = outcome => (evidence ? { ...outcome, evidence: terminalEvidence(progress.status?.result, parent) } : outcome);
      if (progress.job?.id !== id || progress.job.operation !== 'orchestrate' || (parent && parent.id !== id)) {
        return attach({ state: 'waiting', reason: 'Metaharness did not confirm the exact parent receipt.' });
      }
      if (parent) return attach(parentOutcome(parent, progress));
      // Watch can confirm cancellation after the parent leaves the active queue.
      const watchedResult = progress.status?.result;
      if (progress.status?.state === 'cancelled' && watchedResult?.cancelled === true && watchedResult.job === id) {
        return attach({ state: 'cancelled', reason: 'Metaharness cancelled the parent.' });
      }
      if (waitingOnOperator(progress)) return attach({ state: 'waiting', reason: 'Metaharness is waiting for operator input.' });
      if (progress.status?.state === 'stalled') return attach({ state: 'waiting', reason: 'Metaharness reports a stalled job.' });
      if (progress.status?.state === 'running') return attach({ state: 'running' });
      if (['queued', 'waiting'].includes(progress.status?.state)) {
        return attach({ state: 'waiting', reason: progress.status.result?.error || 'Metaharness is waiting for recovery.' });
      }
      const { exactJob } = await jobs();
      const result = exactJob(id)?.result;
      if (!result) return attach({ state: 'waiting', reason: 'Metaharness has no confirmed terminal result for the original parent.' });
      if (result.cancelled) return attach({ state: 'cancelled', reason: 'Metaharness cancelled the parent.' });
      if (hasOutstandingWork(result) || result.subtasks?.some(hasOutstandingWork)) {
        return attach({ state: 'waiting', reason: result.error || 'Metaharness is waiting for capacity, landing, or review.' });
      }
      if (result.ok && result.executed === true) return attach({ state: 'finished' });
      const reason = result.error || result.subtasks?.find(task => !task.ok)?.error || 'Metaharness did not produce a verified execution result.';
      return attach({ state: 'failed', reason });
    },
  };
}
