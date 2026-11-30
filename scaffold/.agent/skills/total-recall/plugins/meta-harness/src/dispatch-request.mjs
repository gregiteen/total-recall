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
  'internalReasoning',
];

/** The plugin host stops a foreground command after 10 minutes; a detached background job is not under that limit. */
export const FOREGROUND_TIMEOUT_MAX_MS = 540000;
export const BACKGROUND_TIMEOUT_MAX_MS = 5400000;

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
  const timeoutMs = request.timeoutMs === undefined ? 300000 : request.timeoutMs;
  // Only a local job gets the background limit: a remote node runs the attempt as its own foreground dispatch.
  const local = request.node === undefined || request.node === 'local';
  const max = background && local ? BACKGROUND_TIMEOUT_MAX_MS : FOREGROUND_TIMEOUT_MAX_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > max) {
    throw new Error(`Dispatch timeout must be 1..${FOREGROUND_TIMEOUT_MAX_MS} ms, or up to ${BACKGROUND_TIMEOUT_MAX_MS} ms for a local --background job`);
  }
  return { ...request, ...sessionOptions(request), permissions: commandPermissions(request.permissions), timeoutMs };
}

/** The installed destination starts from its own project context and decides containment itself. */
export function destinationDispatchRequest(request) {
  const fields = PUBLIC_FIELDS.filter(key => key !== 'node' && request[key] !== undefined);
  return validateDispatchRequest(Object.fromEntries(fields.map(key => [key, request[key]])));
}
