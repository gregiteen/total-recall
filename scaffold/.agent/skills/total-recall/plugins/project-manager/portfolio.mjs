import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

const lanes = ['in-progress', 'planned', 'backlog', 'blocked', 'completed'];
const documents = ['AUDIT', 'PRD', 'ARCHITECTURE', 'DEVELOPMENT_PLAN', 'PROJECT_TRACKER'];

function resolvedCheckout(checkout) {
  try { return realpathSync(checkout); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code)) return path.resolve(checkout);
    throw error;
  }
}

export function projectIdentity(registrations) {
  const aliases = new Map();
  const identities = new Map();
  for (const { path: checkout, project_id: id } of registrations) {
    if (typeof checkout !== 'string' || !path.isAbsolute(checkout)) continue;
    const root = resolvedCheckout(checkout);
    aliases.set(checkout, root);
    aliases.set(root, root);
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) continue;
    const key = id.toLowerCase();
    if (identities.has(root) && identities.get(root) !== key) throw new Error(`Conflicting registered project IDs for ${root}`);
    identities.set(root, key);
  }
  return project => {
    const [checkout, name] = JSON.parse(project);
    const root = aliases.get(checkout) ?? resolvedCheckout(checkout);
    aliases.set(checkout, root);
    return JSON.stringify([identities.get(root) ?? root, name]);
  };
}

function directoryEntries(directory) {
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (!entry) return [];
  if (!entry.isDirectory()) throw new Error(`Expected a real directory at ${directory}`);
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}

const DEPLOY_MARKER = /^[ \t]*(?:>[ \t]*)?(?:\*\*[ \t]*)?(?:deploy|deployment)(?:[ \t]*\*\*)?[ \t]*[:=][ \t]*(?:\*\*)?[ \t]*(.+?)[ \t]*\**[ \t]*$/im;

/**
 * Read the project's deployment decision. A job closes its deployment item only on
 * recorded evidence, on an explicitly authorized hold, or on a recorded "none" —
 * so the project documents must state which one applies.
 */
export function deploymentDecision(bodies = {}) {
  for (const kind of ['PROJECT_TRACKER', 'DEVELOPMENT_PLAN', 'PRD', 'ARCHITECTURE', 'AUDIT']) {
    const found = DEPLOY_MARKER.exec(bodies[kind] ?? '');
    if (!found) continue;
    const text = found[1].replace(/\s+/g, ' ').trim();
    if (/^(?:not required|none|no|n\/a|not applicable|nothing)\b/i.test(text)) return { decision: 'none', text };
    const hold = /^(?:authorized[ \t]+)?(?:hold|held|deferred|on hold)\b[\s:—–-]*(.*)$/i.exec(text);
    if (hold) return { decision: 'hold', reason: hold[1].trim() || text, text };
    if (/^(?:required|yes|needed|pending)\b/i.test(text)) return { decision: 'required', text };
    return { decision: 'unknown', text };
  }
  return { decision: null, text: null };
}

function trackerEvidence(markdown) {
  const tasks = [];
  let heading = '';
  let fence;
  let actionLog = false;
  let evidence = false;
  for (const [index, line] of markdown.split(/\r?\n/).entries()) {
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const section = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
    if (section) {
      heading = section[1];
      actionLog = /^(?:\d+\.\s+)?Action Log\s*#*$/i.test(heading.trim());
    }
    if (actionLog) {
      const positive = text => /\b(pass(?:ed|ing)?|verif(?:ied|ication)|deployed|shipped|completed)\b/i.test(text)
        && !/\b(failed|unverified|pending|not verified)\b/i.test(text);
      const fields = line.split(/(?<!\\)\|/).slice(1, -1).map(field => field.trim());
      if (fields.length >= 5 && /^\d{4}-\d{2}-\d{2}/.test(fields[0]) && fields[4]) {
        evidence ||= positive(fields[3]);
      } else if (fields.length === 4 && /^\d{4}-\d{2}-\d{2}/.test(fields[0]) && fields[3]) {
        evidence ||= positive(fields[3]);
      } else if (/^\s*[-*]\s+(?:\*\*)?\d{4}-\d{2}-\d{2}/.test(line)) {
        evidence ||= positive(line);
      }
    }
    if (actionLog) continue;
    const task = line.match(/^\s*(?:[-+*]|\d+[.)])\s+\[([ xX/])\]\s+(.+?)\s*$/);
    if (task) tasks.push({ line: index + 1, text: task[2], done: /^x$/i.test(task[1]), heading });
  }
  return { tasks, evidence, verification: tasks.filter(task => /verif|testing|quality gate|acceptance|readiness/i.test(task.heading)) };
}

