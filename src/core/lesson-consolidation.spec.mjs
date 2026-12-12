import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tickLessons } from './lessons.mjs';
import { consolidateLessonReviews } from './lesson-consolidation.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';
import { readLessonEntries, countLessonTurns } from './lesson-sessions.mjs';

it('preserves all contiguous evidence, previews without writes and cancels only after replacement', async () => {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'lesson-consolidation-'));
  try {
    const file = path.join(brain, 'transcript.jsonl');
    fs.writeFileSync(file, Array.from({length: 4}, (_,i) => [{role:'user',content:`Question ${i+1}`},{role:'assistant',content:`Answer ${i+1}`}]).flat().map(row => JSON.stringify(row)).join('\n'));
    tickLessons({brainDir:brain, sessionId:'s', transcriptPath:file, interval:1, event:'SessionEnd', env:{}});
    const preview = await consolidateLessonReviews(brain);
    expect(preview.originals).toBe(4); expect(preview.replacements).toBe(1);
    expect(listTasks(resolveQueueDir(brain),{status:'pending'})).toHaveLength(4);
    const applied = await consolidateLessonReviews(brain,{apply:true});
    expect(applied.results[0].cancelled).toHaveLength(4); expect(applied.results[0].failures).toEqual([]);
    const pending = listTasks(resolveQueueDir(brain),{status:'pending'});
    expect(pending).toHaveLength(1); expect(pending[0].payload.sourceSlugs).toHaveLength(4);
    expect(countLessonTurns(readLessonEntries(pending[0].payload.sessionPath))).toBe(4);
    expect(fs.readFileSync(pending[0].payload.sessionPath,'utf8')).toContain('Answer 4');
    expect((await consolidateLessonReviews(brain)).originals).toBe(0);
  } finally { fs.rmSync(brain,{recursive:true,force:true}); }
});
