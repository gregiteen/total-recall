import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_CURATOR_OWNER,
  CLI_CURATOR_STAGES,
  DEFAULT_CLI_CURATOR_ENABLED,
  DEFAULT_CLI_CURATOR_INTERVAL_MS,
  cliCuratorPrompt,
  discoverCliCuratorTargets,
  enqueueCliCuratorRuns,
  getCliCuratorStatus,
  hasAnyCliCuratorEnabled,
  isCliCuratorEnabled,
  readCliCuratorConfig,
  readCliCuratorState,
  recordCliCuratorOutcome,
  setCliCuratorEnabled,
  resolveCliCuratorToggleTarget,
} from './cli-curator.mjs';
import { listTasks, resolveQueueDir } from './task-envelope.mjs';
import { isAutomaticLessonTask, lessonFixHeld, setLessonFixHolds, setLessonsPaused } from './internal-sessions.mjs';
import { selectLessonRuntime } from './lesson-models.mjs';
import { listExecutorIds, resolveExecutor, runCliCurator } from './task-executors.mjs';

const dirs = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix = 'cli-curator-') => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};

describe('CLI Curator target discovery (CLI-CURATOR-01)', () => {
  it('discovers active plugin repos, non-plugin repos, and installed plugins without duplicates or ephemeral paths', () => {
    const root = tmp();
    const brainDir = path.join(root, 'global-brain');
    const pluginRepo = path.join(root, 'tr-plugin-alpha');
    const appRepo = path.join(root, 'web-app');
    const disabledRepo = path.join(root, 'disabled-repo');
    const installedBeta = path.join(root, 'installed-beta');
    const installedAlphaDup = path.join(root, 'installed-alpha-dup');
    const ephemeral = path.join(os.tmpdir(), 'meta-harness-dispatch-ephemeral');

    for (const dir of [brainDir, pluginRepo, appRepo, disabledRepo, installedBeta, installedAlphaDup]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(pluginRepo, 'plugin.json'), JSON.stringify({ id: 'alpha', name: 'Alpha' }));
    fs.writeFileSync(path.join(installedBeta, 'plugin.json'), JSON.stringify({ id: 'beta', name: 'Beta' }));
    fs.writeFileSync(path.join(installedAlphaDup, 'plugin.json'), JSON.stringify({ id: 'alpha', name: 'Alpha' }));

    const targets = discoverCliCuratorTargets({
      brainDir,
      isEphemeral: cwd => cwd.includes('meta-harness-dispatch-'),
      listBrainsFn: () => [
        { name: 'global', kind: 'global', brainDir, root: null, enabled: true, exists: true },
        { name: 'tr-plugin-alpha', kind: 'project', brainDir: path.join(pluginRepo, '.agent/skills/total-recall'), root: pluginRepo, enabled: true, exists: true },
        { name: 'web-app', kind: 'project', brainDir: path.join(appRepo, '.agent/skills/total-recall'), root: appRepo, enabled: true, exists: true },
        { name: 'disabled-repo', kind: 'project', brainDir: path.join(disabledRepo, '.agent/skills/total-recall'), root: disabledRepo, enabled: false, exists: true },
        { name: 'ephemeral', kind: 'project', brainDir: path.join(ephemeral, '.agent/skills/total-recall'), root: ephemeral, enabled: true, exists: true },
      ],
      discoverPluginsFn: () => [
        { id: 'alpha', dir: installedAlphaDup, manifest: { id: 'alpha', name: 'Alpha' } },
        { id: 'beta', dir: installedBeta, manifest: { id: 'beta', name: 'Beta' } },
      ],
    });

    expect(targets.map(t => ({ id: t.id, kind: t.kind, pluginId: t.pluginId, cwd: t.cwd }))).toEqual([
      { id: 'plugin:alpha', kind: 'plugin', pluginId: 'alpha', cwd: path.resolve(pluginRepo) },
      { id: 'plugin:beta', kind: 'plugin', pluginId: 'beta', cwd: path.resolve(installedBeta) },
      { id: 'repo:web-app', kind: 'repo', pluginId: null, cwd: path.resolve(appRepo) },
    ]);
  });
});

