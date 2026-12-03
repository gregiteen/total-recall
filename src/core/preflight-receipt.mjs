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
import { coversWorkingActions, currentRuleRevision } from './rule-source.mjs';

export const SKILLS = ['.agent/skills/total-recall/SKILL.md', '.agent/skills/ssss/SKILL.md'];
export const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;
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
const CALLER_WINDOW_MS = 15 * 1000;

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'total-recall.mjs');

/**
 * The nearest agent or Git worktree root, with symlinks resolved. A checkout
 * without its own skills still keeps its own receipt.
 */
export function findRoot(cwd = process.cwd()) {
  const resolve = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const start = resolve(cwd);
  const home = resolve(os.homedir());
  const skills = resolve(path.join(home, '.agent', 'skills'));
  if (start === skills || start.startsWith(skills + path.sep)) return home;
  let dir = start;
  for (let i = 0; i < 40; i += 1) {
    if (fs.existsSync(path.join(dir, '.agent')) || fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return start;
}

const rootKey = (root) => crypto.createHash('sha256').update(root).digest('hex').slice(0, 16);
const stateDir = (home) => path.join(home, '.agent', 'tr-preflight');

/**
 * Stamps and the decision log are bookkeeping: they never decide anything, so a write that
 * fails must never reach the gate, which denies on any error. A hook can run inside a
 * harness's sandbox that refuses writes to the home folder, so they fall back to the temp
 * folder, and readers look in both.
 */
const fallbackFile = (file) => {
  const owner = crypto.createHash('sha256').update(path.dirname(file)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `tr-preflight-${owner}`, path.basename(file));
};

/** @returns {string|null} where it was written, or null when nowhere would take it */
function writeBookkeeping(file, write) {
  for (const target of [file, fallbackFile(file)]) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      write(target);
      return target;
    } catch { /* try the next place */ }
  }
  return null;
}

const writeStamp = (file, now) => writeBookkeeping(file, (target) => fs.writeFileSync(target, String(now), { mode: 0o600 }));

