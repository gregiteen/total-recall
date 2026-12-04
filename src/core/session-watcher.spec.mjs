import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import fs from 'fs';
import path from 'path';
import os from 'os';
import { INTERNAL_SESSION_ROW } from './internal-sessions.mjs';
import { addTask, cancelTask, resolveQueueDir } from './task-envelope.mjs';
import { enqueueSessionReviews, LESSON_PAUSE_CANCELLATION, replayCancelledReviews } from './lessons.mjs';
import { dispatchTask } from './task-executors.mjs';
import {
  createSessionEntry,
  parseClaudeCode,
  parseCodex,
  parseGeminiCli,
  parseAntigravity,
  parseCursor,
  writeSession,
  scanAndIngest,
  contentFingerprint,
  deduplicateByContent,
  loadSeenHashes,
} from './session-watcher.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tr-session-'));
}

describe('createSessionEntry', () => {
  it('creates a valid session entry with defaults', () => {
    const entry = createSessionEntry({ content: 'test' });
    expect(entry.id).toBeTruthy();
    expect(entry.parentId).toBeNull();
    expect(entry.type).toBe('observation');
    expect(entry.content).toBe('test');
    expect(entry.role).toBe('assistant');
    expect(entry.source).toBe('unknown');
    expect(entry.ts).toBeTruthy();
  });

  it('respects all provided fields', () => {
    const entry = createSessionEntry({
      id: 'custom-id',
      parentId: 'parent-1',
      type: 'task',
      ts: '2026-05-17T10:00:00Z',
      content: 'do the thing',
      role: 'user',
      source: 'claude-code',
    });
    expect(entry.id).toBe('custom-id');
    expect(entry.parentId).toBe('parent-1');
    expect(entry.type).toBe('task');
    expect(entry.role).toBe('user');
    expect(entry.source).toBe('claude-code');
  });
});

describe('Claude Code Adapter', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses JSONL with string content', () => {
    const file = path.join(dir, 'session.jsonl');
    const lines = [
      JSON.stringify({ role: 'user', content: 'Fix the bug', timestamp: '2026-05-17T10:00:00Z' }),
      JSON.stringify({ role: 'assistant', content: 'I will fix it', timestamp: '2026-05-17T10:01:00Z' }),
    ];
    fs.writeFileSync(file, lines.join('\n'));

    const entries = parseClaudeCode(file);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('task');
    expect(entries[0].role).toBe('user');
    expect(entries[0].content).toBe('Fix the bug');
    expect(entries[0].source).toBe('claude-code');
    expect(entries[1].type).toBe('observation');
    expect(entries[1].role).toBe('assistant');
    expect(entries[1].parentId).toBe(entries[0].id);
  });

  it('parses content blocks (array format)', () => {
    const file = path.join(dir, 'session.jsonl');
    const lines = [
      JSON.stringify({
        role: 'assistant',
        content: [
          { type: 'text', text: 'Here is the code' },
          { type: 'image', data: 'base64...' },
          { type: 'text', text: 'and here is more' },
        ],
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'));

    const entries = parseClaudeCode(file);
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('Here is the code\nand here is more');
  });

  it('handles tool_use messages', () => {
    const file = path.join(dir, 'session.jsonl');
    const lines = [
      JSON.stringify({
        role: 'assistant',
        content: 'Reading file',
        tool_use: { name: 'read_file', input: { path: '/foo.js' } },
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'));

    const entries = parseClaudeCode(file);
    expect(entries[0].type).toBe('tool_call');
    expect(entries[0].content).toContain('[tool: read_file]');
  });

  it('skips malformed lines gracefully', () => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, 'not json\n{"role":"user","content":"ok"}\n{broken\n');

    const entries = parseClaudeCode(file);
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('ok');
  });
});

describe('Codex Adapter', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses Codex JSONL with tool_calls', () => {
    const file = path.join(dir, 'rollout-abc.jsonl');
    const lines = [
      JSON.stringify({ role: 'user', content: 'Deploy v2', ts: '2026-05-17T10:00:00Z' }),
      JSON.stringify({
        role: 'assistant',
        content: 'Deploying...',
        tool_calls: [{ function: { name: 'run_command' } }],
        ts: '2026-05-17T10:01:00Z',
      }),
    ];
    fs.writeFileSync(file, lines.join('\n'));

    const entries = parseCodex(file);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('task');
    expect(entries[1].type).toBe('tool_call');
    expect(entries[1].content).toContain('[tools: run_command]');
    expect(entries[1].source).toBe('codex');
  });

  it('handles message field fallback', () => {
    const file = path.join(dir, 'rollout-def.jsonl');
    fs.writeFileSync(file, JSON.stringify({ role: 'assistant', message: 'Done.' }) + '\n');

    const entries = parseCodex(file);
    expect(entries[0].content).toBe('Done.');
  });
});

