import { decide, DISPATCH_LEASE_MS, listResponses, MAX_RESPONSE_ATTEMPTS, newAttempt, readResponderConfig,
  readResponderLog, recordPath, recordStore, respondToAlert, responseReceipt, RESPONDER_SOURCE,
  RETRY_DELAY_MS, saveResponse, startRunner } from './responder.mjs';
import { observeResponseJob, ownerPolicyRefusal, stopResponseJob } from './responder-run.mjs';
import { pressureEvent, pressureWorkspace, replayPressureEvidence } from './pressure-response.mjs';
import { safeAlertText } from './source-context.mjs';

const HOUR_MS = 60 * 60 * 1000;
const LEGACY_REPLAY_MS = 24 * HOUR_MS;
const TRACKED = new Set(['dispatching', 'dispatched', 'failed', 'retrying', 'blocked']);
const heldJobId = error => /^Job (request-[a-f0-9]{32}) is held for host capacity\b/.exec(error ?? '')?.[1];
const unattended = (observation, now) => observation.state === 'stalled' && observation.waiting === 0 &&
  now - Date.parse(observation.lastEventAt) >= DISPATCH_LEASE_MS;

/** Replay the existing incident and live dispatch path without sending another alert. */
export async function replayPressureResponse({ eventId, dry = false, now = Date.now() } = {}) {
  const failure = error => ({ ok: false, event_id: eventId, error });
  const source = 'system-monitor';
  if (!pressureEvent({ source, eventId })) return failure('Specify an exact System Monitor pressure event ID');
  const { responseIncident } = await import('./notify-core.mjs');
  const incident = responseIncident(source, eventId);
  if (!incident) return failure('No unreviewed original System Monitor incident was retained for that event');
  const evidence = await replayPressureEvidence(incident, now);
  if (!evidence) return failure('The original incident does not match sustained local System Monitor load history');
  const workspace = await pressureWorkspace(readResponderConfig().system_monitor_workspace);
  if (!workspace) return failure('No registered System Monitor workspace was verified');
  const response = await respondToAlert(incident, { dry, now, verifyPressure: async () => evidence });
  return { ok: ['dispatching', 'duplicate', 'rate-limited'].includes(response.status),
    event_id: eventId, replay: true, workspace, evidence, response };
}

function retry(record, at, error, state) {
  const attempts = record.attempts ?? 1;
  return { ...record, attempts, state, error, finished_at: at,
    ...(attempts >= MAX_RESPONSE_ATTEMPTS
      ? { status: 'blocked' }
      : { status: 'retrying', retry_at: new Date(Date.parse(at) + RETRY_DELAY_MS * attempts).toISOString() }) };
}

function terminal(record, observation, at) {
  if (ownerPolicyRefusal(observation)) {
    return { ...record, status: 'blocked', state: observation.state, finished_at: at,
      failureKind: observation.failureKind, error: observation.error || 'Metaharness submission policy refused this response.' };
  }
  if (record.intake_version === 2 && observation.ok !== true && observation.launchPrevented !== true) {
    return { ...record, status: 'blocked', state: observation.state, finished_at: at,
      failureKind: observation.failureKind, error: observation.error || 'Previous native alert execution requires review.' };
  }
  const result = observation.structured;
  const summary = typeof result?.summary === 'string' ? safeAlertText(result.summary.trim(), 500) : '';
  const evidence = Array.isArray(result?.evidence)
    ? result.evidence.filter(item => typeof item === 'string' && item.trim()).slice(0, 8).map(item => safeAlertText(item.trim(), 500))
    : [];
  if (observation.ok === true && summary && result?.resolution === 'resolved' && evidence.length) {
    return { ...record, status: 'resolved', state: observation.state, finished_at: at, resolution: { summary, evidence } };
  }
  if (observation.ok === true && summary && result?.resolution === 'blocked') {
    return { ...record, status: 'blocked', state: observation.state, finished_at: at, resolution: { summary, evidence } };
  }
  return retry(record, at, observation.ok === true ? 'The job did not verify incident recovery'
    : observation.error || 'The response job failed', observation.state);
}

function retainedAlert(record, loadIncident) {
  return record.incident || loadIncident(record.source, record.event_id) || {
    title: record.title, source: record.source, eventId: record.event_id, cwd: record.cwd, at: record.at,
    message: 'Use the exact event ID and the owning operation to retrieve the original failure receipt.',
  };
}

