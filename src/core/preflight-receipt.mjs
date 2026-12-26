/**
 * Preflight receipt: the attestation that an agent read the mandatory skills and
 * received a ready capsule for one repository. It is an ephemeral per-machine
 * file (mode 0600), not application state: every hook reads it on every tool
 * call, so it stays a plain file. Gate decisions are what go to the event log.
 *
 * The file location and fields are unchanged from the original `tr-preflight`
 * command, so receipts written before this module remain valid.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectProjectBrain } from './brain-locate.mjs';
import { changedTaskSkills } from './task-skills.mjs';
import { currentRuleRevision, currentRuleSet } from './rule-source.mjs';
import { withCallerStore, readCaller, writeCaller, pruneCallers } from './preflight-caller-store.mjs';
import { fallbackFile, readStamp, rootKey, stateDir, writeBookkeeping, writeStamp } from './preflight-stamps.mjs';

export { consultPath, findRoot, lastConsultMs, sessionReadProjectDocs, sessionUsedProjectManager, touchConsult, touchProjectDocs, touchProjectManager } from './preflight-stamps.mjs';

export const SKILLS = ['.agent/skills/total-recall/SKILL.md', '.agent/skills/ssss/SKILL.md'];
export const DEFAULT_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const ACK_COMMAND = 'total-recall tr-preflight --ack --task "<task>" --action read,edit,test';
/**
 * The longest `ack` trusts that a session still has a capsule it received. A harness can compact
 * a session without telling anyone, so this is the bound for every harness, including one whose
 * hook reports compaction.
 */
export const CAPSULE_REFRESH_MS = 2 * 60 * 60 * 1000;
/**
 * How long a repeated acknowledgement of the same task may skip the capsule. A new task always
 * gets its rules printed: a one-line pointer to another command is a suggestion, and suggestions
 * to read rules are not followed (R-RB10).
 */
export const SAME_TASK_MS = 15 * 60 * 1000;
const sameTask = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
/** How long the gate's note about who is running a command stays usable. A later command gets no identity and prints its capsule. */
const CALLER_WINDOW_MS = 60 * 1000;

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'total-recall.mjs');

/** The later of a record and its temp-folder copy, or null when neither was written. */
function newestRecord(file) {
  let newest = null;
  for (const target of [file, fallbackFile(file)]) {
    try {
      const record = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!newest || record.at > newest.at) newest = record;
    } catch { /* not written here */ }
  }
  return newest;
}

const stateDirs = (home) => [stateDir(home), path.dirname(fallbackFile(path.join(stateDir(home), 'x')))];
export const receiptPath = (root, home = os.homedir()) => path.join(stateDir(home), `${rootKey(root)}.json`);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A capsule belongs to a brain, so a subfolder or nested checkout shares its parent's. */
const brainRootOf = (root) => detectProjectBrain(root)?.projectRoot || root;

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * Discover repo-owned SKILL.md files under `root`:
 * - `SKILL.md` at repo root
 * - `skills/<name>/SKILL.md` (1 level deep under `skills/`)
 * - `.agent/skills/<basename(root)>/SKILL.md` (excluding mandatory SKILLS)
 */
function repoOwnedSkillRels(root) {
  const rels = [];
  if (isFile(path.join(root, 'SKILL.md'))) rels.push('SKILL.md');
  const skillsDir = path.join(root, 'skills');
  try {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const rel = `skills/${entry.name}/SKILL.md`;
      if (isFile(path.join(root, rel))) rels.push(rel);
    }
  } catch { /* no skills/ directory */ }
  const repoName = path.basename(root);
  if (repoName) {
    const rel = `.agent/skills/${repoName}/SKILL.md`;
    if (!SKILLS.includes(rel) && isFile(path.join(root, rel))) rels.push(rel);
  }
  return rels;
}

/**
 * Hashes of the mandatory skills and any repo-owned SKILL.md files, or the list of mandatory ones
 * that are missing. A repository with no copy of its own uses its brain's, then the machine's
 * shared copy, so an agent can acknowledge anywhere.
 */
export function skillHashes(root, home = os.homedir()) {
  const hashes = {};
  const missing = [];
  const files = [];
  for (const rel of SKILLS) {
    const own = path.join(root, rel);
    const full = fs.existsSync(own) ? own : [brainRootOf(root), home].map((dir) => path.join(dir, rel)).find((candidate) => fs.existsSync(candidate));
    if (full) { hashes[rel] = sha256(full); files.push(full); } else missing.push(rel);
  }
  for (const rel of repoOwnedSkillRels(root)) {
    const full = path.join(root, rel);
    hashes[rel] = sha256(full);
    files.push(full);
  }
  return { hashes, missing, files };
}

export function readReceipt(root, home = os.homedir()) {
  const file = receiptPath(root, home);
  let newest = null;
  for (const target of [file, fallbackFile(file)]) {
    try {
      const receipt = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (!newest || Date.parse(receipt.at || 0) > Date.parse(newest.at || 0)) newest = receipt;
    } catch { /* not written here */ }
  }
  return newest;
}

/**
 * @returns {{ ok: boolean, problems: string[], receipt: object|null, ageMs: number|null }}
 * `problems` read the same as the original command so existing guidance still fits.
 */
