import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { walkConversationTree, parseChatGptExport, ingestChatGpt } from './chatgpt.mjs';
import { dedup } from '../utils/dedup.mjs';

function makeConversation(overrides = {}) {
  return {
    id: 'conv-1',
    title: 'Test Conversation',
    create_time: 1700000000,
    update_time: 1700000100,
    current_node: 'node-3',
    mapping: {
      'node-0': { id: 'node-0', parent: null, children: ['node-1'], message: null },
      'node-1': {
        id: 'node-1',
        parent: 'node-0',
        children: ['node-2', 'node-branch'],
        message: {
          id: 'node-1',
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Hello ChatGPT'] },
        },
      },
      'node-branch': {
        id: 'node-branch',
        parent: 'node-1',
        children: [],
        message: {
          id: 'node-branch',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Old regenerated reply'] },
        },
      },
      'node-2': {
        id: 'node-2',
        parent: 'node-1',
        children: ['node-3'],
        message: {
          id: 'node-2',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Hi there! How can I help?'] },
        },
      },
      'node-3': {
        id: 'node-3',
        parent: 'node-2',
        children: [],
        message: {
          id: 'node-3',
          author: { role: 'user' },
          content: { content_type: 'text', parts: ['Explain SSSS'] },
        },
      },
    },
    ...overrides,
  };
}

describe('CLI Ingest: chatgpt parser', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-chatgpt-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('walks current_node/mapping tree in chronological order and ignores inactive branches', () => {
    const messages = walkConversationTree(makeConversation());
    expect(messages).toEqual([
      { role: 'user', text: 'Hello ChatGPT' },
      { role: 'assistant', text: 'Hi there! How can I help?' },
      { role: 'user', text: 'Explain SSSS' },
    ]);
  });

  it('skips hidden messages, non-user/assistant roles, and guards against cycles', () => {
    const conv = {
      current_node: 'n2',
      mapping: {
        n1: {
          id: 'n1',
          parent: 'n2', // cycle
          message: {
            author: { role: 'system' },
            content: { parts: ['System prompt'] },
          },
        },
        n2: {
          id: 'n2',
          parent: 'n1',
          message: {
            author: { role: 'user' },
            content: { parts: ['Visible user message'] },
          },
        },
      },
    };
    const messages = walkConversationTree(conv);
    expect(messages).toEqual([{ role: 'user', text: 'Visible user message' }]);
  });

  it('parses conversations.json from file or directory into SSSS v2 nodes', () => {
    const jsonPath = path.join(tmpDir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify([makeConversation()]), 'utf8');

    const fromFile = parseChatGptExport(jsonPath);
    const fromDir = parseChatGptExport(tmpDir);

    expect(fromFile).toHaveLength(1);
    expect(fromDir).toHaveLength(1);
    const node = fromFile[0];
    expect(node.type).toBe('memory');
    expect(node.schema_version).toBe(2);
    expect(node.title).toBe('Test Conversation');
    expect(node.source.type).toBe('chatgpt-export');
    expect(node.source.session_id).toBe('conv-1');
    expect(node.body).toContain('**User:**\nHello ChatGPT');
    expect(node.body).toContain('**Assistant:**\nHi there! How can I help?');
  });

  it('filters conversations by maxAge', () => {
    const oldConv = makeConversation({ id: 'old', create_time: 1600000000, update_time: 1600000000 });
    const newConv = makeConversation({ id: 'new', create_time: Math.floor(Date.now() / 1000) - 60 });
    const jsonPath = path.join(tmpDir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify([oldConv, newConv]), 'utf8');

    const cutoff = new Date(Date.now() - 86400 * 1000);
    const nodes = parseChatGptExport(jsonPath, { maxAge: cutoff });
    expect(nodes).toHaveLength(1);
    expect(nodes[0].source.session_id).toBe('new');
  });

  it('fails closed on missing file, invalid JSON, or non-array JSON', () => {
    expect(() => parseChatGptExport(path.join(tmpDir, 'missing.json'))).toThrow();
    expect(() => parseChatGptExport(tmpDir)).toThrow(/conversations\.json not found/);

    const badJson = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badJson, '{not valid json', 'utf8');
    expect(() => parseChatGptExport(badJson)).toThrow(/Invalid JSON/);

    const objJson = path.join(tmpDir, 'obj.json');
    fs.writeFileSync(objJson, '{"hello":"world"}', 'utf8');
    expect(() => parseChatGptExport(objJson)).toThrow(/expected an array/);
  });

  it('deduplicates identical conversations via dedup.mjs', () => {
    const jsonPath = path.join(tmpDir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify([makeConversation(), makeConversation({ id: 'conv-2' })]), 'utf8');

    const nodes = parseChatGptExport(jsonPath);
    const { unique, duplicateCount } = dedup(nodes, []);
    expect(unique).toHaveLength(1);
    expect(duplicateCount).toBe(1);
  });

  it('supports dryRun in ingestChatGpt without writing', async () => {
    const jsonPath = path.join(tmpDir, 'conversations.json');
    fs.writeFileSync(jsonPath, JSON.stringify([makeConversation()]), 'utf8');

    const result = await ingestChatGpt(jsonPath, { dryRun: true, brain: 'global' });
    expect(result.parsed).toBe(1);
    expect(result.written).toBe(0);
  });
});