function writeRecord(file, record) {
  return writeBookkeeping(file, (target) => {
    const temp = `${target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(temp, target);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  });
}

function readStamp(file) {
  let latest = 0;
  for (const target of [file, fallbackFile(file)]) {
    try { latest = Math.max(latest, Number(fs.readFileSync(target, 'utf8')) || 0); } catch { /* not written here */ }
  }
  return latest;
}

/** The later of a record and its temp-folder copy, or null when neither was written. */
function newestRecord(file) {
  let newest = null;
  for (const target of [file, fallbackFile(file)]) {
    try {
      const record = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (Number.isFinite(record?.at) && (!newest || record.at > newest.at)) newest = record;
    } catch { /* not written here */ }
  }
  return newest;
}

const stateDirs = (home) => [stateDir(home), path.dirname(fallbackFile(path.join(stateDir(home), 'x')))];
export const receiptPath = (root, home = os.homedir()) => path.join(stateDir(home), `${rootKey(root)}.json`);
export const consultPath = (root, home = os.homedir()) => path.join(stateDir(home), `consult-${rootKey(root)}.stamp`);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** A capsule belongs to a brain, so a subfolder or nested checkout shares its parent's. */
const brainRootOf = (root) => detectProjectBrain(root)?.projectRoot || root;

/**
 * Hashes of the mandatory skills, or the list of ones that are missing. A repository with no copy
 * of its own uses its brain's, then the machine's shared copy, so an agent can acknowledge anywhere.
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
export function checkReceipt(root, { now = Date.now(), maxAgeMs, home = os.homedir() } = {}) {
  const { hashes, missing } = skillHashes(root, home);
  if (missing.length) return { ok: false, problems: missing.map((rel) => `missing mandatory skill: ${rel}`), receipt: null, ageMs: null };
  const receipt = readReceipt(root, home);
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

/**
 * For a caller nobody can name that another agent is answerable for: a subagent, or a process
 * started on an agent's behalf. A fresh receipt anywhere on this machine counts.
 */
export function checkAnyReceipt(root, { home = os.homedir(), ...options } = {}) {
  const here = checkReceipt(root, { home, ...options });
  if (here.ok) return here;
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
    if (there.ok) return there;
  }
  return here;
}

/** Run this package's own CLI, so `ack` uses exactly the semantics every caller gets. */
function runSelf(args, cwd) {
  const env = args[0] === 'context' ? { ...process.env, TR_CONTEXT_RECEIPT: '1' } : process.env;
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', timeout: 60000, maxBuffer: Infinity });
  return { ok: r.status === 0, out: r.stdout || '', err: r.stderr || '', code: r.status };
}

/**
 * Record a receipt after proving the capsule is ready and the rules verify, and hand back the
 * capsule, so acknowledging means receiving it. `capsule` is null only when this session was handed
 * the same rules and skills for the same task within SAME_TASK_MS. A caller that cannot name its
 * session gets the capsule, and so does any new task.
 * At most one size note is returned, and only when the capsule is over its target and its rules
 * differ from the ones the last note was about.
 * `run` is injectable so the specs need no child process.
 */
export function acknowledge({ root, task = '', actions = 'read,edit,test', rulesOnly = false, maxAgeMs, run = runSelf, now = Date.now(), home = os.homedir(), caller = null }) {
  const { hashes, missing, files } = skillHashes(root, home);
  if (missing.length) return { ok: false, problems: missing.map((rel) => `missing mandatory skill: ${rel}`) };
  const context = run(['context', task || '(no task given)', '--action', actions, ...(rulesOnly ? ['--rules-only'] : [])], root);
  if (!context.ok || !/^ready:true(?:\s|$)/.test(context.out)) {
    return { ok: false, problems: ['total-recall context did not return ready:true',
      `context exit=${context.code ?? '?'}`] };
  }
  const marker = /^ready:true[^\n]*\nTASK-SKILL-RECEIPT: ([\w-]+)\n/.exec(context.out);
  let taskSkills = [], heldSkills = {}, revision = null;
  if (marker) {
    try {
      ({ taskSkills, heldSkills, revision = null } = JSON.parse(Buffer.from(marker[1], 'base64url').toString('utf8')));
      if (changedTaskSkills(taskSkills).length) throw new Error('A selected skill changed while issuing the receipt');
    } catch (error) {
      return { ok: false, problems: [error.message] };
    }
  }
  const version = (context.out.match(/version:([0-9a-f]+)/) || [])[1] || null;
  const rules = run(['rules', 'verify'], root);
  const ruleProblems = String(rules.out || '').split('\n').filter((line) => line.startsWith('✖ '));
  // A CLI before 3.52.14 reports an out-of-date short version as a problem. The rule already
  // reverts to its full text, so it neither blocks the acknowledgement nor earns a note (R-RB6).
  const onlyStale = ruleProblems.length > 0 && ruleProblems.every((line) => /^✖ (stale|orphan) curation:/.test(line));
  if (!rules.ok && !onlyStale) return { ok: false, problems: ['total-recall rules verify failed', (rules.out || rules.err).trim().split('\n').slice(0, 5).join(' | ')] };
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
  const last = caller && !rulesOnly && revision && rulesHash ? lastCapsuleDelivery(root, caller.session, { home }) : null;
  const unchanged = Boolean((last?.full || last?.acknowledged) && last.revision === revision && last.rules_hash === rulesHash &&
    sameSkills(last.skills, hashes) && JSON.stringify(last.task_skills || []) === JSON.stringify(taskSkills) &&
    last.prompt === caller.prompt && last.compaction === caller.compaction && last.actions === actions &&
    sameTask(last.task, task) && now - last.at < SAME_TASK_MS);
  const receipt = { at: new Date(now).toISOString(), repo: root, task, actions, ready: true, capsule_version: version, rules_hash: rulesHash, capsule: unchanged ? 'unchanged' : 'printed', skills: hashes, rules_verify: 'ok',
    ...(taskSkills.length && { task_skills: taskSkills }),
    ...(Number.isFinite(maxAgeMs) && maxAgeMs > 0 ? { max_age_ms: maxAgeMs } : {}) };
  // A sandboxed tool may not be able to write to the home folder, and that must not lock it out.
  const file = writeBookkeeping(receiptPath(root, home), (target) => fs.writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 }));
  if (!file) return { ok: false, problems: [`could not write the receipt to ${receiptPath(root, home)} or the temp folder`] };
  pruneSessionStamps(home, now);
  return { ok: true, problems: [], receipt, file, skillFiles: files,
    revision, heldSkills,
    // The notice tells a reader of `context` to go and run this command, which has just happened.
    capsule: unchanged ? null : context.out.replace(/^TASK-SKILL-RECEIPT: [\w-]+\n/m, '').replace(/^PREFLIGHT: .*\n/m, '').trimEnd(),
    unchanged: unchanged ? { ageMs: now - last.at } : null,
    ...(notes.length ? { notes } : {}) };
}

const SIZE_WARNING = /^⚠ rules for \S+ use \d+ tokens/;
const sizeNotePath = (root, home) => path.join(stateDir(home), scoped('sizenote', root));

const callerPath = (root, verb, args, home) => path.join(stateDir(home), scoped(`caller-${verb}`, JSON.stringify([root, args])));
const callerClaimPath = (file, note) => `${file}.${note.id}.taken`;

/**
 * A hook is told the session and the command it starts is not, so the gate leaves a note for a
 * bare `ack` or `context` to take. Harness-neutral: any harness whose hook sends a session id works.
 */
export function noteCaller(root, session, verb, args, { home = os.homedir(), now = Date.now() } = {}) {
  const file = callerPath(root, verb, args, home);
  const pending = newestRecord(file);
  // The CLI cannot tell identical pending invocations apart, even across two turns of one session.
  const claim = pending?.id && callerClaimPath(file, pending);
  if (pending && now - pending.at <= CALLER_WINDOW_MS &&
      !(claim && (fs.existsSync(claim) || fs.existsSync(fallbackFile(claim))))) {
    if (pending.session) writeRecord(file, { at: now, session: null });
    return;
  }
  writeRecord(file, { session, at: now, id: crypto.randomUUID(), ...sessionEvents(session, home) });
}

/**
 * The session that was about to run this command, once only. A note that is old or for another
 * command is left alone and answers null, and null means the capsule gets printed, so every doubt
 * costs tokens and never a skipped capsule.
 */
export function takeCaller(root, verb, args, { home = os.homedir(), now = Date.now() } = {}) {
  const file = callerPath(root, verb, args, home);
  const note = newestRecord(file);
  if (!note?.session || !note.id || now - note.at > CALLER_WINDOW_MS) return null;
  const claim = callerClaimPath(file, note);
  // The hook may write at home while the shell command can only write in the temp directory.
  if (fs.existsSync(claim) || fs.existsSync(fallbackFile(claim))) return null;
  let claimed = false;
  writeBookkeeping(claim, target => {
    try {
      fs.writeFileSync(target, '', { mode: 0o600, flag: 'wx' });
      claimed = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  });
  return claimed && newestRecord(file)?.id === note.id ? note : null;
}

const capsulePath = (root, session, home) => path.join(stateDir(home), scoped('capsule', brainRootOf(root), session));

/** This session has just been handed a capsule with these rules and skills. */
export function recordCapsuleDelivery(root, session, { rulesHash, skills, task = '', taskSkills = [], revision, full, prompt,
  compaction, actions, acknowledged }, { home = os.homedir(), now = Date.now() } = {}) {
  writeRecord(capsulePath(root, session, home), { at: now, rules_hash: rulesHash, skills, task,
    ...(taskSkills.length && { task_skills: taskSkills }), revision, full, prompt, compaction, actions, acknowledged });
}

export function lastCapsuleDelivery(root, session, { home = os.homedir() } = {}) {
  return newestRecord(capsulePath(root, session, home));
}

const sameSkills = (saved, current) => SKILLS.every(skill => saved?.[skill] && saved[skill] === current[skill]);

function bindingMatches(root, binding, home, revision) {
  return Boolean(binding?.revision && binding.revision === revision() && sameSkills(binding.skills, skillHashes(root, home).hashes) &&
    !changedTaskSkills(binding.task_skills || []).length);
}

export function hasCurrentCapsule(root, session, { home = os.homedir(), now = Date.now(), revision = () => currentRuleRevision(root) } = {}) {
  const delivered = lastCapsuleDelivery(root, session, { home });
  return Boolean(delivered?.full && now - delivered.at < CAPSULE_REFRESH_MS &&
    delivered.compaction === sessionEvents(session, home).compaction && bindingMatches(root, delivered, home, revision));
}

/** Publish named standing only after the CLI has passed every step of the acknowledgment. */
export function completeAcknowledgment(root, caller, result, { home = os.homedir(), now = Date.now() } = {}) {
  const { receipt, revision, heldSkills } = result;
  const { session, at, prompt, compaction } = caller;
  const invalidated = 'the session received a prompt or was compacted during acknowledgment';
  if (!callerIsCurrent(caller, { home })) return invalidated;
  if (!bindingMatches(root, { ...receipt, revision }, home, () => currentRuleRevision(root))) {
    return 'rule or skill sources changed during acknowledgment';
  }
  if (!callerIsCurrent(caller, { home })) return invalidated;
  const record = { revision, skills: receipt.skills, task_skills: receipt.task_skills, prompt, compaction };
  if (!result.unchanged) {
    recordCapsuleDelivery(root, session, { ...record, rulesHash: receipt.rules_hash, task: receipt.task, taskSkills: receipt.task_skills,
      full: coversWorkingActions(receipt.actions.split(',').map(action => action.trim())), acknowledged: true, actions: receipt.actions }, { home, now });
    if (Object.keys(heldSkills).length) recordSkillRuleDelivery(root, session, heldSkills, { home, now });
  }
  // The event records are separate. Even an event after this check cannot be overwritten by ack.
  markSessionAck(root, session, { home, now: at, binding: record });
  return callerIsCurrent(caller, { home }) ? null : invalidated;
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
      if (!/^(capsule|arrival|skillrules)-/.test(name) || !name.endsWith(suffix)) continue;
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

/** Marks that Total Recall was consulted just now; read by the repository-sweep policy. */
export function touchConsult(root, { now = Date.now(), home = os.homedir() } = {}) {
  writeStamp(consultPath(root, home), now);
}

export function lastConsultMs(root, { home = os.homedir() } = {}) {
  return readStamp(consultPath(root, home));
}

/** A session id is whatever the harness sends, so it is hashed before it names a file. */
export const sessionKey = (session) => crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 16);
const scoped = (stem, root, session) => `${stem}-${rootKey(root)}${session ? `-${sessionKey(session)}` : ''}.stamp`;

const sessionAckPath = (session, home) => path.join(stateDir(home), `session-ack-${sessionKey(session)}.stamp`);
const delegatedPath = (root, home) => path.join(stateDir(home), scoped('delegated', root));

/** The command completed successfully for this session and source binding. */
export function markSessionAck(root, session, { home = os.homedir(), now = Date.now(), binding = {} } = {}) {
  const file = sessionAckPath(session, home);
  if ((newestRecord(file)?.at ?? 0) <= now) writeRecord(file, { at: now, root, ...binding });
}

/** When and where this session last acknowledged, or null. */
export function lastSessionAck(session, { home = os.homedir() } = {}) {
  const record = newestRecord(sessionAckPath(session, home));
  const compact = newestRecord(compactPath(session, home));
  return record && compact && record.compaction !== compact.id ? { ...record, voided: compact.reason } : record;
}

/**
 * Record the loss even before a first acknowledgment completes. An acknowledgment can't erase it.
 */
export function voidSessionAck(session, reason, { home = os.homedir(), now = Date.now() } = {}) {
  writeRecord(compactPath(session, home), { at: now, id: crypto.randomUUID(), reason });
}

const promptPath = (session, home) => path.join(stateDir(home), `prompt-${sessionKey(session)}.stamp`);
const compactPath = (session, home) => path.join(stateDir(home), `compact-${sessionKey(session)}.stamp`);

function sessionEvents(session, home) {
  return { prompt: newestRecord(promptPath(session, home))?.id ?? null,
    compaction: newestRecord(compactPath(session, home))?.id ?? null };
}

export function callerIsCurrent(caller, { home = os.homedir() } = {}) {
  const events = sessionEvents(caller.session, home);
  return caller.prompt === events.prompt && caller.compaction === events.compaction;
}

/** The user has just given this session an instruction. What it acknowledged before was for other work. */
export function markPrompt(session, { home = os.homedir(), now = Date.now() } = {}) {
  writeRecord(promptPath(session, home), { at: now, id: crypto.randomUUID() });
}

export function sessionHasNewPrompt(session, record, { home = os.homedir() } = {}) {
  return record.prompt !== sessionEvents(session, home).prompt;
}

/** A parent started a subagent under this repository's current rules. */
export function markDelegated(root, { home = os.homedir(), now = Date.now(), revision = currentRuleRevision(root) } = {}) {
  if (revision) writeRecord(delegatedPath(root, home), { at: now, revision });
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
 *   never acknowledged counts as delegated while a window for the repository's current rules is open.
 *   An unrelated agent starting here in that window also passes; keeping subagents unblocked wins.
 * - A session whose acknowledgement was voided by compaction or clear has no standing until it acknowledges again.
 * - If no stamp can be kept, the acknowledgement could never be recorded, so it is not required.
 */
export function sessionHasStanding(root, session, { limitMs = DEFAULT_MAX_AGE_MS, home = os.homedir(), now = Date.now(), record,
  revision = (source) => currentRuleRevision(source) } = {}) {
  if (!session) return true;
  record ??= lastSessionAck(session, { home });
  // A voided acknowledgement is this session's own loss, so a subagent window cannot cover it.
  if (record?.voided) return !canKeepStamps({ home, now });
  const own = record?.at;
  if (own) {
    if (now - own < limitMs && bindingMatches(record.root, record, home, () => revision(record.root))) return true;
  } else {
    const window = newestRecord(delegatedPath(root, home));
    if (window?.revision && now - window.at < limitMs && window.revision === revision(root)) return true;
  }
  return !canKeepStamps({ home, now });
}

/** Session stamps are one small file per session, so old ones go when anyone acknowledges. */
function pruneSessionStamps(home, now, keepMs = 7 * 24 * 60 * 60 * 1000) {
  const pattern = /^((session-ack|route|route-warned|prompt|compact)-[0-9a-f]{16}|(session-ack|route|route-warned|capsule|arrival|skillrules)-[0-9a-f]+-[0-9a-f]{16}|caller-(ack|context|check)-[0-9a-f]+)\.stamp(\.[0-9a-f-]+\.taken)?$/;
  for (const dir of stateDirs(home)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!pattern.test(name)) continue;
      const file = path.join(dir, name);
      const maxAge = name.startsWith('caller-') ? CALLER_WINDOW_MS : keepMs;
      try { if (now - fs.statSync(file).mtimeMs > maxAge) fs.rmSync(file); } catch { /* not worth stopping for */ }
    }
  }
}

export const decisionsLogPath = (home = os.homedir()) => path.join(stateDir(home), 'decisions.jsonl');

/** Append a real gate decision to the persistent decisions log (ENFORCE-R5). */
export function recordDecision(entry, { home = os.homedir(), now = Date.now() } = {}) {
  const record = { at: new Date(now).toISOString(), ...entry };
  const line = `${JSON.stringify(record)}\n`;
  return writeBookkeeping(decisionsLogPath(home), (target) => fs.appendFileSync(target, line, { mode: 0o600 })) ? record : null;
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
