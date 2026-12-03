import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { autoPruneStorage } from './dream.mjs';

describe('Pruning Optimization & Safety', () => {
  let testDir;
  let testAgentDir;
  let testHomeDir;
  let testBrainDir;
  let testVaultDir;
  let testConflictsDir;

  beforeEach(() => {
    // Set up unique isolated test directories under /tmp
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    testDir = path.join(os.tmpdir(), `tr-prune-test-${suffix}`);
    testAgentDir = path.join(testDir, 'agent');
    testHomeDir = path.join(testDir, 'home');
    testBrainDir = path.join(testAgentDir, 'skills', 'total-recall');
    testVaultDir = path.join(testBrainDir, 'memory-vault');
    testConflictsDir = path.join(testBrainDir, 'memory-inbox', 'conflicts');

    fs.mkdirSync(testDir, { recursive: true });
    fs.mkdirSync(testAgentDir, { recursive: true });
    fs.mkdirSync(testHomeDir, { recursive: true });
    fs.mkdirSync(testBrainDir, { recursive: true });
    fs.mkdirSync(testVaultDir, { recursive: true });
    fs.mkdirSync(testConflictsDir, { recursive: true });

    // Set test env variables
    process.env._TR_TEST_AGENT_DIR = testBrainDir;
    process.env._TR_TEST_HOME_DIR = testHomeDir;
  });

  afterEach(() => {
    // Clean up environment and temp files
    delete process.env._TR_TEST_AGENT_DIR;
    delete process.env._TR_TEST_HOME_DIR;
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  });

  it('preserves existing research reports while pruning stale speculative drafts', () => {
    const inbox = path.join(testBrainDir, 'memory-inbox', 'pending');
    fs.mkdirSync(inbox, { recursive: true });
    const report = path.join(inbox, 'research-report.md');
    const scratch = path.join(inbox, 'speculative-draft.md');
    fs.writeFileSync(report, '---\ntags: [research, deep-research]\n---\nReport');
    fs.writeFileSync(scratch, 'Speculative draft');
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(report, oldTime, oldTime);
    fs.utimesSync(scratch, oldTime, oldTime);

    autoPruneStorage(testBrainDir, testVaultDir, testConflictsDir);

    expect(fs.readFileSync(report, 'utf8')).toContain('Report');
    expect(fs.existsSync(scratch)).toBe(false);
  });

  it('prunes transient planning files in Antigravity app data but permanently preserves conversations/threads', async () => {
    // 1. Scaffold Antigravity app data folders in our test home dir
    const agBrainDir = path.join(testHomeDir, '.gemini', 'antigravity', 'brain');
    const convDir = path.join(agBrainDir, 'uuid-conversation-123');
    const sysGeneratedDir = path.join(convDir, '.system_generated');
    const logsDir = path.join(sysGeneratedDir, 'logs');

    fs.mkdirSync(logsDir, { recursive: true });

    // 2. Write transient root files inside the conversation folder
    const planPath = path.join(convDir, 'implementation_plan.md');
    const taskPath = path.join(convDir, 'task.md');
    const planMetaPath = path.join(convDir, 'implementation_plan.md.metadata.json');
    
    // Write a permanent transcript file inside .system_generated/logs/
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');

    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000);

    fs.writeFileSync(planPath, '# Test Implementation Plan');
    fs.utimesSync(planPath, oldTime, oldTime);

    fs.writeFileSync(taskPath, '- [ ] todo task');
    fs.utimesSync(taskPath, oldTime, oldTime);

    fs.writeFileSync(planMetaPath, '{"meta": true}');
    fs.utimesSync(planMetaPath, oldTime, oldTime);

    fs.writeFileSync(transcriptPath, '{"user": "hello"}');
    fs.utimesSync(transcriptPath, oldTime, oldTime);

    // Also write mock logs directory to make autoPruneStorage happy
    fs.mkdirSync(path.join(testBrainDir, 'logs'), { recursive: true });

    // 3. Trigger dream cycle pruning
    autoPruneStorage(testBrainDir, testVaultDir, testConflictsDir);

    // 4. Assertions
    // - Transient root planning files must be PRUNED
    expect(fs.existsSync(planPath)).toBe(false);
    expect(fs.existsSync(taskPath)).toBe(false);
    expect(fs.existsSync(planMetaPath)).toBe(false);

    // - Conversation transcripts and threads must be PERMANENTLY PRESERVED
    expect(fs.existsSync(transcriptPath)).toBe(true);
    expect(fs.existsSync(sysGeneratedDir)).toBe(true);
  });

});
