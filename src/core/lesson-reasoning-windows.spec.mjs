import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fitsLessonReasoning, lessonEvidenceRecords, lessonReasoningBatches } from './lesson-reasoning-windows.mjs';
import { readLessonEntries } from './lesson-sessions.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';

describe('lesson reasoning windows', () => {
  it('preserves an entry larger than the old rejected requests, including Unicode and JSON escapes', () => {
    const content = ('始🧪 "\n\\ evidence ').repeat(8_000);
    const system = 'Inspect the submitted evidence.';
    const render = records => JSON.stringify({ evidence: records });
    const fits = prompt => fitsLessonReasoning(prompt, system);
    const entries = [{ role: 'user', content }, { role: 'assistant', content: 'last entry' }];
    const records = lessonEvidenceRecords(entries, record => fits(render([record])));
    const windows = [...lessonReasoningBatches(records, render, fits)];
    expect(Buffer.byteLength(render(entries))).toBeGreaterThan(117_204);
    expect(windows.length).toBeGreaterThan(2);
    expect(windows.every(window => fits(render(window)))).toBe(true);
    let restored = '';
    for (const record of windows.flat().filter(row => row.entry === 0)) {
      expect(record.offset).toBeLessThanOrEqual(restored.length);
      const overlap = restored.length - record.offset;
      expect(record.content.slice(0, overlap)).toBe(restored.slice(record.offset));
      restored += record.content.slice(overlap);
    }
    expect(restored).toBe(content);
    expect(windows.flat().at(-1)).toEqual({ entry: 1, role: 'assistant', offset: 0, content: 'last entry' });
  });

  it('measures the envelope and refuses to emit an oversized record', () => {
    expect(fitsLessonReasoning('a'.repeat(65_536), '')).toBe(false);
    expect(() => [...lessonReasoningBatches(['x'.repeat(65_536)], JSON.stringify, prompt => fitsLessonReasoning(prompt, 'system'))])
      .toThrow('exceeds the request limit');
  });

  it.runIf(Boolean(process.env.TR_RRB10_RETAINED_BRAIN))('round-trips actual retained snapshots for the oversize failure cohort', () => {
    const brain = process.env.TR_RRB10_RETAINED_BRAIN;
    const rejected = listTasks(resolveQueueDir(brain), { status: 'failed' })
      .filter(task => task.executor === 'lesson-review' && task.last_error?.includes('limit is 65536'));
    expect(rejected.length).toBeGreaterThanOrEqual(29);
    let retained = 0, views = 0;
    for (const { slug } of rejected) {
      const snapshot = path.join(brain, 'lesson-reviews', `${slug}.jsonl`);
      if (!fs.existsSync(snapshot)) continue;
      const entries = readLessonEntries(snapshot);
      const render = evidence => JSON.stringify({ evidence });
      const fits = prompt => fitsLessonReasoning(prompt, 'Review all submitted evidence.');
      const reconstructed = Array(entries.length).fill('');
      const records = lessonEvidenceRecords(entries, record => fits(render([record])));
      for (const window of lessonReasoningBatches(records, render, fits)) {
        expect(fits(render(window))).toBe(true);
        for (const record of window) {
          const prior = reconstructed[record.entry];
          const overlap = prior.length - record.offset;
          expect(overlap).toBeGreaterThanOrEqual(0);
          expect(record.content.slice(0, overlap)).toBe(prior.slice(record.offset));
          reconstructed[record.entry] = prior + record.content.slice(overlap);
        }
        views++;
      }
      expect(reconstructed.every((content, index) => content === entries[index].content)).toBe(true);
      retained++;
    }
    expect(retained).toBeGreaterThan(0);
    console.log(JSON.stringify({ rejected: rejected.length, retained, views }));
  });
});