/**
 * Rules the session actually received that later changed. Compares the receipt's per-rule map
 * (`rules`) with the current rule set for the current task's actions. A rule added, removed, or
 * reordered without changing text is not a change; only a rule the session received whose text,
 * routing, or applicability changed is reported. Returns null when the receipts carry no per-rule
 * map (the aggregate `source_revision` check still applies to those).
 */
export function changedDeliveredRules(receipt, root, { actions = [], revision = currentRuleSet, now = Date.now() } = {}) {
  if (!receipt || !receipt.rules || typeof receipt.rules !== 'object') return null;
  // Compare against every active rule in scope: selection (actions, sharing, routing) can change
  // without the rule's text changing, so a rule missing from the selected set is not "removed".
  const full = revision(root, { now });
  if (!full?.rules) return { unknown: true, changed: [], removed: [] };
  const current = full.all || full.rules;
  const currentGenerations = full.generations || {};
  const received = receipt.rules;
  const receivedGenerations = receipt.rule_generations || {};
  const changed = [], removed = [];
  for (const [id, hash] of Object.entries(received)) {
    if (!(id in current)) { removed.push({ id, hash }); continue; }
    // Same text, new file identity (an atomic replace) is still a new source generation.
    const was = receivedGenerations[id], is = currentGenerations[id];
    if (current[id] !== hash || (Array.isArray(was) && Array.isArray(is) && was.join('\n') !== is.join('\n'))) {
      changed.push({ id, before: hash, after: current[id] });
    }
  }
  return { unknown: false, changed, removed };
}

export function checkReceipt(root, { now = Date.now(), maxAgeMs, home = os.homedir(), receipt = readReceipt(root, home), revision = currentRuleRevision, ruleSet = currentRuleSet } = {}) {
  const { hashes, missing } = skillHashes(root, home);
  if (missing.length) return { ok: false, problems: missing.map((rel) => `missing mandatory skill: ${rel}`), receipt: null, ageMs: null };
  if (!receipt) return { ok: false, problems: ['no preflight receipt for this repository'], receipt: null, ageMs: null };
  const problems = [];
  const ageMs = now - Date.parse(receipt.at || 0);
  // The window is decided when the receipt is written, so the hot path never loads configuration.
  const limit = maxAgeMs ?? (Number.isFinite(receipt.max_age_ms) && receipt.max_age_ms > 0 ? receipt.max_age_ms : DEFAULT_MAX_AGE_MS);
  if (!Number.isFinite(ageMs) || ageMs > limit) problems.push('preflight receipt is stale; re-run --ack');
  for (const [rel, hash] of Object.entries(hashes)) {
    if (!receipt.skills || receipt.skills[rel] !== hash) problems.push(`${rel} changed since the receipt; re-read and re-run --ack`);
  }
  for (const skill of changedTaskSkills(receipt.task_skills || [])) {
    problems.push(`Skill ${skill.skillId} (${skill.scope}) changed since the receipt; re-read and re-run --ack`);
  }
  // Per-rule binding: a rule edit that does not touch a rule this session received must not
  // invalidate its receipt. Legacy receipts without a per-rule map fall back to the aggregate hash.
  const delivered = changedDeliveredRules(receipt, root, { actions: receipt.actions, revision: ruleSet, now });
  if (delivered && !delivered.unknown) {
    for (const item of delivered.changed) problems.push(`rule ${item.id} changed since the receipt; re-run --ack`);
    for (const item of delivered.removed) problems.push(`rule ${item.id} is no longer applicable since the receipt; re-run --ack`);
  } else if (receipt.source_revision && revision(root) !== receipt.source_revision) {
    problems.push('rule sources changed since the receipt; re-run --ack');
  }
  if (receipt.ready !== true) problems.push('receipt does not record ready:true');
  return { ok: problems.length === 0, problems, receipt, ageMs: Number.isFinite(ageMs) ? ageMs : null, limitMs: limit };
}

/**
 * The receipt that lets this agent work here. An agent is not bound to one repository: what it
 * acknowledged goes with it, so the receipt from where it last acknowledged counts wherever it is
 * now. With no session there is no agent to follow, so this directory's receipt decides.
 */
export function checkAgentReceipt(root, session, { home = os.homedir(), ...options } = {}) {
  const here = checkReceipt(root, { home, ...options });
  if (here.ok || !session) return here;
  const acknowledgedIn = lastSessionAck(session, { home })?.root;
  return acknowledgedIn && acknowledgedIn !== root ? checkReceipt(acknowledgedIn, { home, ...options }) : here;
}

function normalizeScopePath(p) {
  if (!p || typeof p !== 'string') return null;
  const resolved = path.resolve(p);
  try { return fs.realpathSync(resolved); } catch { /* walk up to nearest existing ancestor */ }
  const tail = [];
  let cur = resolved;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return resolved;
    tail.unshift(path.basename(cur));
    cur = parent;
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch { /* keep walking */ }
  }
}

/**
 * Check whether a receipt satisfies optional workspace scoping (cwd, projectRoot, brainDir).
 * Legacy metadata-free receipts (without cwd, projectRoot, or brainDir) remain compatible.
 */