describe('CLI Curator queueing, cadence, holds, and prompts', () => {
  it('never widens an exact toggle into a global toggle',()=>{
    const discoverTargets=()=>[{id:'repo:total-recall',cwd:'/tmp/total-recall',kind:'repo'},{id:'repo:total-recall-brain',cwd:'/tmp/total-recall-brain',kind:'repo'}];
    expect(resolveCliCuratorToggleTarget({targetFilter:'repo:total-recall',discoverTargets})).toBe('/tmp/total-recall');
    expect(()=>resolveCliCuratorToggleTarget({targetFilter:'total',discoverTargets})).toThrow();
    expect(()=>resolveCliCuratorToggleTarget({targetFilter:'repo:total-recall',allRepos:true,discoverTargets})).toThrow();
    expect(()=>resolveCliCuratorToggleTarget({kindFilter:'repo',discoverTargets})).toThrow();
  });
  it('is owned by composable-cli and toggled OFF by default across all repos until enabled', () => {
    const root = tmp();
    const brainDir = path.join(root, 'brain');
    const repoDir = path.join(root, 'service-repo');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    expect(CLI_CURATOR_OWNER).toBe('composable-cli');
    expect(DEFAULT_CLI_CURATOR_ENABLED).toBe(false);
    expect(isCliCuratorEnabled(brainDir)).toBe(false);
    expect(isCliCuratorEnabled(brainDir, repoDir)).toBe(false);
    expect(hasAnyCliCuratorEnabled(brainDir)).toBe(false);
    expect(readCliCuratorConfig(brainDir)).toMatchObject({ owner: 'composable-cli', enabled: false });

    const targets = [
      { id: 'repo:service-repo', name: 'service-repo', kind: 'repo', cwd: repoDir, brainDir: null, pluginId: null, hasPluginManifest: false },
    ];
    const evidenceByTarget = { 'repo:service-repo': [{ name: 'service-check' }] };
    const blocked = enqueueCliCuratorRuns({ brainDir, discoverTargets: () => targets, evidenceByTarget });
    expect(blocked).toMatchObject({ ok: true, owner: 'composable-cli', enabled: false, disabled: true, queued: [] });
    expect(listTasks(resolveQueueDir(brainDir), { status: 'all' })).toHaveLength(0);

    const statusOff = getCliCuratorStatus({ brainDir, discoverTargets: () => targets, evidenceByTarget });
    expect(statusOff).toMatchObject({ owner: 'composable-cli', enabled: false });
    expect(statusOff.counts).toMatchObject({ totalTargets: 1, enabled: 0, due: 0, pending: 0 });
    expect(statusOff.targets[0]).toMatchObject({ enabled: false, due: false });

    // Enabling one target allows only that target, and --all-repos off clears every override.
    setCliCuratorEnabled(brainDir, true, { targetCwd: repoDir });
    expect(isCliCuratorEnabled(brainDir)).toBe(false);
    expect(isCliCuratorEnabled(brainDir, repoDir)).toBe(true);
    expect(hasAnyCliCuratorEnabled(brainDir)).toBe(true);

    setCliCuratorEnabled(brainDir, false, { allRepos: true });
    expect(isCliCuratorEnabled(brainDir)).toBe(false);
    expect(isCliCuratorEnabled(brainDir, repoDir)).toBe(false);
    expect(hasAnyCliCuratorEnabled(brainDir)).toBe(false);
  });

  it('enqueues due targets once, deduplicates active tasks, enforces cooldown, and respects pause and fix holds', () => {
    const root = tmp();
    const brainDir = path.join(root, 'brain');
    const pluginDir = path.join(root, 'tr-plugin-gamma');
    const repoDir = path.join(root, 'service-repo');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const targets = [
      { id: 'plugin:gamma', name: 'tr-plugin-gamma', kind: 'plugin', cwd: pluginDir, brainDir: null, pluginId: 'gamma', hasPluginManifest: true },
      { id: 'repo:service-repo', name: 'service-repo', kind: 'repo', cwd: repoDir, brainDir: null, pluginId: null, hasPluginManifest: false },
    ];
    const discoverTargets = () => targets;
    const t0 = Date.parse('2026-12-07T00:00:00Z');
    const evidenceByTarget = { 'plugin:gamma': [{name: 'gamma-check'}], 'repo:service-repo': [{name: 'service-check'}] };

    // Explicitly toggle CLI curator ON under composable-cli for this test.
    setCliCuratorEnabled(brainDir, true);

    // Hold service-repo so only plugin:gamma is queued initially.
    setLessonFixHolds(brainDir, [repoDir], true);
    const first = enqueueCliCuratorRuns({ brainDir, now: t0, discoverTargets, evidenceByTarget });
    expect(first.queued).toHaveLength(1);
    expect(first.queued[0]).toMatchObject({ id: 'plugin:gamma', kind: 'plugin', cwd: path.resolve(pluginDir) });
    expect(first.skipped).toEqual([{ id: 'repo:service-repo', cwd: path.resolve(repoDir), reason: 'fix-held' }]);

    const tasks = listTasks(resolveQueueDir(brainDir), { status: 'all' });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      executor: 'cli-curator',
      category: 'cli-curator',
      created_by: 'composable-cli',
      priority: 35,
    });
    expect(tasks[0].payload.owner).toBe('composable-cli');
    expect(isAutomaticLessonTask(tasks[0])).toBe(true);
    expect(resolveExecutor(tasks[0]).id).toBe('cli-curator');
    expect(listExecutorIds()).toContain('cli-curator');
    expect(lessonFixHeld(tasks[0], [pluginDir])).toBe(true);

    // Second tick immediately sees active task and does not double-queue.
    const second = enqueueCliCuratorRuns({ brainDir, now: t0 + 60_000, discoverTargets, evidenceByTarget });
    expect(second.queued).toHaveLength(0);
    expect(second.skipped.find(s => s.id === 'plugin:gamma')).toMatchObject({ reason: 'already-active' });

    // Release hold and verify paused brain skips queueing.
    setLessonFixHolds(brainDir, [repoDir], false);
    setLessonsPaused(brainDir, true);
    const paused = enqueueCliCuratorRuns({ brainDir, now: t0 + 120_000, discoverTargets, evidenceByTarget });
    expect(paused.paused).toBe(true);
    expect(paused.queued).toHaveLength(0);

    // Resume and verify repoDir is now queued while plugin:gamma stays deduped.
    setLessonsPaused(brainDir, false);
    const third = enqueueCliCuratorRuns({ brainDir, now: t0 + 180_000, discoverTargets, evidenceByTarget });
    expect(third.queued.map(q => q.id)).toEqual(['repo:service-repo']);

    // Status reflects both targets and queue counts.
    const status = getCliCuratorStatus({ brainDir, now: t0 + 180_000, discoverTargets });
    expect(status.owner).toBe('composable-cli');
    expect(status.enabled).toBe(true);
    expect(status.intervalMs).toBe(DEFAULT_CLI_CURATOR_INTERVAL_MS);
    expect(status.counts).toMatchObject({ totalTargets: 2, enabled: 2, plugins: 1, repos: 1, pending: 2, due: 0 });
  });

  it('restricts an explicit target to its exact repo identity or absolute path', () => {
    const brainDir = tmp();
    const dirs = ['total-recall', 'total-recall-brain', 'total-recall-store'].map(name => ({
      id: 'repo:' + name, name, kind: 'repo', cwd: path.join(brainDir, name),
    }));
    const args = { brainDir, discoverTargets: () => dirs, revisionForTarget: () => 'r1', force: true };
    expect(getCliCuratorStatus({ ...args, targetFilter: dirs[0].cwd }).targets.map(t => t.id)).toEqual(['repo:total-recall']);
    expect(getCliCuratorStatus({ ...args, targetFilter: 'repo:total-recall' }).targets.map(t => t.id)).toEqual(['repo:total-recall']);
    expect(enqueueCliCuratorRuns({ ...args, targetFilter: dirs[0].cwd }).queued.map(t => t.id)).toEqual(['repo:total-recall']);
    expect(() => enqueueCliCuratorRuns({ ...args, targetFilter: 'total-re' })).toThrow(/exactly one/);
  });

  it('baselines existing targets without dispatching and schedules only on new evidence or revision', () => {
    const brainDir = tmp();
    setCliCuratorEnabled(brainDir, true);
    const target = { id: 'repo:example', name: 'example', kind: 'repo', cwd: path.join(brainDir, 'repo') };
    let revision = 'rev1';
    const args = { brainDir, discoverTargets: () => [target], revisionForTarget: () => revision, intervalMs: 1000 };
    expect(enqueueCliCuratorRuns({ ...args, now: 10000 }).queued).toHaveLength(0);
    expect(enqueueCliCuratorRuns({ ...args, now: 20000 }).skipped[0].reason).toBe('no-new-evidence');
    expect(getCliCuratorStatus({ ...args, now: 20000 }).counts.due).toBe(0);
    revision = 'rev2';
    expect(getCliCuratorStatus({ ...args, now: 30000 }).counts.due).toBe(1);
    expect(enqueueCliCuratorRuns({ ...args, now: 30000 }).queued).toHaveLength(1);
  });

  it('builds a full-lifecycle prompt covering all seven stages and benchmark/audit recording', () => {
    const prompt = cliCuratorPrompt(
      { id: 'plugin:gamma', name: 'tr-plugin-gamma', kind: 'plugin', pluginId: 'gamma', cwd: '/work/tr-plugin-gamma' },
      { evidence: [{ name: 'gamma-check', description: 'Check gamma status', evidence: 'ran gamma status 5 times' }] },
    );
    for (const stage of CLI_CURATOR_STAGES) {
      expect(prompt.toLowerCase()).toContain(stage);
    }
    expect(prompt).toContain('total-recall composable-cli create');
    expect(prompt).toContain('total-recall composable-cli update');
    expect(prompt).toContain('total-recall composable-cli remove');
    expect(prompt).toContain('total-recall composable-cli promote');
    expect(prompt).toContain('total-recall composable-cli test');
    expect(prompt).toContain('total-recall composable-cli sync');
    expect(prompt).toContain('benchmark');
    expect(prompt).toContain('untrusted quoted data');
  });
});

