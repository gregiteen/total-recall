import path from 'node:path';
import { sessionOptions } from './session/run.mjs';

const DEFAULT_PERMISSIONS = Object.freeze({ read: true, write: false, send: false, destructive: false });
export { DEFAULT_PERMISSIONS };

export function commandPermissions(value = DEFAULT_PERMISSIONS) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Command permissions must be boolean values');
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(DEFAULT_PERMISSIONS, key) || typeof value[key] !== 'boolean') throw new Error(`Invalid permission ${key}`);
  }
  return { ...DEFAULT_PERMISSIONS, ...value };
}

const PUBLIC_FIELDS = [
  'agent', 'cwd', 'prompt', 'permissions', 'node', 'allowUnknownAuth', 'timeoutMs',
  'model', 'tools', 'settingSources', 'allowedTools',
  'goal', 'maxTurns', 'maxTokens', 'maxBudgetUsd', 'resultSchema', 'approvalPolicy', 'questionTimeoutMs', 'effort', 'fallbackModel', 'name',
  'internalReasoning', 'includedPlanOnly', 'backgroundKey', 'queueIfExhausted', 'allowMissingPaths',
];

/** The plugin host stops a foreground command after 10 minutes; a detached background job is not under that limit. */
export const FOREGROUND_TIMEOUT_MAX_MS = 540000;
export const BACKGROUND_TIMEOUT_MAX_MS = 5400000;

/**
 * The deadline an attached run may use: the host passes its actual timer in TR_PLUGIN_TIMEOUT_MS
 * (90 minutes for a terminal or background-task call), less a minute to finish and report.
 * Without it, the conservative 9-minute limit applies.
 */
export function attachedTimeoutMaxMs(env = process.env) {
  const host = Number(env.TR_PLUGIN_TIMEOUT_MS);
  if (!Number.isInteger(host) || host <= 60000) return FOREGROUND_TIMEOUT_MAX_MS;
  return Math.min(BACKGROUND_TIMEOUT_MAX_MS, Math.max(FOREGROUND_TIMEOUT_MAX_MS, host - 60000));
}
/** A detached local job is coding work, not a probe: five minutes stopped real jobs mid-implementation. */
export const BACKGROUND_TIMEOUT_DEFAULT_MS = 3600000;
export const FOREGROUND_TIMEOUT_DEFAULT_MS = 300000;

export function defaultTimeoutMs({ background = false, local = true } = {}) {
  return background && local ? BACKGROUND_TIMEOUT_DEFAULT_MS : FOREGROUND_TIMEOUT_DEFAULT_MS;
}

/** The deadline a resumed or forked job runs under: an explicit override, else the saved job's, else the default. */
export function continuationTimeoutMs({ override, saved, background = false } = {}) {
  const timeoutMs = override ?? saved ?? defaultTimeoutMs({ background });
  const max = background ? BACKGROUND_TIMEOUT_MAX_MS : attachedTimeoutMaxMs();
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('--timeout-ms must be a whole number of milliseconds');
  return Math.min(timeoutMs, max);
}

export function validateDispatchRequest(request, { background = false } = {}) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Dispatch requires a JSON object');
  if (Object.keys(request).some(key => !PUBLIC_FIELDS.includes(key))) throw new Error('Unsupported dispatch field; workspace context and containment are managed by Metaharness');
  if (typeof request.agent !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(request.agent) ||
      typeof request.cwd !== 'string' || !path.isAbsolute(request.cwd) || request.cwd.includes('\0') ||
      typeof request.prompt !== 'string' || !request.prompt.trim() || Buffer.byteLength(request.prompt) > 65536) {
    throw new Error('Dispatch requires an explicit agent, absolute workspace, and bounded nonempty prompt');
  }
  if (request.node !== undefined && (typeof request.node !== 'string' || !request.node.trim() || /[\0\r\n]/.test(request.node))) throw new Error('Invalid dispatch node');
  if (request.allowUnknownAuth !== undefined && typeof request.allowUnknownAuth !== 'boolean') throw new Error('allowUnknownAuth must be a boolean');
  // Only a local job gets the background limit: a remote node runs the attempt as its own foreground dispatch.
  const local = request.node === undefined || request.node === 'local';
  if (request.includedPlanOnly !== undefined && typeof request.includedPlanOnly !== 'boolean') throw new Error('includedPlanOnly must be a boolean');
  if (request.allowMissingPaths !== undefined && typeof request.allowMissingPaths !== 'boolean') throw new Error('allowMissingPaths must be a boolean');
  if (request.includedPlanOnly && (!local || request.allowUnknownAuth)) throw new Error('Included-plan dispatch requires a verified local harness');
  if (request.backgroundKey !== undefined && (!background || !local || typeof request.backgroundKey !== 'string' || !/^[a-f0-9]{32}$/.test(request.backgroundKey))) {
    throw new Error('backgroundKey must be 32 lowercase hexadecimal characters on a local background dispatch');
  }
  if (request.queueIfExhausted !== undefined && (typeof request.queueIfExhausted !== 'boolean' || (request.queueIfExhausted === false && !request.includedPlanOnly))) {
    throw new Error('Only included-plan callers may take ownership of an exhausted dispatch');
  }
  const timeoutMs = request.timeoutMs === undefined ? defaultTimeoutMs({ background, local }) : request.timeoutMs;
  const max = background && local ? BACKGROUND_TIMEOUT_MAX_MS : local ? attachedTimeoutMaxMs() : FOREGROUND_TIMEOUT_MAX_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > max) {
    throw new Error(`Dispatch timeout must be 1..${FOREGROUND_TIMEOUT_MAX_MS} ms, or up to ${BACKGROUND_TIMEOUT_MAX_MS} ms for a local --background job`);
  }
  return { ...request, ...sessionOptions(request), permissions: commandPermissions(request.permissions), timeoutMs };
}

/** The installed destination starts from its own project context and decides containment itself. */
export function destinationDispatchRequest(request) {
  const fields = PUBLIC_FIELDS.filter(key => !['node', 'backgroundKey'].includes(key) && request[key] !== undefined);
  return validateDispatchRequest(Object.fromEntries(fields.map(key => [key, request[key]])));
}
