import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedTaskSkills } from './task-skills.mjs';
import { isAckCommand } from './preflight-gate.mjs';
import {
  forgetCapsuleDeliveries, lastPromptMs, markSessionAck, receiptPath, recordCapsuleDelivery,
  recordSkillRuleDelivery, sessionKey, skillHashes, voidSessionAck,
} from './preflight-receipt.mjs';
import { fallbackFile, findRoot, stateDir, writeBookkeeping } from './preflight-stamps.mjs';

const digest = text => crypto.createHash('sha256').update(text).digest('hex');
const deliveryPath = (session, home, harness) => path.join(stateDir(home), harness + '-delivery-' + sessionKey(session) + '.stamp');
const validHarness = harness => typeof harness === 'string' && /^[a-z][a-z0-9-]*$/.test(harness);
const pilotCli = fileURLToPath(new URL('../../bin/total-recall.mjs', import.meta.url));
// The native Bash hook elides the middle of large results. Leave room for framing
// and keep the remainder available for an independently verified acknowledgment.
const MAX_CHUNK_BYTES = 7000;

export function rewriteNativeAcknowledgment(command) {
  if (!isAckCommand(command) || !/^\/[\w./-]+$/.test(pilotCli)) return null;
  return command.replace(/^(\s*(?:cd[ \t]+[^;&|]+[ \t]*&&\s*)?)(?:npx[ \t]+)?(?:total-recall|node[ \t]+\S*bin\/total-recall\.mjs)(?=[ \t])/,
    (_, prefix) => prefix + 'node ' + pilotCli);
}

export function readNativeDelivery(session, { home = os.homedir(), harness = 'codex' } = {}) {
  if (!session || !validHarness(harness)) return null;
  const file = deliveryPath(session, home, harness);
  const records = [file, fallbackFile(file)].flatMap(target => {
    try { return [JSON.parse(fs.readFileSync(target, 'utf8'))]; }
    catch { return []; }
  });
  return records.sort((a, b) => b.at - a.at)[0] || null;
}

function storeDelivery(session, state, home, harness) {
  return writeBookkeeping(deliveryPath(session, home, harness), target => {
    const staging = target + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(staging, JSON.stringify({ ...state, at: Date.now() }), { mode: 0o600 });
      fs.renameSync(staging, target);
    } finally { fs.rmSync(staging, { force: true }); }
  });
}

/** Only an installed native lifecycle hook activates this path. */
export function startNativeDelivery(session, source, { home = os.homedir(), harness = 'codex' } = {}) {
  if (!session || !validHarness(harness) || !['startup', 'resume', 'fork', 'clear', 'compact'].includes(source)) return false;
  const before = readNativeDelivery(session, { home, harness });
  // Resuming or forking may expose history this host has not confirmed. Start a clean
  // session before changing its trusted instructions.
  const requiresFresh = ['resume', 'fork'].includes(source) || (source === 'compact' && before?.requiresFresh === true);
  const prior = source === 'compact' ? before?.pending?.retained || before?.retained || before?.beforeCompaction : undefined;
  forgetCapsuleDeliveries(session, { home });
  voidSessionAck(session, source, { home });
  return Boolean(storeDelivery(session, { generation: crypto.randomUUID(), requiresFresh, beforeCompaction: prior }, home, harness));
}

export function planNativeAcknowledgment(plan, current, state, session, skills) {
  const host = { session, generation: state.generation };
  const known = state.retained || state.beforeCompaction;
  if (state.requiresFresh || (known && JSON.stringify(known.skills) !== JSON.stringify(skills))) {
    return { mode: 'replace' };
  }
  if (state.beforeCompaction && plan(current, {
    ...host, generation: known.generation, retained: known,
  }).mode === 'replace') return { mode: 'replace' };
  return plan(current, { ...host, retained: state.retained });
}

export function beginNativeAcknowledgment(session, toolUseId, { continuation = false, home = os.homedir(), harness = 'codex' } = {}) {
  const state = readNativeDelivery(session, { home, harness });
  if (!state) return null;
  voidSessionAck(session, 'native-ack-pending', { home });
  const activeToolUseId = continuation && (!state.pending || state.pending.token) ? null : toolUseId || null;
  const requiresFresh = state.requiresFresh || (!continuation && Boolean(state.pending));
  const saved = storeDelivery(session, { ...state, requiresFresh, activeToolUseId }, home, harness);
  return { harness, generation: state.generation, toolUseId: saved ? activeToolUseId : null };
}

function splitBody(body) {
  const remaining = Buffer.from(body);
  const chunks = [];
  let offset = 0;
  while (remaining.length - offset > MAX_CHUNK_BYTES) {
    const cutoff = offset + MAX_CHUNK_BYTES;
    const newline = remaining.lastIndexOf(10, cutoff - 1);
    let end = newline > offset + MAX_CHUNK_BYTES / 2 ? newline + 1 : cutoff;
    while ((remaining[end] & 0xc0) === 0x80) end -= 1;
    chunks.push(remaining.toString('utf8', offset, end));
    offset = end;
  }
  chunks.push(remaining.toString('utf8', offset));
  return chunks;
}

