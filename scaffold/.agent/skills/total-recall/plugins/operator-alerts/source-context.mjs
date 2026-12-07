import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nativeHostRoot } from './ssss-store.mjs';

const hostModule = name => import(pathToFileURL(path.join(nativeHostRoot, 'src/core', name + '.mjs')).href);
const { discoverPlugins } = await hostModule('plugin-loader');
const { isBrainEnabled, readRegisteredProjects } = await hostModule('brain-registry');
const sourceId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value) ? value : null;
const token = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,255}$/.test(value) &&
    !value.includes('://') && safeAlertText(value, 256) === value
  ? value : undefined;

export function scrubAlertUrl(url) {
  for (const key of [...url.searchParams.keys()]) {
    if (/pass|token|key|secret|signature|credential|auth|session|code/i.test(key)) url.searchParams.delete(key);
  }
  if (/pass|token|secret|credential|authorization|session/i.test(url.hash)) url.hash = '';
  return url;
}

export function safeAlertText(value, length) {
  return String(value ?? '')
    .replace(/-----BEGIN [^-\n]+-----[\s\S]*(?:-----END [^-\n]+-----|$)/g, '[redacted key]')
    .replace(/\b(?:bearer|basic)\s+[\w.=/+~-]+/gi, '[redacted credential]')
    .replace(/(["']?[\w-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)[\w-]*["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{10,}|github_pat_[\w_]{10,}|xox[baprs]-[\w-]{10,})\b/g, '[redacted token]')
    .replace(/\b(?:bot)?\d{5,}:[\w-]{20,}\b/g, '[redacted token]')
    .replace(/\+\d{8,15}\b/g, '[redacted number]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[redacted address]')
    .replace(/https?:\/\/[^\s<>"']+/gi, value => {
      try {
        const url = new URL(value);
        if (url.username || url.password) return '[redacted URL]';
        return scrubAlertUrl(url).href;
      } catch { return '[redacted URL]'; }
    })
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .slice(0, length);
}

/** The legacy scheduler names a manifest task in two fields. Treat it as a lookup hint. */
export function scheduledFailure({ source, eventId, title, sourceContext }) {
  if (source !== 'automations') return null;
  if (sourceContext?.kind === 'scheduled' && sourceId(sourceContext.component) && sourceContext.operation) {
    return { id: sourceContext.component, command: sourceContext.operation };
  }
  if (typeof title !== 'string' || typeof eventId !== 'string') return null;
  const match = /^Scheduled task failed: ([a-z][a-z0-9-]{0,63}) ([^\r\n]{1,500})$/.exec(title);
  if (!match || !eventId.startsWith('plugin-task-')) return null;
  const [, id, command] = match;
  const incidentKey = `-${id}-${command}-`.replace(/[^a-z0-9-]+/gi, '-');
  return eventId.includes(incidentKey) ? { id, command } : null;
}

function declaredSchedule(alert, plugins) {
  if (alert.source !== 'automations' || typeof alert.eventId !== 'string') return null;
  // Older scheduler versions encoded the node, declared task and first slot in
  // the event ID. Use that registration, never the notification title, to route.
  const event = /^plugin-task-(.+)-(\d{4}-\d\d-\d\dT\d\d-\d\d)$/.exec(alert.eventId);
  if (!event) return null;
  const matches = plugins.filter(plugin => plugin.valid).flatMap(plugin => (plugin.manifest.tasks ?? [])
    .filter(task => {
      const suffix = `-${plugin.id}-${task.command}`.replace(/[^a-z0-9-]+/gi, '-');
      return event[1].length > suffix.length && event[1].endsWith(suffix);
    }).map(task => ({ id: plugin.id, command: task.command, firstSlot: event[2].replace(/(T\d\d)-/, '$1:') })));
  return matches.length === 1 ? matches[0] : null;
}

function real(directory) {
  try { return path.isAbsolute(directory) ? fs.realpathSync(directory) : null; }
  catch { return null; }
}

function uniqueOwner(projects, predicate) {
  const matches = projects.filter(project => typeof project.brainDir === 'string' && path.isAbsolute(project.brainDir) &&
    isBrainEnabled(project.brainDir) && predicate(project));
  if (matches.length !== 1) return null;
  const project = matches[0];
  const workspace = real(project.path);
  if (!workspace || workspace === path.parse(workspace).root) return null;
  const marker = fs.lstatSync(path.join(workspace, '.git'), { throwIfNoEntry: false });
  if (!marker?.isFile() && !marker?.isDirectory()) return null;
  return { workspace, name: project.name, ...(project.project_id ? { projectId: project.project_id } : {}) };
}

function under(location, root) {
  return Boolean(location && root && (location === root || location.startsWith(root + path.sep)));
}

function systemdSourceBinding(source, context) {
  if (!source || process.platform !== 'linux' || context.kind !== 'service' ||
      context.node !== os.hostname() || context.operation !== process.env.MONITOR_UNIT ||
      context.invocationId !== process.env.MONITOR_INVOCATION_ID ||
      !/^[a-f0-9]{32}$/.test(context.invocationId ?? '')) return false;
  try {
    const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8');
    const handler = /^0::\/system\.slice\/([a-zA-Z0-9_.@-]+\.service)$/m.exec(cgroup)?.[1];
    if (!handler) return false;
    // Check the live system manager's binding. Copies of the monitor variables
    // cannot opt an unrelated process into a root-owned unit's source identity.
    const info = execFileSync('/usr/bin/systemctl', ['show', handler, '-p', 'ControlGroup', '-p',
      'InvocationID', '-p', 'OnFailureOf', '-p', 'Environment'], {
      encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024,
    });
    const fields = new Map(info.trimEnd().split('\n').map(line => {
      const equals = line.indexOf('=');
      return [line.slice(0, equals), line.slice(equals + 1)];
    }));
    return fields.get('ControlGroup') === `/system.slice/${handler}` &&
      fields.get('InvocationID') === process.env.INVOCATION_ID &&
      fields.get('OnFailureOf') === context.operation &&
      fields.get('Environment')?.split(/\s+/).includes(`TR_ALERT_SOURCE=${source}`) === true;
  } catch { return false; }
}

/** Resolve on the execution node. The caller's path and incident text never grant a workspace. */
export function resolveLocalOwner(alert, { plugins = discoverPlugins(null), projects = readRegisteredProjects() } = {}) {
  const scheduled = declaredSchedule(alert, plugins);
  const identity = sourceId(scheduled?.id || alert.source);
  if (!identity || identity === 'meta-harness' || identity === 'alert-responder' ||
      (alert.source === 'automations' && !scheduled)) return null;
  const plugin = plugins.find(candidate => candidate.id === identity);
  if (plugin) {
    if (!plugin.valid || !plugin.linked || (scheduled &&
        !plugin.manifest.tasks?.some(task => task.command === scheduled.command))) return null;
    const linkedRoot = real(plugin.dir);
    if (!linkedRoot) return null;
    return uniqueOwner(projects, project => real(project.path) === linkedRoot);
  }
  if (scheduled) return null;
  return uniqueOwner(projects, project => project.name === identity);
}

export function verifyLocalOwner(alert) {
  const owner = resolveLocalOwner(alert);
  if (!owner) return null;
  try {
    const root = execFileSync('git', ['-C', owner.workspace, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return real(root) === owner.workspace ? owner : null;
  } catch { return null; }
}

const allowedKinds = new Set(['application', 'service', 'plugin', 'scheduled', 'health', 'operator']);
const receiptKinds = new Set(['systemd-journal', 'automation-run', 'plugin-run', 'health-check', 'incident']);
const compact = object => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

export function systemdFailureContext({ source, component, unit }, { env = process.env, node = os.hostname() } = {}) {
  const { MONITOR_UNIT: operation, MONITOR_INVOCATION_ID: invocationId,
    MONITOR_SERVICE_RESULT: result, MONITOR_EXIT_CODE: exitCode, MONITOR_EXIT_STATUS: exitStatus } = env;
  if (!sourceId(source) || (component !== undefined && !sourceId(component)) ||
      !/^[a-zA-Z0-9][\w.@-]{0,127}\.service$/.test(operation ?? '') || (unit && unit !== operation) ||
      !/^[a-f0-9]{32}$/.test(invocationId ?? '') || !token(result) || result === 'success' ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(node)) {
    throw new Error('The failed systemd service invocation could not be identified.');
  }
  return {
    eventId: `systemd:${node}:${operation}:${invocationId}`,
    sourceContext: { kind: 'service', component, node, operation, invocationId, result, exitCode, exitStatus,
      receipt: { kind: 'systemd-journal', id: invocationId, operation } },
  };
}

export function parseSourceContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { receipt } = value;
  return compact({
    kind: allowedKinds.has(value.kind) ? value.kind : undefined,
    component: sourceId(value.component) || undefined,
    node: typeof value.node === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(value.node) ? value.node : undefined,
    operation: safeAlertText(value.operation, 240) || undefined,
    invocationId: token(value.invocationId), release: token(value.release), result: token(value.result),
    exitCode: token(String(value.exitCode ?? '')), exitStatus: token(String(value.exitStatus ?? '')),
    evidenceSummary: typeof value.evidenceSummary === 'string' ? safeAlertText(value.evidenceSummary, 240) || undefined : undefined,
    evidence: typeof value.evidence === 'string' ? safeAlertText(value.evidence, 1200) || undefined : undefined,
    receipt: receipt && receiptKinds.has(receipt.kind) && token(receipt.id)
      ? compact({ kind: receipt.kind, id: token(receipt.id), operation: token(receipt.operation) }) : undefined,
  });
}

export function captureSourceContext(alert, provided, { hostname = os.hostname(), plugins = discoverPlugins(null),
  projects = readRegisteredProjects(), cwd = process.cwd(), verifyService = systemdSourceBinding } = {}) {
  const reported = parseSourceContext(provided);
  const declaredTask = declaredSchedule(alert, plugins);
  const scheduled = declaredTask || scheduledFailure({ ...alert, sourceContext: reported });
  const source = sourceId(alert.source);
  const identity = scheduled?.id || source;
  const plugin = plugins.find(candidate => candidate.id === identity && candidate.valid);
  const declaredEvent = plugin?.manifest.alerts?.events?.filter(event =>
    alert.eventId === event.id || alert.eventId?.startsWith(event.id + '-'));
  const project = projects.find(candidate => candidate.name === identity);
  const owner = resolveLocalOwner({ ...alert, sourceContext: reported }, { plugins, projects });
  const location = real(cwd);
  const callerProject = location && uniqueOwner(projects, row => under(location, real(row.path)));
  const serviceBound = verifyService(source, reported);
  const localBound = source && !scheduled && owner && under(location, owner.workspace) &&
    (!reported.node || reported.node === hostname);
  const binding = serviceBound ? 'systemd-failure-unit' : localBound ? 'registered-caller-checkout' : null;
  return {
    ...reported,
    kind: reported.kind || (scheduled ? 'scheduled' : plugin ? 'plugin' : project ? 'application' : 'legacy'),
    source,
    recordedNode: hostname,
    origin: { verified: Boolean(binding), ...(binding ? { binding, source } : {}) },
    ...(callerProject ? { callerProject: callerProject.name, callerProjectId: callerProject.projectId } : {}),
    ...(scheduled ? { scheduled: { component: scheduled.id, operation: safeAlertText(scheduled.command, 240),
      ...(declaredTask ? { firstSlot: declaredTask.firstSlot } : {}),
      declarationVerified: Boolean(declaredTask) } } : {}),
    ...(plugin ? { plugin: { id: plugin.id, version: plugin.manifest.version, linked: plugin.linked } } : {}),
    ...(declaredEvent?.length === 1 ? { declaredEvent: declaredEvent[0].id } : {}),
    owner: owner ? { state: 'registered-locally', identity, project: owner.name, projectId: owner.projectId }
      : { state: 'unresolved', identity: identity || safeAlertText(alert.source, 120) || null },
  };
}

/**
 * The scheduler keeps a typed incident and the last handled result in the
 * installed plugin record. Older producers may have only the declared tuple.
 */
export async function attachScheduledOrigin(context, eventId) {
  const schedule = context.scheduled;
  if (!schedule?.declarationVerified || !schedule.firstSlot) return context;
  try {
    const producer = discoverPlugins(null).find(plugin => plugin.id === schedule.component && plugin.valid);
    if (!producer) return context;
    const [{ readPluginRecord }, { loadPluginModule }] = await Promise.all([hostModule('plugin-store'), hostModule('plugin-runtime')]);
    const mesh = await loadPluginModule('mesh', 'mesh');
    const self = mesh.getMeshSelf();
    const hostname = self?.hostname || context.recordedNode;
    const expectedId = `plugin-task-${hostname}-${schedule.component}-${schedule.operation}-${schedule.firstSlot}`
      .replace(/[^a-z0-9-]+/gi, '-');
    if (eventId !== expectedId) return context;
    const record = readPluginRecord(producer);
    const incident = record?.task_incidents?.[schedule.operation];
    const outcome = record?.task_outcomes?.[schedule.operation];
    const handled = outcome?.handled;
    if (incident?.firstSlot !== schedule.firstSlot || outcome?.node_id !== (self?.ip || hostname) ||
        handled?.state !== 'failed' || !handled.slot) return context;
    return { ...context, node: hostname, result: context.result || handled.state,
      ...(Number.isSafeInteger(handled.exit_code) ? { exitStatus: String(handled.exit_code) } : {}),
      scheduled: { ...schedule, lastVerifiedFailure: { slot: handled.slot, at: handled.at } },
      origin: { verified: true, source: context.source, binding: 'scheduled-failure-record' } };
  } catch { return context; }
}