function receiptMatchesWorkspaceScope(receipt, { root, cwd, projectRoot, brainDir } = {}) {
  if (!receipt || typeof receipt !== 'object') return false;
  const rCwd = normalizeScopePath(receipt.cwd);
  const rProjectRoot = normalizeScopePath(receipt.projectRoot);
  const rBrainDir = normalizeScopePath(receipt.brainDir);
  // Legacy metadata-free receipts stay compatible with cross-repo delegated callers.
  if (!rCwd && !rProjectRoot && !rBrainDir) return true;

  if (rBrainDir && brainDir) {
    if (rBrainDir !== normalizeScopePath(brainDir)) return false;
  }
  if (rProjectRoot) {
    const targetProjectRoot = normalizeScopePath(projectRoot || root);
    if (targetProjectRoot && rProjectRoot !== targetProjectRoot) return false;
  }
  if (rCwd) {
    const targetCwd = normalizeScopePath(cwd || root);
    if (targetCwd && targetCwd !== rCwd && !targetCwd.startsWith(`${rCwd}${path.sep}`)) return false;
  }
  return true;
}

/**
 * For a caller nobody can name that another agent is answerable for: a subagent, or a process
 * started on an agent's behalf. A fresh receipt anywhere on this machine counts unless
 * workspace scoping metadata on the receipt restricts it to a different workspace.
 */
export function checkAnyReceipt(root, { home = os.homedir(), cwd, projectRoot, brainDir, ...options } = {}) {
  const scope = { root, cwd, projectRoot, brainDir };
  const here = checkReceipt(root, { home, ...options });
  if (here.ok && receiptMatchesWorkspaceScope(here.receipt, scope)) return here;
  const repos = new Set();
  for (const dir of stateDirs(home)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^[0-9a-f]{16}\.json$/.test(name)) continue;
      try { repos.add(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')).repo); } catch { /* not a receipt */ }
    }
  }
  for (const repo of repos) {
    if (!repo || repo === root) continue;
    const there = checkReceipt(repo, { home, ...options });
    if (there.ok && receiptMatchesWorkspaceScope(there.receipt, scope)) return there;
  }
  if (here.ok) {
    return { ok: false, problems: ['preflight receipt workspace scope does not match this directory'], receipt: here.receipt, ageMs: here.ageMs, limitMs: here.limitMs };
  }
  return here;
}

/** Run this package's own CLI, so `ack` uses exactly the semantics every caller gets. */
function runSelf(args, cwd, { includeInstructionDelivery } = {}) {
  const env = args[0] === 'context'
    ? { ...process.env, TR_CONTEXT_RECEIPT: '1', TR_CONTEXT_INSTRUCTION_DELIVERY: includeInstructionDelivery ? '1' : '' }
    : process.env;
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: SELF_RUN_TIMEOUT_MS, maxBuffer: Infinity });
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '', code: r.status, timedOut: r.error?.code === 'ETIMEDOUT' };
}

/**
 * How long `ack` waits for its own `context` and `rules verify`. A busy machine is slow, not
 * broken: `context` took over two minutes at a load average of 73 (2026-12-04), and a failed
 * acknowledgement leaves an agent with no tools. The limit only ends a child that hangs.
 */
export const SELF_RUN_TIMEOUT_MS = 10 * 60 * 1000;
const timedOutProblem = (command) => `total-recall ${command} timed out after ${Math.round(SELF_RUN_TIMEOUT_MS / 60000)} minutes; the machine is probably busy, so run the acknowledgement again`;

/**
 * Record a receipt after proving the capsule is ready and the rules verify, and hand back the
 * capsule, so acknowledging means receiving it. `capsule` is null only when this session was handed
 * the same rules and skills for the same task within SAME_TASK_MS. A caller that cannot name its
 * session gets the capsule, and so does any new task.
 * At most one size note is returned, and only when the capsule is over its target and its rules
 * differ from the ones the last note was about.
 * `run` is injectable so the specs need no child process.
 */