describe('Gemini CLI Adapter', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses JSON with messages[] array', () => {
    const file = path.join(dir, 'chat.json');
    fs.writeFileSync(file, JSON.stringify({
      messages: [
        { role: 'user', parts: [{ text: 'Hello' }], timestamp: '2026-05-17T10:00:00Z' },
        { role: 'model', parts: [{ text: 'Hi there' }], timestamp: '2026-05-17T10:01:00Z' },
      ],
    }));

    const entries = parseGeminiCli(file);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('task');
    expect(entries[0].role).toBe('user');
    expect(entries[0].content).toBe('Hello');
    expect(entries[1].role).toBe('assistant'); // model → assistant
    expect(entries[1].source).toBe('gemini-cli');
  });

  it('handles history[] fallback', () => {
    const file = path.join(dir, 'chat.json');
    fs.writeFileSync(file, JSON.stringify({
      history: [
        { role: 'user', content: 'Test', parts: 'inline text' },
      ],
    }));

    const entries = parseGeminiCli(file);
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('inline text');
  });

  it('returns empty array for invalid JSON', () => {
    const file = path.join(dir, 'bad.json');
    fs.writeFileSync(file, 'not json');
    expect(parseGeminiCli(file)).toEqual([]);
  });
});

describe('Antigravity Adapter', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses overview.txt with role heuristics', () => {
    const file = path.join(dir, 'overview.txt');
    fs.writeFileSync(file, [
      'USER: Fix the deployment script',
      'Model called view_file on deploy.mjs',
      'TOOL: ran npm test',
      'Model fixed the issue',
    ].join('\n'));

    const entries = parseAntigravity(file);
    expect(entries).toHaveLength(4);
    expect(entries[0].type).toBe('task');
    expect(entries[0].role).toBe('user');
    expect(entries[2].type).toBe('tool_call');
    expect(entries[2].role).toBe('tool');
    expect(entries[3].type).toBe('observation');
    expect(entries[3].source).toBe('antigravity');
  });

  it('parses transcript.jsonl with real-time turns and tag stripping', () => {
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nWhy is nothing synced?\n</USER_REQUEST>',
        timestamp: '2026-05-17T10:00:00Z',
      }),
      JSON.stringify({
        source: 'MODEL',
        type: 'RESPONSE',
        content: 'Let me look into it.',
        timestamp: '2026-05-17T10:01:00Z',
      }),
      JSON.stringify({
        source: 'SYSTEM',
        type: 'TOOL_RESULT',
        content: 'ignored step',
      }),
    ].join('\n'));

    const entries = parseAntigravity(file);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('task');
    expect(entries[0].role).toBe('user');
    expect(entries[0].content).toBe('Why is nothing synced?');
    expect(entries[0].ts).toBe('2026-05-17T10:00:00Z');
    expect(entries[1].type).toBe('observation');
    expect(entries[1].role).toBe('assistant');
    expect(entries[1].content).toBe('Let me look into it.');
  });
});