function stageChunk(session, state, pending, toolUseId, home, harness) {
  const { chunks, index, mode } = pending;
  const token = crypto.randomUUID();
  const body = chunks[index];
  const remaining = index + 1 < chunks.length;
  const header = 'Total Recall acknowledgment (' + mode + ')'
    + (chunks.length > 1 ? ' — part ' + (index + 1) + ' of ' + chunks.length : '');
  const block = header + '\nTR-ACK-BEGIN ' + token + '\n' + body + '\nTR-ACK-END ' + token
    + (remaining ? '\nContinue reading with `total-recall tr-preflight --ack --continue` before running other tools.' : '');
  const proof = { ...pending, token, bodyHash: digest(body), bodyBytes: Buffer.byteLength(body), toolUseId };
  return storeDelivery(session, { ...state, pending: proof }, home, harness) ? block : null;
}

export function stageNativeAcknowledgment({ session, generation, toolUseId, result, harness = 'codex' }, { home = os.homedir() } = {}) {
  const state = readNativeDelivery(session, { home, harness });
  if (!state || state.generation !== generation || state.requiresFresh || !toolUseId || state.activeToolUseId !== toolUseId) return null;
  const { receipt, delivery, heldSkills } = result;
  const body = [delivery.text, delivery.supporting].filter(Boolean).join('\n\n---\n\n');
  const pending = { chunks: splitBody(body), mode: delivery.mode, index: 0, receipt, heldSkills,
    retained: { ...delivery.receipt, skills: receipt.skills } };
  return stageChunk(session, state, pending, toolUseId, home, harness);
}

export function continueNativeAcknowledgment({ session, generation, toolUseId, harness = 'codex' }, { home = os.homedir() } = {}) {
  const state = readNativeDelivery(session, { home, harness });
  const pending = state?.pending;
  if (!pending || pending.token || state.generation !== generation || state.requiresFresh ||
      !toolUseId || state.activeToolUseId !== toolUseId ||
      lastPromptMs(session, { home }) > Date.parse(pending.receipt.at)) return null;
  return stageChunk(session, state, pending, toolUseId, home, harness);
}

function responseText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter(item => item?.type === 'text').map(item => item.text || '').join('\n');
  return value ? responseText(value.content || value.output) : '';
}

export function confirmNativeAcknowledgment({ session, toolUseId, cwd, toolResponse, harness = 'codex' }, { home = os.homedir() } = {}) {
  const state = readNativeDelivery(session, { home, harness });
  const pending = state?.pending;
  if (!pending?.token || !toolUseId || pending.toolUseId !== toolUseId ||
      state.activeToolUseId !== toolUseId || findRoot(cwd) !== pending.receipt.repo) return false;
  const { token, receipt, heldSkills, retained, bodyHash } = pending;
  if (lastPromptMs(session, { home }) > Date.parse(receipt.at) || changedTaskSkills(receipt.task_skills || []).length) return false;
  if (JSON.stringify(skillHashes(receipt.repo, home).hashes) !== JSON.stringify(receipt.skills)) return false;
  const output = responseText(toolResponse);
  const start = 'TR-ACK-BEGIN ' + token + '\n';
  const end = '\nTR-ACK-END ' + token;
  let text = output;
  if (!text.includes(start)) {
    // Structured ack output is the final JSON line in the shell tool result.
    try { text = JSON.parse(output.trimEnd().split('\n').at(-1)).capsule || ''; }
    catch { return false; }
  }
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  if (to < 0 || digest(text.slice(from + start.length, to)) !== bodyHash) return false;

  const current = readNativeDelivery(session, { home, harness });
  if (current?.generation !== state.generation || current.activeToolUseId !== toolUseId ||
      current.pending?.token !== token) return false;
  if (pending.index + 1 < pending.chunks.length) {
    return Boolean(storeDelivery(session, { ...state, pending: {
      ...pending, index: pending.index + 1, token: null, toolUseId: null,
    } }, home, harness));
  }
  const file = writeBookkeeping(receiptPath(receipt.repo, home), target => {
    fs.writeFileSync(target, JSON.stringify(receipt) + '\n', { mode: 0o600 });
  });
  if (!file) return false;
  recordCapsuleDelivery(receipt.repo, session, {
    rulesHash: receipt.rules_hash, skills: receipt.skills, task: receipt.task, taskSkills: receipt.task_skills,
  }, { home });
  if (Object.keys(heldSkills).length) recordSkillRuleDelivery(receipt.repo, session, heldSkills, { home });
  if (!storeDelivery(session, { generation: state.generation, retained }, home, harness)) return false;
  markSessionAck(receipt.repo, session, { home });
  return true;
}