export function acknowledge({ root, task = '', actions = 'read,edit,test', rulesOnly = false, profile = null, maxAgeMs, run = runSelf,
  now = Date.now(), home = os.homedir(), session = null, prepareDelivery = false, planDelivery, deferSessionDelivery = false, deferReceipt = false,
  cwd, projectRoot, brainDir }) {
  const { hashes, missing, files } = skillHashes(root, home);
  if (missing.length) return { ok: false, problems: missing.map((rel) => `missing mandatory skill: ${rel}`) };
  const context = run(['context', task || '(no task given)', '--action', actions, ...(rulesOnly ? ['--rules-only'] : []), ...(profile ? ['--profile', profile] : [])], root,
    ...(prepareDelivery ? [{ includeInstructionDelivery: true }] : []));
  if (context.timedOut) return { ok: false, problems: [timedOutProblem('context')] };
  if (!context.ok || !/^ready:true(?:\s|$)/.test(context.out)) {
    return { ok: false, problems: ['total-recall context did not return ready:true',
      `context exit=${context.code ?? '?'}`] };
  }
  const marker = /^ready:true[^\n]*\nTASK-SKILL-RECEIPT: ([\w-]+)\n/.exec(context.out);
  let taskSkills = [], heldSkills = {}, instructionDelivery, sourceRevision, attentionHash, rulesMap, ruleGenerations;
  if (marker) {
    try {
      ({ taskSkills, heldSkills, instructionDelivery, sourceRevision, attentionHash, rulesMap, ruleGenerations } = JSON.parse(Buffer.from(marker[1], 'base64url').toString('utf8')));
      if (attentionHash !== undefined && !/^[a-f0-9]{64}$/.test(attentionHash)) throw new Error('Invalid attention revision');
      if (changedTaskSkills(taskSkills).length) throw new Error('A selected skill changed while issuing the receipt');
    } catch (error) {
      return { ok: false, problems: [error.message] };
    }
  }
  const version = (context.out.match(/version:([0-9a-f]+)/) || [])[1] || null;
  const rules = run(['rules', 'verify'], root);
  if (rules.timedOut) return { ok: false, problems: [timedOutProblem('rules verify')] };
  const ruleProblems = String(rules.out || '').split('\n').filter((line) => line.startsWith('✖ '));
  // A CLI before 3.52.14 reports an out-of-date short version as a problem. The rule already
  // reverts to its full text, so it neither blocks the acknowledgement nor earns a note (R-RB6).
  const onlyStale = ruleProblems.length > 0 && ruleProblems.every((line) => /^✖ (stale|orphan) curation:/.test(line));
  if (!rules.ok && !onlyStale) return { ok: false, problems: ['total-recall rules verify failed', (rules.out || rules.err).trim().split('\n').slice(0, 5).join(' | ')] };
  if (sourceRevision && currentRuleRevision(root) !== sourceRevision) return { ok: false, problems: ['Rule sources changed while preparing the acknowledgment'] };
  const rulesHash = (context.out.match(/\brules_hash:([0-9a-f]+)/) || [])[1] || null;
  // `rules verify` warns once per action list. An agent acknowledged for one list, so it hears about that one, once.
  const notes = String(rules.out || '').split('\n').filter((line) => line.startsWith('⚠ ') && !SIZE_WARNING.test(line)).map((line) => line.slice(2));
  const size = /^ready:true tokens:(\d+) budget:(\d+)/.exec(context.out);
  if (size && Number(size[1]) > Number(size[2])) {
    const noted = newestRecord(sizeNotePath(root, home));
    if (!noted || noted.rules_hash !== rulesHash || noted.actions !== actions) {
      notes.push(`the capsule for ${actions} uses ${size[1]} tokens (target ${size[2]}); every applicable rule is still served`);
      writeBookkeeping(sizeNotePath(root, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, rules_hash: rulesHash, actions, tokens: Number(size[1]) }), { mode: 0o600 }));
    }
  }
  const last = session && rulesHash ? lastCapsuleDelivery(root, session, { home }) : null;
  const unchanged = Boolean(last && (!sourceRevision || last.source_revision === sourceRevision) && last.rules_hash === rulesHash && last.attention_hash === attentionHash && JSON.stringify(last.skills) === JSON.stringify(hashes) &&
    JSON.stringify(last.task_skills || []) === JSON.stringify(taskSkills) && sameTask(last.task, task) && now - last.at < SAME_TASK_MS);
  const receipt = { at: new Date(now).toISOString(), repo: root, task, actions, ready: true, capsule_version: version, rules_hash: rulesHash, capsule: unchanged ? 'unchanged' : 'printed', skills: hashes, rules_verify: 'ok',
    ...(rulesMap && typeof rulesMap === 'object' && { rules: rulesMap }),
    ...(ruleGenerations && typeof ruleGenerations === 'object' && { rule_generations: ruleGenerations }),
    ...(cwd && { cwd: normalizeScopePath(cwd) }),
    ...(projectRoot && { projectRoot: normalizeScopePath(projectRoot) }),
    ...(brainDir && { brainDir: normalizeScopePath(brainDir) }),
    ...(taskSkills.length && { task_skills: taskSkills }),
    ...(sourceRevision && { source_revision: sourceRevision }),
    ...(attentionHash && { attention_hash: attentionHash }),
    ...(Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? { max_age_ms: maxAgeMs } : {}) };
  if (prepareDelivery) {
    if (!instructionDelivery || !rulesHash) return { ok: false, problems: ['The acknowledgement is missing its compiled instruction manifest'] };
    const delivery = planDelivery(instructionDelivery, hashes);
    if (delivery.mode === 'replace' || !delivery.receipt) {
      return { ok: false, problems: ['The current rules could not be prepared for verified delivery. Run --ack again in this session.'] };
    }
    receipt.capsule = delivery.mode;
    return { ok: true, problems: [], receipt, delivery, heldSkills, ...(notes.length && { notes }) };
  }
  if (deferReceipt) {
    return { ok: true, problems: [], receipt, file: null, skillFiles: files,
      ...(deferSessionDelivery && { deferredSessionDelivery: { heldSkills, unchanged } }),
      heldSkills,
      capsule: unchanged ? null : context.out.replace(/^TASK-SKILL-RECEIPT: [\w-]+\n/m, '').replace(/^PREFLIGHT: .*\n/m, '').trimEnd(),
      unchanged: unchanged ? { ageMs: now - last.at } : null,
      ...(notes.length ? { notes } : {}) };
  }
  // A sandboxed tool may not be able to write to the home folder, and that must not lock it out.
  const file = writeBookkeeping(receiptPath(root, home), (target) => fs.writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 }));
  if (!file) return { ok: false, problems: [`could not write the receipt to ${receiptPath(root, home)} or the temp folder`] };
  pruneSessionStamps(home, now);
  if (session && !unchanged && !deferSessionDelivery) {
    recordCapsuleDelivery(root, session, { rulesHash, skills: hashes, task, taskSkills, sourceRevision, attentionHash }, { home, now });
    if (Object.keys(heldSkills).length) recordSkillRuleDelivery(root, session, heldSkills, { home, now });
  }
  return { ok: true, problems: [], receipt, file, skillFiles: files,
    ...(deferSessionDelivery && { deferredSessionDelivery: { heldSkills, unchanged } }),
    // The notice tells a reader of `context` to go and run this command, which has just happened.
    capsule: unchanged ? null : context.out.replace(/^TASK-SKILL-RECEIPT: [\w-]+\n/m, '').replace(/^PREFLIGHT: .*\n/m, '').trimEnd(),
    unchanged: unchanged ? { ageMs: now - last.at } : null,
    ...(notes.length ? { notes } : {}) };
}

