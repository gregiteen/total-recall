import { describe, it, expect, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { bundledSkillManifest } from 'tr-plugin-skill-manager/bundled-skills';
import { replaceFirstManagedInjectionBlock, heuristicCompact, buildRulesBlock, extractWikilinks, mergeGlobalRuleNodes, isSurfaceCodeStale, compileSurface, selectTier1Rules } from './surface.mjs';
import { ruleFingerprint, conciseSourceHash } from './context-policy.mjs';

const coreSrcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function expectStartupRouting(text) {
  expect(text).toContain('Main Chat stays with the user and owns the plan and its dependencies.');
  expect(text).toContain('For every job submission, use `total-recall meta-harness orchestrate "<task>" --execute --json`.');
  expect(text).toContain('Send one coherent task brief with its context and constraints, without harness or model pins.');
  expect(text).not.toContain('default to hybrid');
  expect(text).not.toMatch(/meta-harness route/);
  expect(text).toContain('Decision selects the harness and model from available evidence.');
  expect(text).toContain('Watch and manage jobs, and check their evidence.');
  expect(text).toContain('Manage PRs and landing branches through checks, review, fixes, and authorized landing.');
  expect(text).toContain('Verify and report closure.');
  expect(text).toContain('A Metaharness worker executes its assignment directly to avoid recursive dispatch.');
  expect(text).toContain('Whenever you find a problem, run `total-recall flag "<problem and evidence>" [--fix "<suggested fix>"]` from the owning registered repository checkout.');
  expect(text).toContain('The CLI records that checkout path so the follow-up can run after a temporary worktree is removed.');
  expect(text).toContain('The Lesson Review follow-up queue sends the problem to Metaharness for investigation and repair.');
  expect(text).not.toMatch(/Do the work yourself|outside your current (scope|task)/);
}

it('includes the routing policy in bootstrap instructions', async () => {
  expectStartupRouting(await buildRulesBlock(null, [], { bootstrap: true }));
});

it('keeps the scaffold skill entrypoint aligned with the Skill Manager projection', () => {
  const manifest = bundledSkillManifest();
  const entrypoint = manifest.skills.find(({ skillId }) => skillId === 'total-recall').files.find(({ path }) => path === 'SKILL.md');
  const skill = fs.readFileSync(path.resolve(coreSrcDir, '..', manifest.prefix, 'total-recall', entrypoint.path));
  expect(crypto.createHash('sha256').update(skill).digest('hex')).toBe(entrypoint.sha256);
});

describe('instruction artifact integrity', () => {
  async function withBrain(layer, test) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-artifacts-'));
    const workspace = path.join(root, layer);
    const agent = path.join(workspace, '.agent');
    const skillsDir = path.join(agent, 'skills');
    const brain = path.join(skillsDir, 'total-recall');
    const config = path.join(brain, 'config');
    const surface = layer === 'global' ? agent : workspace;
    const options = { skillsDir, vaultDir: path.join(brain, 'memory-vault'),
      derivedDir: path.join(brain, 'memory-derived'), instructionsFile: path.join(surface, 'INSTRUCTIONS.md'), semantic: false };
    for (const dir of [config, options.vaultDir, options.derivedDir]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify(['codex']));
    try { await test({ root, surface, config, options }); }
    finally { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); }
  }

  for (const layer of ['global', 'project']) {
    it(`${layer}: compiles capability inventory through a relocated brain access alias`, () => withBrain(layer, async ({ root, options }) => {
      const alias = path.join(root, 'brain-access');
      fs.symlinkSync(path.dirname(options.vaultDir), alias, 'dir');
      const linkedOptions = { ...options, vaultDir: path.join(alias, 'memory-vault') };
      expect((await compileSurface(linkedOptions)).skipped).not.toBe(true);
      const inventory = fs.readFileSync(path.join(options.vaultDir, 'system/plugin-capabilities/installed-capabilities.md'), 'utf8');
      expect(inventory).toContain('x_portability: tenant_private');
      expect(inventory).toContain('x_owner: plugin-capabilities');
      expect((await compileSurface(linkedOptions)).skipped).toBe(true);
    }));

    it(`${layer}: rejects a silent no-op write even with an existing nonempty surface`, () => withBrain(layer, async ({ options }) => {
      fs.writeFileSync(options.instructionsFile, '# stale authored text\n');
      const rename = fs.renameSync.bind(fs);
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (to !== options.instructionsFile) rename(from, to);
      });
      await expect(compileSurface(options)).rejects.toThrow(/verification|read-back/i);
      expect(fs.existsSync(path.join(options.derivedDir, 'vault-hash.txt'))).toBe(false);
    }));

    it(`${layer}: repairs deleted and edited outputs before allowing an unchanged skip`, () => withBrain(layer, async ({ surface, options }) => {
      await compileSurface(options);
      expect(fs.existsSync(path.join(options.vaultDir, 'index.md'))).toBe(false);
      expect(fs.existsSync(path.join(options.vaultDir, 'log.md'))).toBe(false);
      expect((await compileSurface(options)).skipped).toBe(true);
      const shim = path.join(surface, 'AGENTS.md');
      fs.unlinkSync(shim);
      expect((await compileSurface(options)).skipped).not.toBe(true);
      expect(fs.readFileSync(shim, 'utf8')).toContain('Total Recall: start here');
      fs.writeFileSync(options.instructionsFile, '# authored note\n');
      expect((await compileSurface(options)).skipped).not.toBe(true);
      const repaired = fs.readFileSync(options.instructionsFile, 'utf8');
      expect(repaired).toContain('Total Recall: start here');
      expect(repaired).toContain('# authored note');
      expect((await compileSurface(options)).skipped).toBe(true);
    }));

    it(`${layer}: client configuration changes invalidate output reuse`, () => withBrain(layer, async ({ surface, config, options }) => {
      await compileSurface(options);
      fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify(['codex', 'claude-code']));
      expect((await compileSurface(options)).skipped).not.toBe(true);
      expect(fs.readFileSync(path.join(surface, 'CLAUDE.md'), 'utf8')).toContain('Total Recall: start here');
    }));

    it(`${layer}: entry files carry no rules, CLI list, plugin table or command list (ODC-R4, ODC-R5)`, () => withBrain(layer, async ({ surface, options }) => {
      fs.writeFileSync(path.join(options.vaultDir, 'invariants-probe.md'), '---\ntype: memory\nslug: invariants-probe\ncategory: invariants\ntitle: Probe rule\nstatus: active\nconfidence: 1\nimportance: 5\nmodality: must\n---\n\nPROBE-RULE-BODY must never be copied into an entry file.\n');
      await compileSurface(options);
      const entry = fs.readFileSync(path.join(surface, 'AGENTS.md'), 'utf8');
      expect(entry).toContain('Total Recall: start here');
      expect(entry).toMatch(/Total Recall: start here\n\n\*\*CLI-first execution\.\*\*/);
      expect(entry).toContain('total-recall composable-cli create');
      expect(entry).toContain('total-recall automations');
      expectStartupRouting(entry);
      expect(entry).toContain('tr-preflight --ack');
      for (const copied of ['PROBE-RULE-BODY', 'Built-in commands', 'Mandatory Plugin Enforcement', 'Composable Commands']) expect(entry).not.toContain(copied);
      // Structural invariant: the entry file orients the agent and explains the preflight hook, but it
      // never carries the compiled rule bodies, a CLI catalog, a plugin table or a command inventory
      // (those come from the task capsule and `--help`). The old 2048-byte ceiling blocked the
      // instruction needed to tell agents how preflight works, so the guard is now structural: a
      // generous sanity ceiling plus explicit checks for the prohibited bulk.
      expect(entry).toMatch(/## The preflight hook/);
      expect(entry).not.toMatch(/^## Rule\b/m);
      expect(entry).not.toMatch(/^### Rule\b/m);
      expect(entry).not.toMatch(/^\|\s*Plugin\s*\|\s*ID\s*\|/m);
      expect(Buffer.byteLength(entry)).toBeLessThan(12288);
    }));

    it(`${layer}: a vault change rebuilds indexes and rewrites no entry file (ODC-R2, ODC-R5)`, () => withBrain(layer, async ({ surface, options }) => {
      await compileSurface(options);
      const entryFile = path.join(surface, 'AGENTS.md');
      const before = { text: fs.readFileSync(entryFile, 'utf8'), mtime: fs.statSync(entryFile).mtimeMs };
      const vaultHash = fs.readFileSync(path.join(options.derivedDir, 'vault-hash.txt'), 'utf8');
      fs.writeFileSync(path.join(options.vaultDir, 'facts-probe.md'), '---\ntype: memory\nslug: facts-probe\ncategory: facts\ntitle: Probe fact\nstatus: active\n---\n\nA new fact.\n');
      expect((await compileSurface(options)).skipped).not.toBe(true);
      expect(fs.readFileSync(path.join(options.derivedDir, 'vault-hash.txt'), 'utf8')).not.toBe(vaultHash);
      expect(fs.readFileSync(entryFile, 'utf8')).toBe(before.text);
      expect(fs.statSync(entryFile).mtimeMs).toBe(before.mtime);
    }));

    it(`${layer}: a plugin catalog change rewrites no entry file and rebuilds no vault index (ODC-R1)`, () => withBrain(layer, async ({ surface, options }) => {
      await compileSurface(options);
      const entryFile = path.join(surface, 'AGENTS.md');
      const graph = path.join(options.derivedDir, 'graph-index.jsonl');
      const before = { entry: fs.statSync(entryFile).mtimeMs, graph: fs.statSync(graph).mtimeMs };
      fs.writeFileSync(path.join(options.derivedDir, 'cli-index-hash.txt'), 'an older plugin catalog');
      expect((await compileSurface(options)).skipped).not.toBe(true);
      expect(fs.statSync(entryFile).mtimeMs).toBe(before.entry);
      expect(fs.statSync(graph).mtimeMs).toBe(before.graph);
      expect(fs.readFileSync(path.join(options.derivedDir, 'cli-index-hash.txt'), 'utf8')).not.toBe('an older plugin catalog');
      expect((await compileSurface(options)).skipped).toBe(true);
    }));

    it(`${layer}: compiles Hermes as an AGENTS.md client and writes no Hermes memory`, () => withBrain(layer, async ({ surface, config, options }) => {
      fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify({ clients: { hermes: { mode: 'symlink' } } }));
      await compileSurface(options);
      expect(fs.readFileSync(path.join(surface, 'AGENTS.md'), 'utf8')).toContain('Total Recall: start here');
      expect(fs.existsSync(path.join(surface, '.hermes', 'memories'))).toBe(false);
    }));

    it(`${layer}: refuses a cached shim retargeted outside its selected workspace`,() => withBrain(layer, async ({ root, surface, options }) => {
      await compileSurface(options);
      const outside = path.join(root, 'outside.md');
      const content = fs.readFileSync(path.join(surface, 'AGENTS.md'), 'utf8');
      fs.writeFileSync(outside, content);
      fs.unlinkSync(path.join(surface, 'AGENTS.md'));
      fs.symlinkSync(outside, path.join(surface, 'AGENTS.md'));
      await expect(compileSurface(options)).rejects.toThrow(/outside the selected project/);
      expect(fs.readFileSync(outside, 'utf8')).toBe(content);
    }));
  }

  it('completes deferred semantic work after a local-only compilation', () => withBrain('project', async ({ options }) => {
    await compileSurface(options);
    expect((await compileSurface(options)).skipped).toBe(true);
    const buildEmbeddings = vi.fn(async () => ({ built: 1, skipped: 0, failed: 0 }));
    const buildCliIndex = vi.fn(async () => ({ built: 1, skipped: 0, failed: 0 }));
    const semantic = { ...options, semantic: true, buildEmbeddings, buildCliIndex };
    expect((await compileSurface(semantic)).semanticIndexed).toBe(1);
    expect(buildEmbeddings).toHaveBeenCalledOnce();
    expect(buildCliIndex).toHaveBeenCalledOnce();
    expect((await compileSurface(semantic)).skipped).toBe(true);
  }));

  it.each(['missing', 'file', 'symlink'])('rebuilds a legacy OpenClaw registration while preserving %s native memory', mode =>
    withBrain('project', async ({ root, surface, config, options }) => {
      const memoryPath = path.join(surface, 'MEMORY.md');
      const destination = mode === 'symlink' ? path.join(root, 'native.md') : memoryPath;
      const nativeMemory = '# Native memory\n\nThe operator chose option A.\n';
      fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify({
        clients: { openclaw: { mode: 'openclaw', projectionPath: memoryPath } },
      }));
      if (mode !== 'missing') fs.writeFileSync(destination, nativeMemory);
      if (mode === 'symlink') fs.symlinkSync(destination, memoryPath);

      await compileSurface({ ...options, force: true });

      const artifacts = JSON.parse(fs.readFileSync(path.join(options.derivedDir, 'surface-artifacts.json'), 'utf8'));
      expect(artifacts.files.map(entry => entry.file)).toEqual(['INSTRUCTIONS.md', 'AGENTS.md']);
      expect(fs.readFileSync(path.join(surface, 'AGENTS.md'), 'utf8')).toContain('Total Recall: start here');
      if (mode === 'missing') expect(fs.existsSync(memoryPath)).toBe(false);
      else expect(fs.readFileSync(destination, 'utf8')).toBe(nativeMemory);
      if (mode === 'symlink') expect(fs.readlinkSync(memoryPath)).toBe(destination);
    }));
});

