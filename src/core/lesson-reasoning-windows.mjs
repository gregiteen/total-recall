import { INTERNAL_JOB_MARKER } from './internal-sessions.mjs';

// Metaharness admits the UTF-8 request before building its task context. Count the same
// reasoning envelope it submits, including the system message and separators.
export const LESSON_REASONING_MAX_BYTES = 65_536;
const envelopeBytes = (prompt, system) =>
  Buffer.byteLength(`${INTERNAL_JOB_MARKER}\n${system ? `${system}\n\n---\n\n` : ''}${prompt}`);

export function fitsLessonReasoning(prompt, system, limit = LESSON_REASONING_MAX_BYTES) {
  return envelopeBytes(prompt, system) <= limit;
}

/** Pack complete JSON records using the final rendered size, including escaping and commas. */
export function* lessonReasoningBatches(records, render, fits) {
  let batch = [];
  for (const record of records) {
    if (!fits(render([...batch, record]))) {
      if (batch.length) yield batch;
      batch = [];
      if (!fits(render([record]))) throw new Error('A lesson reasoning record exceeds the request limit');
    }
    batch.push(record);
  }
  if (batch.length) yield batch;
}

/** Maintain offsets and overlap for exact quotes at a split, including Unicode evidence. */
export function* lessonEvidenceRecords(entries, fitsRecord) {
  for (const [entry, { role, content }] of entries.entries()) {
    const record = { entry, role, offset: 0, content };
    if (fitsRecord(record)) {
      yield record;
      continue;
    }
    const characters = Array.from(content);
    let start = 0, offset = 0;
    while (start < characters.length) {
      let low = 1, high = Math.min(characters.length - start, LESSON_REASONING_MAX_BYTES);
      let end = start;
      while (low <= high) {
        const size = Math.floor((low + high) / 2);
        if (fitsRecord({ ...record, offset, content: characters.slice(start, start + size).join('') })) {
          end = start + size;
          low = size + 1;
        } else high = size - 1;
      }
      if (end === start) throw new Error('The lesson reasoning envelope leaves no room for session evidence');
      yield { ...record, offset, content: characters.slice(start, end).join('') };
      if (end === characters.length) break;
      const next = end - Math.min(512, Math.floor((end - start) / 2));
      offset += characters.slice(start, next).join('').length;
      start = next;
    }
  }
}