/** Commit a receipt that was deferred while deciding whether paged delivery is needed. */
export function commitDeferredReceipt(root, result, { home = os.homedir(), now = Date.now(), session = null, deferSessionDelivery = false } = {}) {
  const file = writeBookkeeping(receiptPath(root, home), (target) => fs.writeFileSync(target, `${JSON.stringify(result.receipt, null, 2)}\n`, { mode: 0o600 }));
  if (!file) return { ok: false, file: null, problems: [`could not write the receipt to ${receiptPath(root, home)} or the temp folder`] };
  pruneSessionStamps(home, now);
  if (session && !result.unchanged && !deferSessionDelivery) {
    const r = result.receipt;
    recordCapsuleDelivery(root, session, { rulesHash: r.rules_hash, skills: r.skills, task: r.task, taskSkills: r.task_skills || [], sourceRevision: r.source_revision, attentionHash: r.attention_hash }, { home, now });
    if (Object.keys(result.heldSkills || {}).length) recordSkillRuleDelivery(root, session, result.heldSkills, { home, now });
  }
  return { ok: true, file, problems: [] };
}

const SIZE_WARNING = /^⚠ rules for \S+ use \d+ tokens/;
const sizeNotePath = (root, home) => path.join(stateDir(home), scoped('sizenote', root));

// Hash the complete argv so raw task arguments never enter the scratch store.
/**
 * Canonical caller key. The gate records the caller from the shell words it saw and the CLI
 * claims it from argv; those differ by presentation-only flags (`--json`, a `--part N` read,
 * `--continue`). Key on the acknowledgment's meaning — verb, root, and the task/action words —
 * so adding `--json` or reading a page never breaks the session binding.
 */
const CALLER_IGNORED = new Set(['--json', '--continue', '--part', '--quiet']);
const CALLER_VALUE_FLAGS = new Set(['--task', '--action', '--repo', '--rules-only', '--skill', '--part', '--dependency-idle-timeout-ms']);
function callerKeyWords(args) {
  const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (CALLER_IGNORED.has(a)) { if (CALLER_VALUE_FLAGS.has(a) && i + 1 < args.length && !String(args[i + 1]).startsWith('--')) i++; continue; }
    if (CALLER_VALUE_FLAGS.has(a) || /^--(task|action|repo)=/.test(a)) { words.push(a); if (!a.includes('=') && i + 1 < args.length) { words.push(String(args[++i])); } continue; }
    if (/^--(json|continue|part|quiet)=/.test(a)) continue;
    words.push(a);
  }
  return words;
}
const callerKey = (root, verb, args) => crypto.createHash('sha256').update(JSON.stringify([root, verb, callerKeyWords(args)])).digest('hex');

export function noteCaller(root, session, verb, args, { home = os.homedir(), now = Date.now(), codexCall, codexNative, agyNative } = {}) {
  if (!Array.isArray(args)) return null;
  const key = callerKey(root, verb, args);
  return withCallerStore(home, db => {
    pruneCallers(db, now);
    const old = readCaller(db, key);
    const pending = old && !old.claimed && now - old.at <= CALLER_WINDOW_MS;
    // An ambiguous overlapping admission is never attributable to either caller.
    if (pending) writeCaller(db, key, { at: old.at, ambiguous: true });
    else writeCaller(db, key, { session, at: now, id: crypto.randomUUID(),
      ...(codexCall && { codexCall }), ...(codexNative && { codexNative }), ...(agyNative && { agyNative }) });
    return true;
  });
}

/**
 * The root a pending command asked to acknowledge, when the gate recorded a caller under a
 * different root than the shell's starting directory (e.g. `cd <repo> && total-recall tr-preflight --ack`).
 * The CLI cannot see the `cd` itself, so the gate leaves this small record for it to read.
 */
const pendingRootPath = (verb, args, home) => path.join(stateDir(home), `pending-root-${verb}-${crypto.createHash('sha256').update(JSON.stringify(args)).digest('hex').slice(0, 16)}.json`);

export function recordPendingRoot(root, verb, args, { home = os.homedir(), now = Date.now() } = {}) {
  if (!Array.isArray(args)) return false;
  return Boolean(writeBookkeeping(pendingRootPath(verb, args, home), (target) => fs.writeFileSync(target, JSON.stringify({ root, at: now }), { mode: 0o600 })));
}

export function pendingRoot(verb, args, { home = os.homedir(), now = Date.now() } = {}) {
  const record = newestRecord(pendingRootPath(verb, args, home));
  return record && record.root && now - record.at <= 120000 ? record.root : null;
}