describe('Cursor Adapter', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('parses Cursor JSONL', () => {
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ role: 'user', content: 'Add tests', ts: '2026-05-17T10:00:00Z' }),
      JSON.stringify({ role: 'assistant', content: 'Adding tests now', ts: '2026-05-17T10:01:00Z' }),
    ].join('\n'));

    const entries = parseCursor(file);
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('task');
    expect(entries[1].source).toBe('cursor');
  });
});

describe('writeSession', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('writes entries as JSONL', () => {
    const sessionsDir = path.join(dir, 'sessions');
    const entries = [
      createSessionEntry({ content: 'Hello', role: 'user', type: 'task' }),
      createSessionEntry({ content: 'Hi', role: 'assistant' }),
    ];

    const result = writeSession(entries, sessionsDir, '/fake/source/file.jsonl');
    expect(result).toBeTruthy();
    expect(fs.existsSync(result)).toBe(true);

    const lines = fs.readFileSync(result, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.content).toBe('Hello');
  });

  it('deduplicates: same source file is not ingested twice', () => {
    const sessionsDir = path.join(dir, 'sessions');
    const entries = [createSessionEntry({ content: 'test' })];

    const first = writeSession(entries, sessionsDir, '/fake/source.jsonl');
    const second = writeSession(entries, sessionsDir, '/fake/source.jsonl');

    expect(first).toBeTruthy();
    expect(second).toBeNull(); // already ingested
  });

  it('overwrites session file if entries grow/change', () => {
    const sessionsDir = path.join(dir, 'sessions');
    const sourceFile = '/fake/source.jsonl';
    const entries1 = [createSessionEntry({ content: 'Hello', role: 'user', type: 'task' })];
    const first = writeSession(entries1, sessionsDir, sourceFile);
    expect(first).toBeTruthy();

    // Now write again with an additional entry (growing session)
    const entries2 = [
      entries1[0],
      createSessionEntry({ content: 'Hi there', role: 'assistant' }),
    ];
    const second = writeSession(entries2, sessionsDir, sourceFile);
    expect(second).toBeTruthy(); // should NOT be null, since content has changed!

    const lines = fs.readFileSync(second, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
  });

  it('returns null for empty entries', () => {
    const sessionsDir = path.join(dir, 'sessions');
    expect(writeSession([], sessionsDir, '/fake/source.jsonl')).toBeNull();
  });
});