function readSuite(folder, name, lane) {
  const files = new Map(directoryEntries(folder).filter(entry => entry.isFile()).map(entry => [entry.name.toUpperCase(), entry.name]));
  const normalizedName = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const suite = {};
  const bodies = {};
  for (const kind of documents) {
    const file = files.get(`${name.toUpperCase()}_${kind}.MD`)
      ?? files.get(`${normalizedName}_${kind}.MD`)
      ?? files.get(`${kind}.MD`)
      ?? (kind === 'PROJECT_TRACKER' ? (files.get('TRACKER.MD') ?? files.get(`${normalizedName}_TRACKER.MD`)) : undefined)
      ?? (kind === 'DEVELOPMENT_PLAN' ? (files.get(`${normalizedName}_DEV_PLAN.MD`) ?? files.get('DEV_PLAN.MD')) : undefined);
    if (file) {
      suite[kind] = path.join(folder, file);
      bodies[kind] = readFileSync(suite[kind], 'utf8');
    }
  }
  const tracker = bodies.PROJECT_TRACKER ?? '';
  const { tasks, evidence, verification } = trackerEvidence(tracker);
  const pending = tasks.filter(task => !task.done);
  const done = tasks.length - pending.length;
  const percent = tasks.length > 0 ? Math.round((done / tasks.length) * 100) : (lane === 'completed' ? 100 : 0);
  const auditComplete = /^\s*(?:>\s*)?\**audit status\**\s*:\**\s*complete(?:\s|\*|$)/im.test(bodies.AUDIT ?? '');
  const missing = documents.filter(kind => !bodies[kind]?.trim());
  const verificationGaps = [];
  if (missing.length) verificationGaps.push(`missing ${missing.join(', ')}`);
  if (!auditComplete) verificationGaps.push('missing Audit Status: Complete');
  if (tasks.length === 0) verificationGaps.push('no tracker tasks');
  if (pending.length > 0) verificationGaps.push(`${pending.length} open task${pending.length === 1 ? '' : 's'}`);
  if (verification.length === 0) verificationGaps.push('no verification task heading');
  if (!evidence) verificationGaps.push('no verified Action Log entry');
  const verified = verificationGaps.length === 0;
  const revision = createHash('sha256').update(JSON.stringify([
    ...documents.slice(0, -1).map(kind => bodies[kind] ?? ''),
    ...tasks.map(({ text, done, heading }) => [text, done, heading]),
    auditComplete, evidence, lane,
  ])).digest('hex');
  // Closure compares the full document set, including Action Log prose, so a
  // submission that only appended its verification row still counts as an update.
  const documentDigest = createHash('sha256').update(JSON.stringify(
    documents.map(kind => bodies[kind] ?? ''))).digest('hex');
  const blocked = lane === 'blocked'
    || /^\s*(?:>\s*)?\**(?:project )?status\**\s*:\**\s*(?:🚫\s*)?(?:blocked|on hold|deferred)\b/im.test(tracker);
  const scoped = Boolean(bodies.PRD?.trim() || pending.length || (lane !== 'backlog' && bodies.AUDIT?.trim()));
  let state = 'ready';
  let reason = null;
  let issue = null;
  if (lane === 'completed' && verified) state = 'complete';
  else if (lane === 'completed') {
    state = 'blocked';
    issue = 'needs-verification';
    reason = `Project is filed as completed. Missing verification evidence: ${verificationGaps.join('; ')}.`;
  } else if (blocked) {
    state = 'blocked';
    issue = 'on-hold';
    reason = 'Project documents mark this work blocked or on hold.';
  } else if (!scoped && !verified) {
    state = 'blocked';
    issue = 'needs-scope';
    reason = 'Project documents contain no scoped work.';
  }
  return { folder, name, lane, state, reason, issue, suite, missing, verificationGaps, revision, documentDigest, verified, evidence,
    deployment: deploymentDecision(bodies),
    tasks: { total: tasks.length, done, pending: pending.length, percent, next: pending[0]?.text ?? null } };
}