export function takeCaller(root, verb, { args = [], home = os.homedir(), now = Date.now(), details = false } = {}) {
  const key = callerKey(root, verb, args);
  return withCallerStore(home, db => {
    const note = readCaller(db, key);
    if (!note?.session || note.claimed || now - note.at > CALLER_WINDOW_MS) return null;
    writeCaller(db, key, { at: now, claimed: true });
    return details ? note : note.session;
  });
}

const capsulePath = (root, session, home) => path.join(stateDir(home), scoped('capsule', brainRootOf(root), session));

/** This session has just been handed a capsule with these rules and skills. */
export function recordCapsuleDelivery(root, session, { rulesHash, skills, task = '', taskSkills = [], sourceRevision, fullScope, attentionHash, instructionDelivery }, { home = os.homedir(), now = Date.now() } = {}) {
  writeBookkeeping(capsulePath(root, session, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, rules_hash: rulesHash, skills, task,
    ...(taskSkills.length && { task_skills: taskSkills }), ...(sourceRevision && { source_revision: sourceRevision }), ...(fullScope !== undefined && { full_scope: fullScope }), ...(attentionHash && { attention_hash: attentionHash }),
    ...(instructionDelivery && typeof instructionDelivery === 'object' && { instruction_delivery: instructionDelivery }) }), { mode: 0o600 }));
}

export function lastCapsuleDelivery(root, session, { home = os.homedir() } = {}) {
  return newestRecord(capsulePath(root, session, home));
}

/** Advisory emission metadata, never a verified delivery or authority stamp. */
const attentionPath = (root, session, home) => path.join(stateDir(home), scoped('attention', root, session));

export function lastAttentionEmission(root, session, {home = os.homedir()} = {}) {
  return newestRecord(attentionPath(root, session, home));
}
export function recordAttentionEmission(root, session, {digest, ackAt}, {home = os.homedir(), now = Date.now()} = {}) {
  return writeBookkeeping(attentionPath(root, session, home), target => {
    const temp = target + '.' + crypto.randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, JSON.stringify({at:now,digest,ackAt}), {mode:0o600,flag:'wx'});
      fs.renameSync(temp,target);
    } finally { fs.rmSync(temp,{force:true}); }
  });
}

/**
 * The session no longer has any capsule it was handed, in any repository, because the harness
 * compacted or cleared it. It is told again about a repository's brain too.
 */
export function forgetCapsuleDeliveries(session, { home = os.homedir() } = {}) {
  const suffix = `-${sessionKey(session)}.stamp`;
  for (const dir of stateDirs(home)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/^(capsule|arrival|skillrules|agy-delivery|attention)-/.test(name) || !name.endsWith(suffix)) continue;
      try { fs.rmSync(path.join(dir, name)); } catch { /* the capsule's own time limit still applies */ }
    }
  }
}

const skillIndexPath = (root, home) => path.join(stateDir(home), `skillrules-index-${rootKey(brainRootOf(root))}.json`);
const skillRulesPath = (root, session, home) => path.join(stateDir(home), scoped('skillrules', brainRootOf(root), session));

/** Which skills hold rules under this brain, as `{ id: { hash, count } }`. Written by `context`, so the gate never loads a vault. */
export function writeSkillRuleIndex(root, skills, { home = os.homedir(), now = Date.now() } = {}) {
  writeBookkeeping(skillIndexPath(root, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, skills }), { mode: 0o600 }));
}

export function readSkillRuleIndex(root, { home = os.homedir() } = {}) {
  const skills = newestRecord(skillIndexPath(root, home))?.skills;
  return skills && typeof skills === 'object' && !Array.isArray(skills) ? skills : null;
}

/** What this session was handed for each skill, and which skills it has loaded: `{ delivered: { id: { hash, at } }, loaded: { id: at } }`. */
export function skillRuleState(root, session, { home = os.homedir() } = {}) {
  const record = session ? newestRecord(skillRulesPath(root, session, home)) : null;
  return { delivered: record?.delivered || {}, loaded: record?.loaded || {} };
}

function updateSkillRuleState(root, session, change, { home = os.homedir(), now = Date.now() } = {}) {
  const state = skillRuleState(root, session, { home });
  change(state);
  return writeBookkeeping(skillRulesPath(root, session, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, ...state }), { mode: 0o600 }));
}

/** This session has just been handed these skills' rules: `{ id: hash }`. */
export function recordSkillRuleDelivery(root, session, hashes, options = {}) {
  const now = options.now ?? Date.now();
  return updateSkillRuleState(root, session, (state) => { for (const [id, hash] of Object.entries(hashes)) state.delivered[id] = { hash, at: now }; }, options);
}

/** This session read a skill's file, so that skill's rules are owed to it. */
export function markSkillLoaded(root, session, skill, options = {}) {
  const now = options.now ?? Date.now();
  return updateSkillRuleState(root, session, (state) => { state.loaded[skill] = now; }, options);
}

const arrivalPath = (root, session, home) => path.join(stateDir(home), scoped('arrival', root, session));

/** This session has been told about this brain, so it hears that once. */
export function markArrival(root, session, { home = os.homedir(), now = Date.now() } = {}) {
  writeStamp(arrivalPath(root, session, home), now);
}

export function lastArrivalMs(root, session, { home = os.homedir() } = {}) {
  return readStamp(arrivalPath(root, session, home));
}