describe('scanAndIngest', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('reports not-found for missing source directories', () => {
    const sessionsDir = path.join(dir, 'sessions');
    const result = scanAndIngest(sessionsDir, { enabledSources: ['nonexistent-ide'] });
    expect(result.ingested).toBe(0);
    expect(result.sources).toEqual([]);
  });

  describe('unchanged transcripts', () => {
    let home, sessionsDir, transcript, scan, watch, reads;
    const line = text => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
    const internalPrompt = `Requester: the operator.\n${'fixture '.repeat(900)}\nRequested task:\nYou are a Session Post-Mortem Analyst for an AI memory system called Total Recall.`;
    beforeEach(async () => {
      home = path.join(dir, 'home');
      transcript = path.join(home, '.claude', 'projects', 'p', 'one.jsonl');
      sessionsDir = path.join(dir, 'sessions');
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, line('Use tabs.'));
      // SOURCES resolves the home directory at import time.
      vi.stubEnv('HOME', home);
      vi.resetModules();
      vi.spyOn(os, 'homedir').mockReturnValue(home);
      const fresh = await import('./session-watcher.mjs');
      scan = opts => fresh.scanAndIngest(sessionsDir, { enabledSources: ['claude-code'], ...opts });
      watch = () => fresh.startWatching(sessionsDir, { enabledSources: ['claude-code'] });
      const read = vi.spyOn(fs, 'readFileSync');
      reads = () => { const n = read.mock.calls.filter(([file]) => file === transcript).length; read.mockClear(); return n; };
    });
    afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.resetModules(); });
    const saved = () => fs.readdirSync(sessionsDir).map(name => fs.readFileSync(path.join(sessionsDir, name), 'utf8')).join('');

    it('reads a transcript once while it does not change', () => {
      expect(scan().ingested).toBe(1);
      expect(reads()).toBeGreaterThan(0);
      expect(scan().ingested).toBe(0);
      expect(reads()).toBe(0);
    });

    it('reads a changed transcript again and saves what was added', () => {
      scan(); reads();
      fs.appendFileSync(transcript, line('Never use spaces.'));
      expect(scan().ingested).toBe(1);
      expect(reads()).toBeGreaterThan(0);
      expect(saved()).toContain('Never use spaces.');
    });

    it('rebuilds a session file that was removed', () => {
      scan(); reads();
      for (const name of fs.readdirSync(sessionsDir)) fs.unlinkSync(path.join(sessionsDir, name));
      expect(scan().ingested).toBe(1);
      expect(saved()).toContain('Use tabs.');
    });

    it('retries a transcript that failed to read', () => {
      const real = fs.readFileSync.getMockImplementation?.();
      fs.readFileSync.mockImplementationOnce(() => { throw new Error('disk error'); });
      expect(scan().ingested).toBe(0);
      if (real) fs.readFileSync.mockImplementation(real);
      expect(scan().ingested).toBe(1);
    });

    it('never skips a content-dedup run', () => {
      scan(); reads();
      scan({ derivedDir: path.join(dir, 'derived') });
      expect(reads()).toBeGreaterThan(0);
    });

    it('reconciles a clipped projection and excludes it from new, replayed and queued reviews', async () => {
      fs.writeFileSync(transcript, line(internalPrompt));
      const projection = writeSession(parseClaudeCode(transcript), sessionsDir, transcript);
      const original = fs.readFileSync(projection, 'utf8');
      expect(original).not.toContain('Requested task:');
      const brainDir = path.dirname(sessionsDir);
      const key = path.basename(projection, '.jsonl');
      const windows = path.join(brainDir, 'lesson-reviews');
      fs.mkdirSync(windows);
      const review = (turn, content) => {
        const slug = `lesson-review-${key}-${turn}-${turn}`;
        const sessionPath = path.join(windows, `${slug}.jsonl`);
        fs.writeFileSync(sessionPath, content);
        return { slug, executor: 'lesson-review', intent: 'Review saved session',
          payload: { sessionPath, fromTurn: turn, toTurn: turn } };
      };
      const cancelled = review(1, original);
      const queueDir = resolveQueueDir(brainDir);
      addTask(cancelled, queueDir);
      await cancelTask(queueDir, cancelled.slug, { reason: LESSON_PAUSE_CANCELLATION });
      expect(await replayCancelledReviews(brainDir)).toMatchObject({ counts: { snapshot: 1, internal: 0 } });

      expect(scan().ingested).toBe(0);
      expect(saved()).toBe(INTERNAL_SESSION_ROW + original);
      expect(enqueueSessionReviews({ brainDir, quietMs: 0, now: Date.now() + 1000 }))
        .toEqual([{ tasks: [], skipped: 'internal-job' }]);
      expect(await replayCancelledReviews(brainDir)).toMatchObject({ counts: { snapshot: 0, internal: 1 } });
      expect(fs.readFileSync(cancelled.payload.sessionPath, 'utf8')).toBe(original);

      const queued = review(2, JSON.stringify({ role: 'user', content: 'Review the fixture.' }) + '\n');
      const skipped = await dispatchTask(queued, { brainDir, vaultDir: path.join(brainDir, 'vault'), runtimeConfig: { agents: [] } });
      expect(skipped).toMatchObject({ success: true, output: 'Lesson review skipped: internal Total Recall job',
        lessonReceipt: { status: 'internal-job', attempts: [] } });
      expect(fs.existsSync(path.join(windows, `${queued.slug}.done`))).toBe(true);
      expect(fs.existsSync(queued.payload.sessionPath)).toBe(false);

      fs.appendFileSync(transcript, line('Second fixture turn.'));
      expect(scan().ingested).toBe(0);
      expect(saved()).toBe(INTERNAL_SESSION_ROW + original);
    });

    it('skips new internal sessions and marks old projections on live watch events', () => {
      vi.useFakeTimers();
      const start = vi.spyOn(fs, 'watch').mockReturnValue({ close() {} });
      const watcher = watch();
      try {
        const [root, , onChange] = start.mock.calls[0];
        const notify = file => {
          onChange('change', path.relative(root, file));
          vi.advanceTimersByTime(500);
        };
        fs.writeFileSync(transcript, line(internalPrompt));
        notify(transcript);
        expect(fs.existsSync(sessionsDir)).toBe(false);

        const projection = writeSession(parseClaudeCode(transcript), sessionsDir, transcript);
        const original = fs.readFileSync(projection, 'utf8');
        notify(transcript);
        expect(saved()).toBe(INTERNAL_SESSION_ROW + original);

        const ordinary = path.join(path.dirname(transcript), 'ordinary.jsonl');
        fs.writeFileSync(ordinary, line('Use tabs.'));
        notify(ordinary);
        expect(fs.readdirSync(sessionsDir)).toHaveLength(2);
        expect(saved()).toContain('Use tabs.');
      } finally {
        watcher.stop();
        vi.useRealTimers();
      }
    });
  });
});

