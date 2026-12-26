import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedTaskSkills } from './task-skills.mjs';
import { currentRuleRevision } from './rule-source.mjs';
import {
  lastPromptMs, markSessionAck, markSessionAckPending, receiptPath,
  recordCapsuleDelivery, recordSkillRuleDelivery, sessionKey, skillHashes, touchProjectDocs,
} from './preflight-receipt.mjs';
import { fallbackFile, stateDir, writeBookkeeping } from './preflight-stamps.mjs';

// Antigravity run_command middle-truncates stdout above ~10KB.
// Keep each delivered part well under that threshold, leaving room for framing.
export const AGY_MAX_INLINE_BYTES = 8000;
export const AGY_MAX_CHUNK_BYTES = AGY_MAX_INLINE_BYTES;
// Non-Antigravity harnesses receive tool output intact: the capsule is delivered inline up to
// this guard (a pathological capsule pages instead). Paging costs one gated round-trip per part.
export const INLINE_CAP_BYTES = 1024 * 1024;

export const agyDeliveryPath = (session, home = os.homedir()) =>
  path.join(stateDir(home), `agy-delivery-${sessionKey(session)}.stamp`);

export function agyEnvSession(env = process.env) {
  const id = String(env?.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  return id || null;
}

export function splitAgyBody(body, maxBytes = AGY_MAX_CHUNK_BYTES, json = false) {
  if (json) {
    // Account for escaping on the wire. Iterating code points keeps surrogate pairs intact.
    const parts = [];
    let part = '', bytes = 0;
    for (const char of body) {
      const cost = Buffer.byteLength(JSON.stringify(char)) - 2;
      if (bytes + cost > maxBytes) {
        parts.push(part);
        part = '';
        bytes = 0;
      }
      part += char;
      bytes += cost;
    }
    return [...parts, part];
  }
  const remaining = Buffer.from(String(body || ''), 'utf8');
  if (remaining.length <= maxBytes) return [remaining.toString('utf8')];
  const chunks = [];
  let offset = 0;
  while (remaining.length - offset > maxBytes) {
    const cutoff = offset + maxBytes;
    const newline = remaining.lastIndexOf(10, cutoff - 1);
    let end = newline > offset + Math.floor(maxBytes / 2) ? newline + 1 : cutoff;
    // Never split a multi-byte UTF-8 sequence.
    while (end > offset && (remaining[end] & 0xc0) === 0x80) end -= 1;
    if (end <= offset) end = cutoff;
    chunks.push(remaining.toString('utf8', offset, end));
    offset = end;
  }
  if (offset < remaining.length) chunks.push(remaining.toString('utf8', offset));
  return chunks;
}

function storeAgyDelivery(session, record, home) {
  return writeBookkeeping(agyDeliveryPath(session, home), target => {
    const staging = `${target}.${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(staging, JSON.stringify(record), { mode: 0o600 });
      fs.renameSync(staging, target);
    } finally {
      fs.rmSync(staging, { force: true });
    }
  });
}

export function readAgyPending(session, { home = os.homedir() } = {}) {
  if (!session) return null;
  const file = agyDeliveryPath(session, home);
  const records = [file, fallbackFile(file)].flatMap(target => {
    try { return [JSON.parse(fs.readFileSync(target, 'utf8'))]; }
    catch { return []; }
  });
  const newest = records.sort((a, b) => (b.at || 0) - (a.at || 0))[0] || null;
  if (!newest || newest.complete || !Array.isArray(newest.chunks) || newest.chunks.length < 2) return null;
  if (!Number.isInteger(newest.nextPart) || newest.nextPart < 2 || newest.nextPart > newest.chunks.length) return null;
  return newest;
}

export function clearAgyDelivery(session, { home = os.homedir(), now = Date.now() } = {}) {
  if (!session) return;
  const file = agyDeliveryPath(session, home);
  for (const target of [file, fallbackFile(file)]) {
    try { fs.rmSync(target, { force: true }); } catch { /* handled below */ }
  }
  // If a primary copy survived (e.g. unwritable parent), shadow it with a newer complete marker.
  if (readAgyPending(session, { home })) {
    storeAgyDelivery(session, { at: now, complete: true }, home);
  }
}

export function formatAgyPart(chunk, part, totalParts, complete) {
  const header = `Total Recall preflight capsule — part ${part} of ${totalParts}`;
  const footer = complete
    ? `--- END PART ${part} OF ${totalParts} ---\n✔ tr-preflight complete — all ${totalParts} parts delivered; preflight standing is now active.`
    : `--- END PART ${part} OF ${totalParts} ---\nDo not run other tools yet (parts ${part + 1}..${totalParts} unread). Read the next part with:\n  total-recall tr-preflight --ack --part ${part + 1}`;
  return `${header}\n\n${chunk}\n\n${footer}`;
}

/**
 * Stage a multi-part Antigravity preflight delivery. Part 1 is returned immediately;
 * standing and the repository receipt stay withheld until the final part is delivered.
 */
export function stageAgyAcknowledgment({
  root, session, body, result, home = os.homedir(), now = Date.now(), maxChunkBytes = AGY_MAX_CHUNK_BYTES, json = false,
}) {
  if (!session) return { ok: false, problems: ['Antigravity paged preflight delivery requires a session id.'] };
  const chunks = splitAgyBody(body, maxChunkBytes, json);
  if (chunks.length < 2) {
    return { ok: false, problems: ['Capsule fits in a single part; no staging needed.'] };
  }
  const heldSkills = result.deferredSessionDelivery?.heldSkills || result.heldSkills || {};
  const record = {
    at: now,
    root,
    session,
    chunks,
    totalParts: chunks.length,
    nextPart: 2,
    receipt: result.receipt,
    heldSkills,
    sourceRevision: result.receipt?.source_revision || null,
  };
  if (!storeAgyDelivery(session, record, home)) {
    return { ok: false, problems: ['Could not store pending Antigravity preflight delivery state.'] };
  }
  markSessionAckPending(root, session, { home, now, reason: 'agy-ack-pending' });
  return {
    ok: true,
    complete: false,
    part: 1,
    totalParts: chunks.length,
    nextPart: 2,
    text: formatAgyPart(chunks[0], 1, chunks.length, false),
  };
}

/**
 * Deliver the next sequential part of a staged Antigravity preflight acknowledgment.
 * Refuses out-of-order/skipped parts, stale prompts, or changed rules/skills (fail-closed).
 */
export function deliverAgyPart({
  root, session, requestedPart = null, continueNext = false, home = os.homedir(), now = Date.now(),
}) {
  const pending = readAgyPending(session, { home });
  if (!pending) {
    return { ok: false, problems: ['There is no pending Antigravity preflight delivery for this session. Run --ack again.'] };
  }
  if (pending.root !== root) {
    return { ok: false, problems: [`Pending Antigravity preflight delivery belongs to ${pending.root}, not ${root}. Run --ack again in this directory.`] };
  }
  const failAndClear = problem => {
    clearAgyDelivery(session, { home, now });
    return { ok: false, problems: [problem] };
  };
  if (lastPromptMs(session, { home }) > Date.parse(pending.receipt?.at || 0)) {
    return failAndClear('A new instruction arrived before all preflight parts were read. Run --ack again.');
  }
  if (changedTaskSkills(pending.receipt?.task_skills || []).length) {
    return failAndClear('A matched task skill changed before all preflight parts were read. Run --ack again.');
  }
  if (pending.sourceRevision && currentRuleRevision(root) !== pending.sourceRevision) {
    return failAndClear('Rule sources changed before all preflight parts were read. Run --ack again.');
  }
  if (JSON.stringify(skillHashes(root, home).hashes) !== JSON.stringify(pending.receipt?.skills)) {
    return failAndClear('Mandatory or repository skills changed before all preflight parts were read. Run --ack again.');
  }

  const part = continueNext ? pending.nextPart : Number(requestedPart);
  if (!Number.isInteger(part) || part < 1 || part > pending.totalParts) {
    return {
      ok: false,
      problems: [`Invalid preflight part "${requestedPart}". Expected part ${pending.nextPart} of ${pending.totalParts}. Run: total-recall tr-preflight --ack --part ${pending.nextPart}`],
    };
  }
  if (part !== pending.nextPart) {
    return {
      ok: false,
      problems: [`Preflight parts must be read in order (cannot skip to part ${part}). Part ${pending.nextPart} of ${pending.totalParts} is next. Run: total-recall tr-preflight --ack --part ${pending.nextPart}`],
    };
  }

  const chunk = pending.chunks[part - 1];
  const isFinal = part === pending.totalParts;
  if (!isFinal) {
    const updated = { ...pending, nextPart: part + 1, at: now };
    if (!storeAgyDelivery(session, updated, home)) {
      return { ok: false, problems: ['Could not advance Antigravity preflight delivery state. Retry the same part.'] };
    }
    markSessionAckPending(root, session, { home, now, reason: 'agy-ack-pending' });
    return {
      ok: true,
      complete: false,
      part,
      totalParts: pending.totalParts,
      nextPart: part + 1,
      text: formatAgyPart(chunk, part, pending.totalParts, false),
    };
  }

  const receipt = { ...pending.receipt, at: new Date(now).toISOString(), capsule: 'paged' };
  const file = writeBookkeeping(receiptPath(root, home), target => {
    fs.writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  });
  if (!file) {
    return { ok: false, problems: [`Could not write the receipt to ${receiptPath(root, home)} or the temp folder.`] };
  }
  recordCapsuleDelivery(root, session, {
    rulesHash: receipt.rules_hash,
    skills: receipt.skills,
    task: receipt.task,
    taskSkills: receipt.task_skills || [],
    sourceRevision: pending.sourceRevision || undefined,
    attentionHash: receipt.attention_hash,
  }, { home, now });
  if (Object.keys(pending.heldSkills || {}).length) {
    recordSkillRuleDelivery(root, session, pending.heldSkills, { home, now });
  }
  clearAgyDelivery(session, { home, now });
  markSessionAck(root, session, {
    home,
    now,
    sourceRevision: pending.sourceRevision || undefined,
    rules: receipt.rules,
    ruleGenerations: receipt.rule_generations,
    task: receipt.task,
    actions: receipt.actions,
  });
  touchProjectDocs(root, session, { home });
  return {
    ok: true,
    complete: true,
    part,
    totalParts: pending.totalParts,
    nextPart: null,
    receipt,
    file,
    text: formatAgyPart(chunk, part, pending.totalParts, true),
  };
}