/** A session id is whatever the harness sends, so it is hashed before it names a file. */
export const sessionKey = (session) => crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 16);
const scoped = (stem, root, session) => `${stem}-${rootKey(root)}${session ? `-${sessionKey(session)}` : ''}.stamp`;

const sessionAckPath = (session, home) => path.join(stateDir(home), `session-ack-${sessionKey(session)}.stamp`);
const delegatedPath = (root, home) => path.join(stateDir(home), scoped('delegated', root));

/** The gate saw this session run the acknowledgement in this repository. */
export function markSessionAck(root, session, { home = os.homedir(), now = Date.now(), sourceRevision, rules, ruleGenerations, task, actions } = {}) {
  writeBookkeeping(sessionAckPath(session, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, root, ...(sourceRevision && { source_revision: sourceRevision }), ...(rules && typeof rules === 'object' && { rules }), ...(ruleGenerations && typeof ruleGenerations === 'object' && { rule_generations: ruleGenerations }), ...(task && { task }), ...(actions && { actions }) }), { mode: 0o600 }));
}

/** Admission is not acknowledgment. A pending session cannot borrow another
 * agent's receipt or retain standing from an earlier task if this attempt fails.
 */
export function markSessionAckPending(root, session, { home = os.homedir(), now = Date.now(), reason = 'ack-pending' } = {}) {
  writeBookkeeping(sessionAckPath(session, home), target => fs.writeFileSync(target,
    JSON.stringify({ at: now, root, voided: reason }), { mode: 0o600 }));
}

/** Non-native harnesses have no result hook: commit only after successful CLI
 * preparation and output, not at gate admission. Refuse superseded attempts.
 */
export function completeSessionAcknowledgment(root, caller, result, { home = os.homedir(), now = Date.now() } = {}) {
  if (!caller?.session || !result.ok || !result.deferredSessionDelivery) return false;
  const session = caller.session;
  const current = lastSessionAck(session, { home });
  if (!current || !['ack-pending', 'agy-ack-pending'].includes(current.voided) || current.root !== root ||
      current.at !== caller.at || lastPromptMs(session, { home }) > caller.at) return false;
  const sourceRevision = result.receipt.source_revision;
  if (sourceRevision && currentRuleRevision(root) !== sourceRevision) return false;
  const { heldSkills, unchanged } = result.deferredSessionDelivery;
  if (!unchanged) {
    const receipt = result.receipt;
    recordCapsuleDelivery(root, session, { rulesHash: receipt.rules_hash, skills: receipt.skills,
      task: receipt.task, taskSkills: receipt.task_skills || [], sourceRevision, attentionHash: receipt.attention_hash }, { home, now });
    if (Object.keys(heldSkills).length) recordSkillRuleDelivery(root, session, heldSkills, { home, now });
  }
  markSessionAck(root, session, { home, now, sourceRevision, rules: result.receipt.rules, ruleGenerations: result.receipt.rule_generations, task: result.receipt.task, actions: result.receipt.actions });
  return lastSessionAck(session, { home })?.at === now;
}

/** When and where this session last acknowledged, or null. */
export function lastSessionAck(session, { home = os.homedir() } = {}) {
  return newestRecord(sessionAckPath(session, home));
}

/**
 * The session lost what it acknowledged, because the harness compacted or cleared it. The record
 * stays, marked void, so the gate can say why and no other agent's standing covers for it.
 */
export function voidSessionAck(session, reason, { home = os.homedir(), now = Date.now() } = {}) {
  const last = lastSessionAck(session, { home });
  if (!last) return;
  writeBookkeeping(sessionAckPath(session, home), (target) => fs.writeFileSync(target, JSON.stringify({ at: now, root: last.root, voided: reason }), { mode: 0o600 }));
}

const promptPath = (session, home) => path.join(stateDir(home), `prompt-${sessionKey(session)}.stamp`);

/** The user has just given this session an instruction. What it acknowledged before was for other work. */
export function markPrompt(session, { home = os.homedir(), now = Date.now() } = {}) {
  writeStamp(promptPath(session, home), now);
}

export function lastPromptMs(session, { home = os.homedir() } = {}) {
  return readStamp(promptPath(session, home));
}

/** An acknowledged session started a subagent here. */
export function markDelegated(root, { home = os.homedir(), now = Date.now(), sourceRevision } = {}) {
  const file = delegatedPath(root, home);
  if (!sourceRevision) return writeStamp(file, now);
  return writeBookkeeping(file, target => fs.writeFileSync(target, JSON.stringify({ at: now, source_revision: sourceRevision }), { mode: 0o600 }));
}

export function lastDelegatedMs(root, { home = os.homedir(), revision = currentRuleRevision } = {}) {
  const file = delegatedPath(root, home);
  const records = [file, fallbackFile(file)].flatMap(target => {
    try {
      const value = JSON.parse(fs.readFileSync(target, 'utf8'));
      return typeof value === 'number' ? [{ at: value }] : [value];
    } catch { return []; }
  }).sort((a, b) => b.at - a.at);
  const newest = records[0];
  if (!newest || (newest.source_revision && revision(root) !== newest.source_revision)) return 0;
  return newest.at || 0;
}

