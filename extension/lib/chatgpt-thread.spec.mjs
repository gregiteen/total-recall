// @vitest-environment node
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

// Load it the way Chrome does: a classic script that attaches to `self`.
const sandbox = { URL };
sandbox.self = sandbox;
vm.runInNewContext(fs.readFileSync(new URL('./chatgpt-thread.js', import.meta.url), 'utf8'), sandbox);
const chatgpt = sandbox.TRChatGptThread;

function makeNode({ role = '', text = '', markdownText = null, parentElement = null, attrs = {} } = {}) {
  const allAttrs = { ...attrs };
  if (role) allAttrs['data-message-author-role'] = role;
  return {
    parentElement,
    innerText: text,
    textContent: text,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(allAttrs, name) ? allAttrs[name] : null;
    },
    querySelector(sel) {
      if (markdownText !== null && sel.includes('.markdown')) {
        return { innerText: markdownText, textContent: markdownText };
      }
      return null;
    },
  };
}

function makeDoc({ title = 'ChatGPT', roleNodes = [], turnNodes = [], streaming = false } = {}) {
  return {
    title,
    querySelectorAll(sel) {
      if (sel === '[data-message-author-role]') return roleNodes;
      if (sel === 'article[data-testid^="conversation-turn-"]') return turnNodes;
      return [];
    },
    querySelector(sel) {
      if (streaming && sel === '[data-testid="stop-button"]') return { tagName: 'BUTTON' };
      return null;
    },
  };
}

describe('ChatGPT thread URL helpers', () => {
  it('matches https://chatgpt.com/c/<id> URLs only', () => {
    expect(chatgpt.isChatGptThreadUrl('https://chatgpt.com/c/67a1b2c3-d4e5-6789-abcd-ef0123456789')).toBe(true);
    expect(chatgpt.isChatGptThreadUrl('https://chatgpt.com/c/abc123?model=gpt-5')).toBe(true);
    expect(chatgpt.isChatGptThreadUrl('https://chatgpt.com/')).toBe(false);
    expect(chatgpt.isChatGptThreadUrl('https://chatgpt.com/gpts')).toBe(false);
    expect(chatgpt.isChatGptThreadUrl('http://chatgpt.com/c/abc123')).toBe(false);
    expect(chatgpt.isChatGptThreadUrl('https://example.com/c/abc123')).toBe(false);
  });

  it('extracts thread ID and canonical URL without query params', () => {
    const url = 'https://chatgpt.com/c/thread-42?utm_source=test#bottom';
    expect(chatgpt.extractChatGptThreadId(url)).toBe('thread-42');
    expect(chatgpt.canonicalThreadUrl(url)).toBe('https://chatgpt.com/c/thread-42');
  });
});

describe('extractMessagesFromDocument', () => {
  it('extracts chronological user and assistant messages and skips system/empty/nested nodes', () => {
    const u1 = makeNode({ role: 'user', text: 'How do I design SSSS?' });
    const nested = makeNode({ role: 'user', text: 'Duplicate nested text', parentElement: u1 });
    const sys = makeNode({ role: 'system', text: 'Hidden prompt' });
    const a1 = makeNode({ role: 'assistant', text: 'Wrapper noise', markdownText: 'Use Markdown nodes with frontmatter.' });
    const empty = makeNode({ role: 'assistant', text: '   \n  ' });

    const doc = makeDoc({ roleNodes: [u1, nested, sys, a1, empty] });
    expect(chatgpt.extractMessagesFromDocument(doc)).toEqual([
      { role: 'user', text: 'How do I design SSSS?' },
      { role: 'assistant', text: 'Use Markdown nodes with frontmatter.' },
    ]);
  });

  it('falls back to conversation-turn articles when data-message-author-role is absent', () => {
    const t1 = makeNode({ text: 'First question', attrs: { 'data-turn': 'user' } });
    const t2 = makeNode({ text: 'First answer', attrs: { 'data-turn': 'assistant' } });
    const doc = makeDoc({ roleNodes: [], turnNodes: [t1, t2] });
    expect(chatgpt.extractMessagesFromDocument(doc)).toEqual([
      { role: 'user', text: 'First question' },
      { role: 'assistant', text: 'First answer' },
    ]);
  });
});