/** Inspect existing response jobs before making another admission decision. */
export async function reconcileResponses({ eventId, dry = false, now = Date.now(), observe = observeResponseJob,
  stop = stopResponseJob, spawn, notify, limit = 8 } = {}) {
  const config = readResponderConfig();
  const rows = readResponderLog();
  const records = listResponses().filter(record => !record.decision_reply && !record.incident?.operatorReply);
  const at = new Date(now).toISOString();
  const { responseIncident, sendNotification } = await import('./notify-core.mjs');
  const send = notify || sendNotification;
  const results = [];
  const append = result => { results.push(result); return result; };
  const prior = eventId ? rows.findLast(row => row.event_id === eventId) : null;
  const active = eventId ? records.filter(record => record.key === prior?.key || record.event_id === eventId)
    : records.filter(record => TRACKED.has(record.status) && !record.notification_at
      && (record.attempt_id || now - Date.parse(record.at) < LEGACY_REPLAY_MS)
      && (record.status !== 'dispatching' || now - Date.parse(record.at) >= DISPATCH_LEASE_MS)
      && (record.status !== 'retrying' || now >= Date.parse(record.retry_at)));

  async function reconcile(record) {
    const file = recordStore(record.key);
    let current = file.read(null);
    if (!current || current.at !== record.at || current.status !== record.status) {
      return append({ key: record.key, event_id: record.event_id, status: 'already-updated' });
    }
    const report = (status, extra) => append({ ...responseReceipt(current), status, ...extra });
    const checked = async (status, extra) => {
      if (!dry) await file.writeInProcess({ ...current, checked_at: at });
      return report(status, extra);
    };
    if (!TRACKED.has(current.status) || current.notification_at) return report(current.status);

    if (current.status === 'dispatching' && now - Date.parse(current.at) < DISPATCH_LEASE_MS) return report('dispatching');

    if (current.status === 'dispatching' || current.status === 'dispatched') {
      const placement = { node: current.execution_node };
      let observation = current.job ? await observe(current.job, placement) : { state: 'missing' };
      if (config.enabled && !observation.terminal && unattended(observation, now)) {
        if (dry) return report(current.status, { observed_state: observation.state, recovery: 'would-stop-stalled-job' });
        observation = await observe(current.job, placement);
        if (!observation.terminal && unattended(observation, now)) {
          current = { ...current, stop_requested_at: current.stop_requested_at || at };
          await file.writeInProcess(current);
          await stop(current.job, placement);
          observation = await observe(current.job, placement);
          // A missing or unreadable receipt after a stop request is uncertain. Wait for terminal evidence.
          if (!observation.terminal) return checked(current.status, { observed_state: observation.state, recovery: 'stop-unconfirmed' });
        }
      }
      if (observation.terminal) {
        const next = terminal(current, observation, at);
        if (!dry && eventId && next.status === 'retrying') next.retry_at = at;
        append(dry ? responseReceipt(next) : await saveResponse(file, next));
        return !dry && eventId && next.status === 'retrying' ? reconcile(next) : next;
      }
      const expired = now - Date.parse(current.at) >= DISPATCH_LEASE_MS;
      if (observation.state === 'missing' && expired) {
        if (current.intake_version === 2 && current.job) {
          const next = { ...current, status: 'blocked', state: 'missing', finished_at: at,
            error: 'Native alert intake has no terminal receipt. Reconcile the original reservation before retrying.' };
          return append(dry ? responseReceipt(next) : await saveResponse(file, next));
        }
        if (current.stop_requested_at) {
          if (now - Date.parse(current.stop_requested_at) < DISPATCH_LEASE_MS) return checked(current.status, { recovery: 'stop-unconfirmed' });
          const next = { ...current, status: 'blocked', state: 'missing', finished_at: at,
            error: 'The stopped job has no terminal receipt. Verify any previous effects before retrying.' };
          return append(dry ? responseReceipt(next) : await saveResponse(file, next));
        }
        const next = retry(current, at, 'The dispatch lease expired without a Metaharness job', observation.state);
        if (!dry && eventId && next.status === 'retrying') next.retry_at = at;
        append(dry ? responseReceipt(next) : await saveResponse(file, next));
        return !dry && eventId && next.status === 'retrying' ? reconcile(next) : next;
      }
      return checked(current.status, { observed_state: observation.state });
    }

    if (current.status === 'blocked') {
      if (dry || !config.enabled) return report('blocked');
      const delivered = await send({
        title: `Alert follow-up needs attention: ${current.title}`.slice(0, 120),
        message: `Automatic follow-up is blocked. Event: ${current.event_id || current.key}. Job: ${current.job || current.previous_job || 'none'}. Read alerts responder log for the recorded outcome.`,
        eventId: `alert-responder-needs-${current.key}-${current.at}`, severity: 'high', source: RESPONDER_SOURCE, respond: false,
      });
      if (delivered.some(row => row.status === 'accepted' || row.status === 'duplicate')) {
        return append(await saveResponse(file, { ...current, notification_at: at }));
      }
      if (!dry) await file.writeInProcess({ ...current, checked_at: at });
      return report('blocked', { escalation: 'unconfirmed' });
    }

    const readyAt = Date.parse(current.retry_at || current.failed_at || current.at);
    // Fresh installs can see earlier receipts that recorded a real Metaharness
    // capacity hold as a refusal. Recover the exact job before allowing a retry.
    if (!current.job) {
      const held = new Map();
      for (const { agent, error } of [...(current.tried ?? []), current]) {
        const job = heldJobId(error);
        if (job) held.set(job, agent);
      }
      const observed = [];
      for (const [job, agent] of held) observed.push({ job, agent, outcome: await observe(job, { node: current.execution_node }) });
      const active = observed.find(({ outcome }) => !outcome.terminal && !['unknown', 'missing'].includes(outcome.state));
      const unknown = observed.find(({ outcome }) => outcome.state === 'unknown');
      const selected = active || (!unknown && observed.findLast(({ outcome }) => outcome.terminal));
      if (selected) {
        const { error, failed_at, ...recorded } = current;
        const adopted = { ...recorded, job: selected.job, agent: selected.agent, status: 'dispatched',
          state: selected.outcome.state, checked_at: at };
        const next = selected.outcome.terminal ? terminal(adopted, selected.outcome, at) : adopted;
        return append(dry ? responseReceipt(next) : await saveResponse(file, next));
      }
      if (unknown) return checked(current.status, { job: unknown.job, observed_state: 'unknown' });
    }
    if (!eventId && (current.status === 'failed' ? now < readyAt + RETRY_DELAY_MS : now < readyAt)) {
      return checked(current.status);
    }
    const alert = retainedAlert(current, responseIncident);
    const decision = decide({ alert, config, rows: [...readResponderLog(), ...records.map(({ job }) => ({ job }))], now });
    if (decision.status !== 'dispatching') return checked(current.status, { admission: decision.status, reason: decision.reason });
    const attempts = current.attempts ?? (current.status === 'failed' ? 1 : 0);
    if (attempts >= MAX_RESPONSE_ATTEMPTS) {
      const next = { ...current, status: 'blocked', finished_at: at };
      return append(dry ? responseReceipt(next) : await saveResponse(file, next));
    }
    const next = newAttempt({ ...current, incident: alert, attempts, repair_node: config.repair_node,
      max_turns: config.max_turns, max_budget_usd: config.max_budget_usd,
      allow_verified_deploys: config.allow_verified_deploys,
      ...(current.pressure ? { workspace: config.system_monitor_workspace, allow_verified_deploys: false } : {}) }, at);
    if (dry) return report('would-dispatch');
    const saved = await saveResponse(file, next);
    return append({ ...saved, runner_pid: startRunner(recordPath(current.key), spawn) });
  }

  const candidates = active.sort((a, b) => (a.checked_at || a.at).localeCompare(b.checked_at || b.at)).slice(0, limit);
  for (const record of candidates) {
    try { await reconcile(record); }
    catch (error) {
      if (!String(error.message).includes('version conflict')) throw error;
      append({ key: record.key, event_id: record.event_id, status: 'already-updated' });
    }
  }

  // Older versions only logged skipped alerts. Recover from the exact retained
  // failure where possible, preserving the original condition key and event ID.
  const keys = new Set(records.map(record => record.key));
  const legacy = eventId && prior ? [prior] : [...new Map(rows.filter(row => row.status === 'skipped'
    && /^(source|owner) meta-harness is on the skip list$/.test(row.reason)
    && now - Date.parse(row.at) < LEGACY_REPLAY_MS).map(row => [row.key, row])).values()];
  for (const row of legacy) {
    if (!row.event_id || keys.has(row.key) || row.status !== 'skipped') continue;
    const alert = retainedAlert(row, responseIncident);
    const decision = decide({ alert, config, rows: [...readResponderLog(), ...records.map(({ job }) => ({ job }))], now });
    if (decision.status === 'dispatching') {
      const result = await respondToAlert(alert, { key: row.key, dry, spawn, now });
      append({ ...result, status: dry && result.status === 'dispatching' ? 'would-dispatch' : result.status });
    } else if (eventId) append({ key: row.key, event_id: row.event_id, ...decision });
    if (results.length >= limit) break;
  }
  return { ok: !eventId || results.length > 0, ...(eventId ? { event_id: eventId } : {}), dry, results,
    ...(eventId && !results.length ? { error: 'No recoverable response receipt matches this event' } : {}) };
}