describe('compileSurface writes the surface where the harness reads it', () => {
  // Regression: compilePointers stripped a trailing `.agent` from the
  // instructions directory, so the GLOBAL brain (whose instructionsFile is
  // `<home>/.agent/INSTRUCTIONS.md`) computed `<home>` as its base dir and wrote
  // `<home>/INSTRUCTIONS.md`. `<home>/.agent/INSTRUCTIONS.md` -- the file the
  // agent harness actually reads -- was never rewritten and stayed frozen at
  // 2026-05-25 until this was fixed, while compile still reported success and
  // "0 drift". Any layer whose agent dir is literally named `.agent` must still
  // resolve into that directory, not its parent.
  it('writes INSTRUCTIONS.md into an agent dir named .agent, not its parent', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-home-'));
    const agentDir = path.join(home, '.agent');
    const skillsDir = path.join(agentDir, 'skills');
    const vaultDir = path.join(skillsDir, 'total-recall', 'memory-vault');
    const derivedDir = path.join(skillsDir, 'total-recall', 'memory-derived');
    for (const d of [vaultDir, derivedDir, path.join(vaultDir, 'invariants')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    try {
      await compileSurface({
        vaultDir, skillsDir, derivedDir,
        instructionsFile: path.join(agentDir, 'INSTRUCTIONS.md'),
        force: true, semantic: false,
      });
      // The surface belongs in the agent dir the harness reads, even on a first
      // compile where INSTRUCTIONS.md does not exist yet.
      const canonical = path.join(agentDir, 'INSTRUCTIONS.md');
      expect(fs.existsSync(canonical)).toBe(true);
      expect(fs.readFileSync(canonical, 'utf8')).toContain('Total Recall: start here');
      // The relocation bug wrote the surface here instead. It must never return.
      expect(fs.existsSync(path.join(home, 'INSTRUCTIONS.md'))).toBe(false);
      expect(fs.existsSync(path.join(home, 'AGENTS.md'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the surface inside the agent dir when skillsDir lives there', async () => {
    // The real global shape: rebuild.mjs computes instructionsFile as
    // `<agentDir>/INSTRUCTIONS.md` and skillsDir as `<agentDir>/skills`, where
    // agentDir is `<home>/.agent`. The surface must land IN `.agent`, not in
    // `<home>`. The buggy code peeled the trailing `.agent` unconditionally.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-proj-'));
    const agentDir = path.join(home, '.agent');
    const skillsDir = path.join(agentDir, 'skills');
    const vaultDir = path.join(skillsDir, 'total-recall', 'memory-vault');
    const derivedDir = path.join(skillsDir, 'total-recall', 'memory-derived');
    for (const d of [vaultDir, derivedDir, path.join(vaultDir, 'invariants')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    try {
      await compileSurface({
        vaultDir, skillsDir, derivedDir,
        instructionsFile: path.join(agentDir, 'INSTRUCTIONS.md'),
        force: true, semantic: false,
      });
      expect(fs.readFileSync(path.join(agentDir, 'INSTRUCTIONS.md'), 'utf8')).toContain('Total Recall: start here');
      expect(fs.existsSync(path.join(home, 'INSTRUCTIONS.md'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('writes client shims beside INSTRUCTIONS.md, never into a nested .agent dir', async () => {
    // Regression: plugin-store.mjs passed `instructionsFile` as
    // `<project>/.agent/INSTRUCTIONS.md` for a PROJECT brain, so compilePointers
    // put `AGENTS.md`/`CLAUDE.md` in `<project>/.agent/` -- a directory no
    // harness reads. The install still reported `compilation.ok: true`, so every
    // plugin install silently refreshed nothing the agent actually sees.
    //
    // The surface directory is the PROJECT ROOT for a project brain, so all
    // shims must be siblings of INSTRUCTIONS.md there.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-shimroot-'));
    const agentDir = path.join(root, '.agent');
    const skillsDir = path.join(agentDir, 'skills');
    const vaultDir = path.join(skillsDir, 'total-recall', 'memory-vault');
    const derivedDir = path.join(skillsDir, 'total-recall', 'memory-derived');
    const config = path.join(skillsDir, 'total-recall', 'config');
    for (const d of [vaultDir, derivedDir, path.join(vaultDir, 'invariants'), config]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(config, 'clients.json'), JSON.stringify(['codex', 'claude-code']));
    try {
      await compileSurface({
        vaultDir, skillsDir, derivedDir,
        instructionsFile: path.join(root, 'INSTRUCTIONS.md'),
        force: true, semantic: false,
      });
      // Harness-facing shims belong at the project root...
      for (const file of ['INSTRUCTIONS.md', 'AGENTS.md', 'CLAUDE.md']) {
        expect(fs.existsSync(path.join(root, file)), `${file} should be at the project root`).toBe(true);
      }
      // ...and must NOT be buried in `.agent/`, which is where the bug put them.
      for (const file of ['AGENTS.md', 'CLAUDE.md', 'INSTRUCTIONS.md']) {
        expect(fs.existsSync(path.join(agentDir, file)), `${file} must not land in .agent/`).toBe(false);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('renders the same verified concise directive in bootstrap and task surfaces', async () => {
  const rule = { slug: 'short', category: 'invariants', status: 'active', body: 'Historical detail '.repeat(400) };
  const policy = { slug: 'routing', category: 'decisions', status: 'active', tags: ['context:policy'],
    body: JSON.stringify({ rules: { 'project:short': { source_hash: ruleFingerprint(rule), actions: ['universal'], directive: 'Preserve data.' } } }) };
  rule.x_context_concise = { source_hash: conciseSourceHash(rule), verdict: 'verified', directive: 'Preserve data.' };
  const block = await buildRulesBlock(null, [rule, policy], { bootstrap: true });
  expect(block).toContain('Preserve data.');
  expect(block).not.toContain('Historical detail');
  await expect(buildRulesBlock(null, [{ ...rule, body: 'Changed detail '.repeat(400) }, policy], { bootstrap: true })).resolves.not.toContain('Preserve data.');
});

describe('Surface Routing Accuracy', () => {

  it('does not replace injected-memory examples inside fenced code blocks', () => {
    const raw = [
      '# Skill',
      '<!-- BEGIN INJECTED MEMORY: do not edit by hand; rebuilt by total-recall surface -->',
      'old live block',
      '<!-- END INJECTED MEMORY -->',
      '',
      '```markdown',
      '<!-- BEGIN INJECTED MEMORY: do not edit by hand; rebuilt by total-recall surface -->',
      'example block',
      '<!-- END INJECTED MEMORY -->',
      '```',
      ''
    ].join('\n');

    const updated = replaceFirstManagedInjectionBlock(raw, 'new live block');

    expect(updated).toContain('new live block');
    expect(updated).toContain('example block');
  });

  it('heuristically compacts nodes to be within 180 characters and non-redundant', () => {
    const node = {
      title: 'Never run tsc directly',
      body: 'Always use the start-here script that handles environment variables and configures paths correctly.'
    };
    const compacted = heuristicCompact(node);
    expect(compacted).toBe('Never run tsc directly — Always use the start-here script that handles environment variables and configures paths correctly.');
    expect(compacted.length).toBeLessThanOrEqual(180);

    const redundantNode = {
      title: 'Always use single quotes',
      body: 'Always use single quotes in JavaScript files to maintain consistency across the codebase.'
    };
    const compactedRedundant = heuristicCompact(redundantNode);
    // Since the body starts with the title, titleIsEcho fires and uses body directly (more info for agents)
    expect(compactedRedundant).toBe('Always use single quotes in JavaScript files to maintain consistency across the codebase.');

    // Categorized nodes get modality markers
    const invariantNode = {
      title: 'Never run tsc',
      body: 'Use start-here scripts.',
      category: 'invariants',
      modality: 'must'
    };
    const compactedInvariant = heuristicCompact(invariantNode);
    expect(compactedInvariant).toBe('[MUST] Never run tsc: Use start-here scripts.');
  });

  it('compiles only invariants, preferences, and anti-patterns (category partitioning)', async () => {
    const nodes = [
      { slug: 'rule1', category: 'invariants', title: 'Always run tests', body: 'Must run tests.', status: 'active' },
      { slug: 'rule2', category: 'preferences', title: 'Single quotes', body: 'Use single quotes.', status: 'active' },
      { slug: 'rule3', category: 'anti-patterns', title: 'No global variables', body: 'Avoid globals.', status: 'active' },
      { slug: 'fact1', category: 'facts', title: 'Server port', body: 'Port is 3000.', status: 'active' }
    ];

    const block = await buildRulesBlock(null, nodes);
    expect(block).toContain('Always run tests');
    expect(block).toContain('Single quotes');
    expect(block).toContain('No global variables');
    expect(block).not.toContain('Server port'); // facts should be excluded (category partitioning)
  });

  describe('extractWikilinks', () => {
    it('extracts standard wikilinks correctly', () => {
      const body = 'Check out [[some-slug]] and [[another-slug|with alias]].';
      const links = extractWikilinks(body);
      expect(links).toEqual(['some-slug', 'another-slug']);
    });

    it('extracts relative Markdown link targets and excludes absolute URLs', () => {
      const body = 'See [also](./patterns/atomic-writes.md) or visit [Google](https://google.com).';
      const links = extractWikilinks(body);
      expect(links).toEqual(['atomic-writes']);
    });

    it('returns empty array when no links are present', () => {
      const body = 'Plain text without any links.';
      const links = extractWikilinks(body);
      expect(links).toEqual([]);
    });
  });
});

describe('mergeGlobalRuleNodes', () => {
  const rule = (slug, category, body = slug) => ({ slug, category, status: 'active', importance: 5, title: slug, body });

  it('adds global rules to a project that lacks them', () => {
    const merged = mergeGlobalRuleNodes([rule('own', 'invariants')], [rule('shared', 'anti-patterns')]);
    expect(merged.map((n) => n.slug)).toEqual(['own', 'shared']);
    expect(merged[1]._layer).toBe('global');
  });

  it('lets a project rule override a global rule with the same slug', () => {
    const merged = mergeGlobalRuleNodes([rule('same', 'invariants', 'project wording')], [rule('same', 'invariants', 'global wording')]);
    expect(merged).toHaveLength(1);
    expect(merged[0].body).toBe('project wording');
  });

  it('keeps a global rule when a descriptive project record has the same slug', () => {
    const fact = rule('same', 'facts', 'project evidence');
    const invariant = rule('same', 'invariants', 'global requirement');
    expect(mergeGlobalRuleNodes([fact], [invariant])).toEqual([
      fact,
      { ...invariant, _layer: 'global' },
    ]);
  });

  it('keeps global facts and concepts out of the surfaces', () => {
    const merged = mergeGlobalRuleNodes([], [rule('a-fact', 'facts'), rule('a-pref', 'preferences')]);
    expect(merged.map((n) => n.slug)).toEqual(['a-pref']);
  });

  it('does not mutate the cached global nodes', () => {
    const globalNode = rule('shared', 'invariants');
    mergeGlobalRuleNodes([], [globalNode]);
    expect(globalNode._layer).toBeUndefined();
  });

  it('preserves all unknown required rules without lossy overflow summaries', async () => {
    const prev = process.env.TR_RULE_BUDGET_CHARS;
    process.env.TR_RULE_BUDGET_CHARS = JSON.stringify({ corrections: 200 });
    try {
      const nodes = Array.from({ length: 16 }, (_, i) => ({
        ...rule(`c${i}`, 'anti-patterns', `Correction number ${i} body`),
        title: `Correction number ${i}`,
        modality: 'should',
        created: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
      }));
      const block = await buildRulesBlock(null, nodes);
      expect(block).toContain('16 corrections');
      for (let i = 0; i < 16; i++) expect(block).toContain(`Correction number ${i}`);
      expect(block).not.toMatch(/\d+ more, one line each/);
      expect(block).not.toContain('not shown');
    } finally {
      if (prev === undefined) delete process.env.TR_RULE_BUDGET_CHARS;
      else process.env.TR_RULE_BUDGET_CHARS = prev;
    }
  });

  it('always writes MUST rules in full even when the budget is exhausted', async () => {
    const prev = process.env.TR_RULE_BUDGET_CHARS;
    process.env.TR_RULE_BUDGET_CHARS = JSON.stringify({ corrections: 1 });
    try {
      const nodes = [
        { ...rule('m1', 'anti-patterns', 'The full text of a must rule that has to be visible.'), modality: 'must', title: 'Must rule' },
      ];
      const block = await buildRulesBlock(null, nodes);
      expect(block).toContain('The full text of a must rule that has to be visible.');
      expect(block).not.toMatch(/more, one line each/);
    } finally {
      if (prev === undefined) delete process.env.TR_RULE_BUDGET_CHARS;
      else process.env.TR_RULE_BUDGET_CHARS = prev;
    }
  });

  it('renders explicitly shared global rules in the project rules block', async () => {
    const merged = mergeGlobalRuleNodes([], [
      { ...rule('global-rule', 'anti-patterns'), title: 'Global correction', modality: 'must', tags: ['context:universal'] },
      { ...rule('personal-rule', 'preferences'), title: 'Private preference' },
    ]);
    const block = await buildRulesBlock(null, merged);
    expect(block).toContain('1 corrections');
    expect(block).toContain('Global correction');
    expect(block).not.toContain('Private preference');
  });
});

describe('isSurfaceCodeStale', () => {
  it('is false for the code this process loaded and true once the file on disk changes', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-stale-')), 'surface.mjs');
    fs.writeFileSync(file, 'v1');
    const loaded = crypto.createHash('sha256').update('v1').digest('hex');
    expect(isSurfaceCodeStale(file, loaded)).toBe(false);
    fs.writeFileSync(file, 'v2');
    expect(isSurfaceCodeStale(file, loaded)).toBe(true);
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('reports fresh code for the running module', () => {
    expect(isSurfaceCodeStale()).toBe(false);
  });
});

describe('readRuleBudgets', () => {
  it('reads surface.yml, lets a project override the global brain, and lets the env override both', async () => {
    const { readRuleBudgets } = await import('./surface.mjs');
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-budget-'));
    fs.mkdirSync(path.join(skills, 'total-recall', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(skills, 'total-recall', 'config', 'surface.yml'),
      'rules:\n  invariants_budget_chars: 12345\n  corrections_budget_chars: 0\n',
    );
    const prev = process.env.TR_RULE_BUDGET_CHARS;
    delete process.env.TR_RULE_BUDGET_CHARS;
    try {
      const b = readRuleBudgets(skills);
      expect(b.invariants).toBe(12345);
      expect(b.corrections).toBeUndefined(); // 0 is ignored, falls back to the default
      process.env.TR_RULE_BUDGET_CHARS = JSON.stringify({ invariants: 99 });
      expect(readRuleBudgets(skills).invariants).toBe(99);
    } finally {
      if (prev === undefined) delete process.env.TR_RULE_BUDGET_CHARS;
      else process.env.TR_RULE_BUDGET_CHARS = prev;
      fs.rmSync(skills, { recursive: true, force: true });
    }
  });
});

describe('readContextBudget', () => {
  it('defaults to the fixed totals and lets surface.yml and the env override them', async () => {
    const { readContextBudget } = await import('./surface.mjs');
    const skills = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ctx-budget-'));
    fs.mkdirSync(path.join(skills, 'total-recall', 'config'), { recursive: true });
    const prev = process.env.TR_CONTEXT_BUDGET_TOKENS;
    delete process.env.TR_CONTEXT_BUDGET_TOKENS;
    try {
      expect(readContextBudget(skills)).toEqual({ total_tokens: 4000, bootstrap_total_tokens: 16000 });

      fs.writeFileSync(
        path.join(skills, 'total-recall', 'config', 'surface.yml'),
        'budget:\n  bootstrap_total_tokens: 12000\n  total_tokens: 0\n',
      );
      const fromFile = readContextBudget(skills);
      expect(fromFile.bootstrap_total_tokens).toBe(12000);
      expect(fromFile.total_tokens).toBe(4000); // 0 is ignored, falls back to the default

      process.env.TR_CONTEXT_BUDGET_TOKENS = JSON.stringify({ bootstrap_total_tokens: 333 });
      expect(readContextBudget(skills).bootstrap_total_tokens).toBe(333);
    } finally {
      if (prev === undefined) delete process.env.TR_CONTEXT_BUDGET_TOKENS;
      else process.env.TR_CONTEXT_BUDGET_TOKENS = prev;
      fs.rmSync(skills, { recursive: true, force: true });
    }
  });
});

describe('compileSurface silent no-op surface write', () => {
  it('fails loudly when a surface write silently leaves the file stale', async () => {
    const { compileSurface } = await import('./surface.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-surface-noop-'));
    const vaultDir = path.join(root, '.agent', 'skills', 'total-recall', 'memory-vault');
    const skillsDir = path.join(root, '.agent', 'skills');
    const derivedDir = path.join(root, '.agent', 'skills', 'total-recall', 'memory-derived');
    const instructionsFile = path.join(root, 'INSTRUCTIONS.md');
    fs.mkdirSync(path.join(skillsDir, 'total-recall', 'config'), { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'total-recall', 'config', 'clients.json'), JSON.stringify({ clients: { claude: {} } }));
    fs.writeFileSync(instructionsFile, 'STALE_BEFORE_COMPILE\n');
    const origWriteFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, ...rest) => {
      if (String(target).includes('INSTRUCTIONS.md')) return undefined;
      return origWriteFileSync(target, data, ...rest);
    });
    try {
      await expect(
        compileSurface({ vaultDir, skillsDir, derivedDir, instructionsFile, force: true, semantic: false }),
      ).rejects.toThrow(/Instruction read-back verification failed|Cannot update instruction surface/);
    } finally {
      writeSpy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('compileSurface both-layer harness readback (R13)', () => {
  it('writes verifiable global and project instruction surfaces and client shims that harnesses read on disk', async () => {
    const { compileSurface } = await import('./surface.mjs');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-surface-r13-'));
    try {
      const layers = [
        { name: 'global', base: path.join(root, 'home'), slug: 'r13-global-invariant', body: 'Always verify global layer readback.' },
        { name: 'project', base: path.join(root, 'repo'), slug: 'r13-project-invariant', body: 'Always verify project layer readback.' },
      ];
      for (const layer of layers) {
        const skillsDir = path.join(layer.base, '.agent', 'skills');
        const trDir = path.join(skillsDir, 'total-recall');
        const vaultDir = path.join(trDir, 'memory-vault');
        const derivedDir = path.join(trDir, 'memory-derived');
        const instructionsFile = layer.name === 'global'
          ? path.join(trDir, 'INSTRUCTIONS.md')
          : path.join(layer.base, 'INSTRUCTIONS.md');
        fs.mkdirSync(path.join(trDir, 'config'), { recursive: true });
        fs.mkdirSync(path.join(vaultDir, 'invariants'), { recursive: true });
        fs.mkdirSync(path.join(layer.base, '.agents', 'rules'), { recursive: true });
        fs.writeFileSync(
          path.join(trDir, 'config', 'clients.json'),
          JSON.stringify({ clients: { 'claude-code': {}, antigravity: {} } }),
        );
        fs.writeFileSync(
          path.join(vaultDir, 'invariants', `${layer.slug}.md`),
          `---\nid: ${layer.slug}\ntype: rule\ncategory: invariants\ntitle: ${layer.slug}\nseverity: high\n---\n\n${layer.body}\n`,
        );

        await compileSurface({ vaultDir, skillsDir, derivedDir, instructionsFile, force: true, semantic: false });

        const compiled = fs.readFileSync(instructionsFile, 'utf8');
        expect(compiled).toContain('total-recall tr-preflight --ack');

        const shimDir = path.dirname(instructionsFile);
        const claudeShim = fs.readFileSync(path.join(shimDir, 'CLAUDE.md'), 'utf8');
        const agyShim = fs.readFileSync(path.join(shimDir, '.agents', 'rules', 'AGENTS.md'), 'utf8');
        expect(claudeShim).toContain('total-recall tr-preflight --ack');
        expect(agyShim).toContain('total-recall tr-preflight --ack');
        expect(claudeShim.trim()).toBe(compiled.trim());
        expect(agyShim.trim()).toBe(compiled.trim());
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('tier 1 lead rules are field-based, never slug-based', () => {
  const rule = (slug, extra = {}) => ({ slug, category: 'invariants', status: 'active', title: slug, body: `Body of ${slug}`, ...extra });

  it('selects only priority absolute, immutability, importance >= 5, or the tier:1 tag', () => {
    const nodes = [
      rule('absolute-rule', { priority: 'absolute' }),
      rule('immutable-rule', { immutable: true }),
      rule('important-rule', { importance: 5 }),
      rule('tier-tagged', { tags: ['tier:1'] }),
      rule('ordinary', { importance: 3 }),
      rule('former-critical-slug-1'),
      rule('former-critical-slug-2', { importance: 4 }),
    ];
    expect(selectTier1Rules(nodes).map(n => n.slug)).toEqual(['absolute-rule', 'immutable-rule', 'important-rule', 'tier-tagged']);
  });

  it('never promotes a rule because of its slug, even the former hardcoded pair', async () => {
    for (const slug of ['invariants-8cd098fd', 'invariants-dc116371']) {
      const plain = rule(slug, { importance: 1 });
      expect(selectTier1Rules([plain])).toEqual([]);
      // The block must not lead with a bare slug: importance 1 sorts it after the absolute lead rule.
      const block = await buildRulesBlock(null, [plain, rule('lead', { priority: 'absolute' })], { total: 20000 });
      expect(block.indexOf('[lead]')).toBeGreaterThan(-1);
      expect(block.indexOf(`[${slug}]`)).toBeGreaterThan(block.indexOf('[lead]'));
    }
  });

  it('leads with every qualifying rule, renders each rule once, and keeps the surrounding size limits', async () => {
    const nodes = [
      rule('lead-a', { priority: 'absolute', body: 'Lead A body.' }),
      rule('lead-b', { importance: 5, body: 'Lead B body.' }),
      rule('lead-c', { tags: ['tier:1'], body: 'Lead C body.' }),
      rule('tail', { importance: 2, body: 'Tail body.' }),
    ];
    const block = await buildRulesBlock(null, nodes, { total: 20000 });
    for (const slug of ['lead-a', 'lead-b', 'lead-c', 'tail']) expect(block).toContain(`[${slug}]`);
    for (const slug of ['lead-a', 'lead-b', 'lead-c']) expect(block.indexOf(`[${slug}]`)).toBeLessThan(block.indexOf('[tail]'));
    // A rule promoted to tier 1 is not also rendered again in the trailing section.
    expect(block.split('[lead-a]')).toHaveLength(2);
    // A small non-tier-1 rule still compiles inside the default token budget.
    expect(await buildRulesBlock(null, [rule('tail-only', { importance: 1, body: 'Tail only.' })])).toContain('[tail-only]');
  });

  it('names no rule slug in core source outside specs', () => {
    const files = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.mjs') && !entry.name.endsWith('.spec.mjs')) files.push(full);
      }
    };
    walk(coreSrcDir);
    expect(files.length).toBeGreaterThan(0);
    // A concrete memory slug: a rule category prefix plus a hex suffix.
    const slugPattern = /\b(?:invariants|preferences|anti-patterns)-[0-9a-f]{6,}\b/;
    const offenders = files.filter(file => slugPattern.test(fs.readFileSync(file, 'utf8')));
    expect(offenders.map(file => path.relative(coreSrcDir, file))).toEqual([]);
  });
});

