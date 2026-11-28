/**
 * Launch plan PR-08 / R-22: remember embeds a rule before writing it, so the duplicate guard
 * can compare meaning for a rule that has no vector in the index yet.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { embedCandidate } from './remember.mjs';

afterEach(() => vi.restoreAllMocks());

describe('embedCandidate', () => {
  const rule = { category: 'invariants', slug: 'new-rule', title: 'Tabs', body: 'Indent with tabs.' };

  it('embeds the same text the index embeds and returns the serving model', async () => {
    const embed = vi.fn(async () => ({ embedding: [1, 0, 0], provider: 'ollama', model: 'embed-a' }));
    expect(await embedCandidate(rule, { embed })).toEqual({ embedding: [1, 0, 0], model: 'embed-a' });
    expect(embed.mock.calls[0][0]).toContain('Title: Tabs');
    expect(embed.mock.calls[0][0]).toContain('Body: Indent with tabs.');
  });

  it('does not embed memory that is not a rule', async () => {
    const embed = vi.fn();
    expect(await embedCandidate({ ...rule, category: 'facts' }, { embed })).toBeNull();
    expect(embed).not.toHaveBeenCalled();
  });

  it('says the meaning check did not run when no provider answers, and lets the write go on', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await embedCandidate(rule, { embed: async () => { throw new Error('No embedding provider available.'); } })).toBeNull();
    expect(said.mock.calls[0][0]).toContain('Meaning check for similar rules did not run (No embedding provider available.)');
  });

  it('gives up on a provider that never answers', async () => {
    const said = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await embedCandidate(rule, { embed: () => new Promise(() => {}), timeoutMs: 20 })).toBeNull();
    expect(said.mock.calls[0][0]).toContain('no answer in 0.02s');
  });
});