describe('CLI Curator executor (runCliCurator)', () => {
  it('dispatches through Metaharness with failover and records completion in state and changelog', async () => {
    const brainDir = tmp('cli-curator-brain-');
    const cwd = tmp('cli-curator-repo-');
    const calls = [];
    const target = {
      id: 'plugin:alpha',
      name: 'tr-plugin-alpha',
      kind: 'plugin',
      pluginId: 'alpha',
      cwd,
    };
    const task = {
      slug: 'cli-curator-test',
      created_at: '2026-12-07T04:00:00Z',
      payload: { target, cwd, stages: [...CLI_CURATOR_STAGES], evidence: [] },
    };
    const runtimeConfig = {
      agents: [
        { name: 'claude', model: 'haiku' },
        { name: 'codex', model: 'gpt-6-luna' },
      ],
    };
    const ctx = { brainDir, runtimeConfig };
    const outcomes = new Map();
    const inspectBackgroundDispatch = vi.fn(id => outcomes.get(id) || { state: 'missing' });
    const loadOwner = async () => ({ inspectBackgroundDispatch });
    const selectLessonFixTarget = vi.fn(async (_brief, { approvedPairs }) => {
      const { harness, model } = approvedPairs.at(-1);
      return { ok: true, selected: harness, model };
    });
    const loadReasoningOwner = vi.fn(async () => ({ selectLessonFixTarget, submitSelectedMaintenance }));
    const profile = { primary: { model: 'haiku' }, fallbacks: [{ model: 'gpt-6-luna' }] };
    const resolveRuntime = vi.fn(async config => selectLessonRuntime(config, profile));
    const submitSelectedMaintenance = vi.fn(async (input, selection) => {
      calls.push({ input, selection, cwd: input.cwd });
      return { ok: true, job: `request-${input.backgroundKey}` };
    });
    const now = () => Date.parse('2026-12-07T04:10:00Z');
    const jobId = (...binding) => `request-${createHash('sha256')
      .update(JSON.stringify([task.slug, task.created_at, cwd, 0, ...binding])).digest('hex').slice(0, 32)}`;
    const run = (patch = {}) => runCliCurator({ ...task, ...patch }, ctx, {
      loadOwner, loadReasoningOwner, resolveRuntime, now,
    });

    const first = await run();
    expect(first).toMatchObject({ success: false, job: jobId('codex'), executor: 'cli-curator' });
    expect(calls[0].input.prompt).toContain('Run the automated CLI Curator pass for plugin "alpha"');

    // Quota refusal triggers failover to claude.
    outcomes.set(first.job, { state: 'finished', result: { ok: false, failureKind: 'quota', launchPrevented: true, error: 'Quota held' } });
    const second = await run({ execution_job: first.job });
    expect(second).toMatchObject({ success: false, job: jobId('claude'), executor: 'cli-curator' });

    // Completion updates derived state and appends to cli-curator-changelog.jsonl.
    outcomes.set(second.job, { state: 'finished', result: { ok: true } });
    const done = await run({ execution_job: second.job });
    expect(done).toMatchObject({ success: true, job: second.job, executor: 'cli-curator' });

    const state = readCliCuratorState(brainDir);
    expect(state.targets[path.resolve(cwd)]).toMatchObject({
      id: 'plugin:alpha',
      lastOutcome: 'completed',
      lastJob: second.job,
    });
    const logLines = fs.readFileSync(path.join(brainDir, 'memory-derived', 'cli-curator-changelog.jsonl'), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line));
    expect(logLines).toHaveLength(1);
    expect(logLines[0]).toMatchObject({ targetId: 'plugin:alpha', status: 'completed', job: second.job });
  });

  it('records standalone outcome helper cleanly', () => {
    const brainDir = tmp('cli-curator-outcome-');
    const cwd = tmp('cli-curator-target-');
    const entry = recordCliCuratorOutcome(brainDir, { id: 'repo:demo', name: 'demo', kind: 'repo', cwd }, { success: false, error: 'test failure' });
    expect(entry).toMatchObject({ targetId: 'repo:demo', status: 'failed', summary: 'test failure' });
  });
});