// Resolve a repository selector before inspecting project documents. The registry
// remains authoritative: a shorthand never creates a second checkout or ID.
export function resolveRepository(registrations, selector) {
  const wanted = String(selector).trim();
  const noMatch = () => new Error(`No enabled registered repository matches ${selector}`);
  if (!wanted) throw noMatch();
  const valid = registrations.filter(row => typeof row.path === 'string' && path.isAbsolute(row.path));
  const name = row => typeof row.name === 'string' && row.name ? row.name : path.basename(row.path);
  const key = wanted.toLowerCase();
  let matches = valid.filter(row => wanted === name(row) || wanted === row.path);
  if (!matches.length && (path.isAbsolute(wanted) || wanted.includes('/'))) {
    const physical = resolvedCheckout(wanted);
    matches = valid.filter(row => resolvedCheckout(row.path) === physical);
  }
  if (!matches.length) matches = valid.filter(row => name(row).toLowerCase() === key);
  if (!matches.length) {
    matches = valid.filter(row => {
      const registeredName = name(row).toLowerCase();
      return /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(registeredName)
        && registeredName.split('.')[0] === key;
    });
  }
  if (!matches.length) throw noMatch();
  const roots = new Set(matches.map(row => resolvedCheckout(row.path)));
  if (roots.size !== 1) {
    throw new Error(`Ambiguous repository selector ${JSON.stringify(selector)}: ${matches.map(row => `${name(row)} (${row.path})`).join(', ')}. Supply the exact name or checkout path.`);
  }
  if (!matches.some(row => row.enabled)) throw noMatch();
  // Choose the same canonical registration for aliases of one physical checkout.
  const [root] = roots;
  return valid.find(row => row.enabled && resolvedCheckout(row.path) === root);
}

export function discoverPortfolio(registrations, { repo, project } = {}) {
  const repositories = [];
  const seen = new Set();
  const selected = repo == null ? registrations : [resolveRepository(registrations, repo)];
  for (const registration of selected) {
    if (!registration.enabled) continue;
    if (typeof registration.path !== 'string' || !path.isAbsolute(registration.path)) throw new Error('Invalid registered repository path');
    const row = { name: registration.name || path.basename(registration.path), path: registration.path, projects: [], error: null };
    try {
      row.path = realpathSync(row.path);
      if (seen.has(row.path)) continue;
      seen.add(row.path);
      const docsPath = path.join(row.path, 'docs');
      const projectRoot = path.join(docsPath, 'projects');
      if (lstatSync(docsPath, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Project docs directory is a symbolic link');
      directoryEntries(projectRoot);
      for (const lane of lanes) {
        for (const entry of directoryEntries(path.join(projectRoot, lane))) {
          if (entry.name.startsWith('.') || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
          if (project && project !== entry.name) continue;
          const folder = path.join(projectRoot, lane, entry.name);
          try {
            row.projects.push(readSuite(folder, entry.name, lane));
          } catch (error) {
            row.projects.push({ name: entry.name, folder, lane, state: 'blocked', issue: 'invalid-folder', reason: error.message });
          }
        }
      }
    } catch (error) {
      row.error = error.message;
    }
    repositories.push(row);
  }
  if (repo && repositories.length === 0) throw new Error(`No enabled registered repository matches ${repo}`);
  if (project && !repositories.some(row => row.projects.length || row.error)) throw new Error(`No project matches ${project}`);
  for (const row of repositories) {
    const names = new Set();
    for (const item of row.projects) {
      if (names.has(item.name)) {
        for (const duplicate of row.projects.filter(candidate => candidate.name === item.name)) {
          duplicate.state = 'blocked';
          duplicate.issue = 'duplicate';
          duplicate.reason = 'Project appears in multiple Kanban lanes. Reconcile the duplicate project folders.';
        }
      }
      names.add(item.name);
      item.id = JSON.stringify([row.path, item.name]);
    }
  }
  return repositories.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
}