// ─── Content-hash deduplication ──────────────────────────────────────────────────

describe('contentFingerprint', () => {
  it('returns a 64-char hex string', () => {
    const fp = contentFingerprint({ content: 'hello world' });
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is identical for entries with the same content regardless of other fields', () => {
    const a = contentFingerprint({ content: 'same text', source: 'claude-code', id: '1' });
    const b = contentFingerprint({ content: 'same text', source: 'codex', id: '2' });
    expect(a).toBe(b);
  });

  it('differs for entries with different content', () => {
    const a = contentFingerprint({ content: 'hello' });
    const b = contentFingerprint({ content: 'world' });
    expect(a).not.toBe(b);
  });
});

describe('deduplicateByContent', () => {
  let dir;
  beforeEach(() => { dir = tmpDir(); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('passes through all entries when the index is empty', () => {
    const entries = [
      { content: 'alpha', source: 'claude-code' },
      { content: 'beta',  source: 'claude-code' },
    ];
    const { unique, duplicates } = deduplicateByContent(entries, dir, 'claude-code');
    expect(unique).toHaveLength(2);
    expect(duplicates).toBe(0);
  });

  it('removes entries whose content was already indexed — same fact from two sources', () => {
    const entry = { content: 'identical fact', source: 'claude-code' };
    // First ingest — writes to index
    const { unique: u1 } = deduplicateByContent([entry], dir, 'claude-code');
    expect(u1).toHaveLength(1);

    // Second ingest from a different source with the same content
    const duplicate = { content: 'identical fact', source: 'codex', id: 'different-id' };
    const { unique: u2, duplicates } = deduplicateByContent([duplicate], dir, 'codex');
    expect(u2).toHaveLength(0);
    expect(duplicates).toBe(1);
  });

  it('persists new hashes to content-hashes.jsonl', () => {
    deduplicateByContent([{ content: 'persist me' }], dir, 'test');
    const indexFile = path.join(dir, 'content-hashes.jsonl');
    expect(fs.existsSync(indexFile)).toBe(true);
    const seen = loadSeenHashes(dir);
    const expected = contentFingerprint({ content: 'persist me' });
    expect(seen.has(expected)).toBe(true);
  });

  it('returns original entries when derivedDir is null (dedup disabled)', () => {
    const entries = [{ content: 'a' }, { content: 'b' }];
    const { unique, duplicates } = deduplicateByContent(entries, null, 'test');
    expect(unique).toHaveLength(2);
    expect(duplicates).toBe(0);
  });
});