/**
 * False when no stamp can be kept anywhere, so a session's acknowledgement could never be
 * recorded. It creates a new file, because rewriting an existing one can succeed where
 * creating one would not.
 */
export function canKeepStamps({ home = os.homedir(), now = Date.now() } = {}) {
  const probe = path.join(stateDir(home), `stamp-probe-${process.pid}-${now}`);
  const written = writeBookkeeping(probe, (target) => fs.writeFileSync(target, '', { mode: 0o600, flag: 'wx' }));
  if (written) { try { fs.rmSync(written); } catch { /* left behind, harmless */ } }
  return written !== null;
}

/**
 * Whether this session may pass on the repository's receipt.
 * - A harness that sends no session id keeps the repository rule.
 * - A session passes once it has acknowledged, in any repository, for the receipt's window. The
 *   receipt need not be its own: a sandbox can stop it writing one, and it has still read the capsule.
 * - Some harnesses give a subagent its own session with no link to its parent. A session that has
 *   never acknowledged counts as delegated while an acknowledged session's subagent window is open.
 *   An unrelated agent starting here in that window also passes; keeping subagents unblocked wins.
 * - A session whose acknowledgement was voided by compaction or clear has no standing until it acknowledges again.
 * - If no stamp can be kept, the acknowledgement could never be recorded, so it is not required.
 */
export function sessionHasStanding(root, session, { limitMs = DEFAULT_MAX_AGE_MS, home = os.homedir(), now = Date.now(), revision = currentRuleRevision, ruleSet = currentRuleSet } = {}) {
  if (!session) return true;
  const record = lastSessionAck(session, { home });
  // A voided acknowledgement is this session's own loss, so a subagent window cannot cover it.
  if (record?.voided) return !canKeepStamps({ home, now });
  // With a per-rule map, a rule edit that did not touch a delivered rule keeps the session standing.
  // Sessions that acknowledged before per-rule receipts fall back to the aggregate revision.
  const standingAfterRules = () => {
    if (record?.rules) {
      const delivered = changedDeliveredRules({ rules: record.rules, rule_generations: record.rule_generations, actions: record.actions || [] }, record.root || root, { revision: ruleSet, now });
      if (delivered && !delivered.unknown) return delivered.changed.length === 0 && delivered.removed.length === 0;
      return true;
    }
    return !record?.source_revision || revision(record.root) === record.source_revision;
  };
  if (!standingAfterRules()) return false;
  const own = record?.at;
  if (own) { if (now - own < limitMs) return true; } else if (now - lastDelegatedMs(root, { home, revision }) < limitMs) return true;
  return !canKeepStamps({ home, now });
}

/** Session stamps are one small file per session, so old ones go when anyone acknowledges. */
function pruneSessionStamps(home, now, keepMs = 7 * 24 * 60 * 60 * 1000) {
  const pattern = /^((session-ack|route|route-warned|prompt|codex-delivery|agy-delivery)-[0-9a-f]{16}|(session-ack|route|route-warned|capsule|arrival|skillrules|attention)-[0-9a-f]+-[0-9a-f]{16}|caller-(ack|context|check)-[0-9a-f]+)\.stamp$/;
  for (const dir of stateDirs(home)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const file = path.join(dir, name);
      try { if (now - fs.statSync(file).mtimeMs > keepMs) fs.rmSync(file); } catch { /* not worth stopping for */ }
    }
  }
}

export const decisionsLogPath = (home = os.homedir()) => path.join(stateDir(home), 'decisions.jsonl');

/** Append a real gate decision to the persistent decisions log (ENFORCE-R5). */
const DECISIONS_ROTATE_BYTES = 20 * 1024 * 1024;
const DECISIONS_KEEP_ROTATED = 3;
/** Rename the log when it grows past the cap, keeping the newest few rotated files. Bookkeeping
 *  only: a failure here never decides anything (the append still runs on the current file). */
function rotateDecisionsLog(target) {
  try {
    const stat = fs.statSync(target);
    if (stat.size < DECISIONS_ROTATE_BYTES) return;
    const dir = path.dirname(target);
    const rotated = fs.readdirSync(dir).filter(name => /^decisions\.\d+\.jsonl$/.test(name)).sort();
    for (const old of rotated.slice(0, Math.max(0, rotated.length - (DECISIONS_KEEP_ROTATED - 1)))) {
      try { fs.rmSync(path.join(dir, old)); } catch { /* keep going */ }
    }
    fs.renameSync(target, path.join(dir, `decisions.${Date.now()}.jsonl`));
  } catch { /* rotate is best-effort */ }
}

export function recordDecision(entry, { home = os.homedir(), now = Date.now() } = {}) {
  const record = { at: new Date(now).toISOString(), ...entry };
  const line = `${JSON.stringify(record)}\n`;
  return writeBookkeeping(decisionsLogPath(home), (target) => {
    rotateDecisionsLog(target);
    fs.appendFileSync(target, line, { mode: 0o600 });
  }) ? record : null;
}

/** Read recent gate decisions for compliance reporting. */
export function readDecisions({ home = os.homedir(), limit = 1000 } = {}) {
  const file = decisionsLogPath(home);
  const records = [];
  for (const target of [file, fallbackFile(file)]) {
    let text;
    try { text = fs.readFileSync(target, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { records.push(JSON.parse(line)); } catch { /* a partial line */ }
    }
  }
  records.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return records.slice(-limit);
}