describe('extractChatGptThread / distillChatGptThread', () => {
  it('distills a ChatGPT thread into a BrainClient.share payload with clean title and source URL', () => {
    const doc = makeDoc({
      title: 'Architecture Review | ChatGPT',
      roleNodes: [
        makeNode({ role: 'user', text: 'Summarize our storage invariants.' }),
        makeNode({ role: 'assistant', text: 'Vault Markdown is the sole source of truth.' }),
      ],
    });

    const result = chatgpt.extractChatGptThread(doc, 'https://chatgpt.com/c/abc-123?ref=tab');
    expect(result).not.toBeNull();
    expect(result.threadId).toBe('abc-123');
    expect(result.url).toBe('https://chatgpt.com/c/abc-123');
    expect(result.title).toBe('Architecture Review');
    expect(result.messageCount).toBe(2);
    expect(result.tags).toEqual(['chatgpt', 'chatgpt-sync', 'web', 'chatgpt.com']);
    expect(result.excerpt).toContain('**User:**\nSummarize our storage invariants.');
    expect(result.excerpt).toContain('**Assistant:**\nVault Markdown is the sole source of truth.');
    expect(result.excerpt.endsWith('Source: https://chatgpt.com/c/abc-123')).toBe(true);
    expect(result.fingerprint).toMatch(/^[0-9a-f]{8}$/);
  });

  it('falls back to first user message when page title is generic ChatGPT', () => {
    const doc = makeDoc({
      title: 'ChatGPT',
      roleNodes: [
        makeNode({ role: 'user', text: 'Plan the Q4 launch checklist\nWith details' }),
        makeNode({ role: 'assistant', text: 'Here is the checklist.' }),
      ],
    });
    const result = chatgpt.extractChatGptThread(doc, 'https://chatgpt.com/c/xyz-999');
    expect(result.title).toBe('Plan the Q4 launch checklist');
  });

  it('bounds long threads while preserving the opening turn, recent turns, and source URL', () => {
    const messages = [
      { role: 'user', text: 'Initial goal: build a clean MV3 extension sync.' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'assistant' : 'user',
        text: `Turn ${i + 1}: ` + 'Detailed discussion content. '.repeat(25),
      })),
      { role: 'assistant', text: 'Final conclusion: reuse POST /api/share without CDP.' },
    ];

    const result = chatgpt.distillChatGptThread({
      url: 'https://chatgpt.com/c/long-thread',
      title: 'Long Thread',
      messages,
      maxChars: 1200,
    });

    expect(result.excerpt.length).toBeLessThanOrEqual(1250);
    expect(result.excerpt).toContain('Initial goal: build a clean MV3 extension sync.');
    expect(result.excerpt).toContain('[… earlier turns omitted …]');
    expect(result.excerpt).toContain('Final conclusion: reuse POST /api/share without CDP.');
    expect(result.excerpt.endsWith('Source: https://chatgpt.com/c/long-thread')).toBe(true);
  });

  it('changes fingerprint when new turns arrive and stays stable when unchanged', () => {
    const base = chatgpt.distillChatGptThread({
      url: 'https://chatgpt.com/c/fp-1',
      title: 'FP Test',
      messages: [
        { role: 'user', text: 'Hello' },
        { role: 'assistant', text: 'Hi there' },
      ],
    });
    const same = chatgpt.distillChatGptThread({
      url: 'https://chatgpt.com/c/fp-1',
      title: 'FP Test',
      messages: [
        { role: 'user', text: 'Hello' },
        { role: 'assistant', text: 'Hi there' },
      ],
    });
    const updated = chatgpt.distillChatGptThread({
      url: 'https://chatgpt.com/c/fp-1',
      title: 'FP Test',
      messages: [
        { role: 'user', text: 'Hello' },
        { role: 'assistant', text: 'Hi there' },
        { role: 'user', text: 'Follow up' },
      ],
    });

    expect(base.fingerprint).toBe(same.fingerprint);
    expect(base.fingerprint).not.toBe(updated.fingerprint);
  });

  it('returns null for non-thread URLs or empty documents and detects streaming state', () => {
    const emptyDoc = makeDoc({ roleNodes: [] });
    expect(chatgpt.extractChatGptThread(emptyDoc, 'https://chatgpt.com/c/empty')).toBeNull();
    expect(chatgpt.extractChatGptThread(emptyDoc, 'https://chatgpt.com/')).toBeNull();
    expect(chatgpt.isStreaming(makeDoc({ streaming: true }))).toBe(true);
    expect(chatgpt.isStreaming(makeDoc({ streaming: false }))).toBe(false);
  });
});
