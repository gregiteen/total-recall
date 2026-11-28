// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { writeBrain } from '../../fixtures/brains/brains.mjs';
import { fastSearch, stemOf } from './fast-recall.mjs';

describe('fast-recall stem matching', () => {
  let root, brain;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-stem-'));
    brain = writeBrain(root, [
      ['service-retired', 'Service status', 'The service was decommissioned in March.'],
      ['service-plan', 'Service plan', 'How to decommission the service safely.'],
      ['other-note', 'Unrelated', 'Mentions nothing of interest.'],
    ]);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('groups a word with its plural, past and progressive forms', () => {
    for (const word of ['decommissioned', 'decommissioning', 'decommissions']) expect(stemOf(word)).toBe(stemOf('decommission'));
    expect(stemOf('pause')).toBe(stemOf('paused'));
    expect(stemOf('classes')).toBe(stemOf('class'));
    expect(stemOf('bus')).toBe('bus');
    expect(stemOf('status')).toBe('status');
  });

  it('finds another ending only when asked, below an exact word match', () => {
    const exact = fastSearch('service decommission', { ...brain, fullText: true });
    expect(exact.map((r) => r.slug)).toEqual(['service-plan']);
    const stemmed = fastSearch('service decommission', { ...brain, fullText: true, stem: true });
    expect(stemmed.map((r) => [r.slug, r.score])).toEqual([['service-plan', .6], ['service-retired', .55]]);
    expect(stemmed[1].body).toContain('decommissioned');
  });

  it('keeps metadata-only search and inherited property names unaffected', () => {
    expect(fastSearch('service decommission', { ...brain, fullText: false, stem: true })).toHaveLength(0);
    for (const word of ['constructor', '__proto__']) {
      expect(fastSearch(word, { ...brain, fullText: true })).toHaveLength(0);
      expect(fastSearch(word, { ...brain, fullText: true, stem: true })).toHaveLength(0);
    }
  });
});
