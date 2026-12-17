import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isBrainState, rsyncExcludes, findBrainState, BRAIN_STATE } from './brain-state.mjs';
import { findUnapprovedScaffoldVaultEntries } from './scaffold-vault.mjs';
import { syncScaffold } from '../../scripts/sync-scaffold.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('isBrainState', () => {
  // Each of these actually shipped or clobbered something. They are the
  // regression set, not illustrative examples.
  it('classifies the files that caused real incidents', () => {
    expect(isBrainState('skills-registry/index.yaml')).toBe(true); // 3.25.0: shipped 562 personal paths
    expect(isBrainState('research-queue.jsonl')).toBe(true); // 3.25.2: shipped queued topics
    for (const file of ['research-queue.jsonl.bak', 'research-agenda.jsonl', 'research-agenda.jsonl.bak']) {
      expect(isBrainState(file)).toBe(true);
      expect(isBrainState(`nested/${file}`)).toBe(true);
      expect(rsyncExcludes()).toContain(file);
    }
    expect(isBrainState('config/secrets.enc')).toBe(true);
    expect(isBrainState('memory-vault/facts/x.md')).toBe(true);
    expect(isBrainState('memory-inbox/lesson-placements/review.json')).toBe(true);
    expect(isBrainState('derived/embeddings.db')).toBe(true); // legacy scaffold state
    expect(isBrainState('embeddings.db')).toBe(true);
  });

  it('treats real templates as templates', () => {
    expect(isBrainState('SKILL.md')).toBe(false);
    expect(isBrainState('references/cli-reference.md')).toBe(false);
    expect(isBrainState('scripts/sync-repo.mjs')).toBe(false);
    expect(isBrainState('subagents/total-recall-diagnostician.md')).toBe(false);
  });

  it('matches a state directory at ANY depth, not just the first segment', () => {
    // Checking only the leading segment is how nested state slipped through.
    expect(isBrainState('a/b/skills-registry/index.yaml')).toBe(true);
    expect(isBrainState('modules/agents/logs/run.txt')).toBe(true);
  });

  it('matches by extension so new secret/backup files are covered on arrival', () => {
    expect(isBrainState('anything.enc')).toBe(true);
    expect(isBrainState('deep/dir/whatever.backup')).toBe(true);
    expect(isBrainState('x.log')).toBe(true);
  });

  it('handles empty and odd input without throwing', () => {
    expect(isBrainState('')).toBe(false);
    expect(isBrainState(undefined)).toBe(false);
  });
});

describe('public scaffold vault allowlist', () => {
  it('allows only the authored public seed and rejects preference and config entries', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-scaffold-vault-'));
    const vault = path.join(root, 'memory-vault');
    const put = (file, value) => {
      const target = path.join(vault, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, value);
    };
    try {
      put('invariants/operating-instructions.md', 'Public product instructions');
      put('preferences/private-preference.md', 'Private preference');
      put('config/private.yml', 'private: true');
      expect(findUnapprovedScaffoldVaultEntries(vault)).toEqual([
        'memory-vault/config/private.yml',
        'memory-vault/preferences/private-preference.md',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('rsyncExcludes', () => {
  it('emits directory, file and glob forms for every manifest entry', () => {
    const ex = rsyncExcludes();
    expect(ex).toContain('memory-vault/');
    expect(ex).toContain('skills-registry/');
    expect(ex).toContain('memory-inbox/');
    expect(ex).toContain('research-queue.jsonl');
    expect(ex).toContain('*.enc');
    expect(ex.length).toBe(
      BRAIN_STATE.dirs.size + BRAIN_STATE.files.size + BRAIN_STATE.extensions.size,
    );
  });
});

describe('findBrainState', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-state-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports state hiding in a template tree and ignores real templates', () => {
    fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'skills-registry'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '#');
    fs.writeFileSync(path.join(dir, 'references/cli.md'), '#');
    fs.writeFileSync(path.join(dir, 'skills-registry/index.yaml'), 'skills: {}');
    fs.writeFileSync(path.join(dir, 'research-queue.jsonl'), '{}');

    const found = findBrainState(dir);
    expect(found).toContain('skills-registry');
    expect(found).toContain('research-queue.jsonl');
    expect(found).not.toContain('SKILL.md');
  });

  it('returns empty for a missing root rather than throwing', () => {
    expect(findBrainState(path.join(dir, 'nope'))).toEqual([]);
  });
});

describe('the shipped scaffold', () => {
  it('projects only the verified owner files and preserves adjacent Core templates', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-owner-scaffold-'));
    const scaffold = 'scaffold/.agent/skills/';
    const adjacent = [
      'total-recall/memory-vault/invariants/operating-instructions.md',
      'total-recall/plugins/example/plugin.json',
    ];
    const put = (file, content) => {
      const absolute = path.join(root, file);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, content);
      return absolute;
    };
    try {
      for (const file of ['package.json', 'package-lock.json', 'src/core/brain-state.json']) {
        put(file, fs.readFileSync(path.join(REPO, file)));
      }
      for (const file of adjacent) put(scaffold + file, file);
      put('.agent/skills/start/SKILL.md', 'Live instructions');
      const { manifest } = syncScaffold(root);
      expect(manifest.skills.map(skill => skill.scope)).toEqual(['global', 'global', 'global', 'global']);
      expect(manifest.skills.flatMap(skill => skill.files)).toHaveLength(120);
      expect(syncScaffold(root, { check: true }).drift).toEqual([]);
      expect(fs.readFileSync(path.join(root, scaffold, 'start/SKILL.md'), 'utf8')).not.toContain('Live instructions');
      for (const file of adjacent) expect(fs.readFileSync(path.join(root, scaffold, file), 'utf8')).toBe(file);

      const executable = path.join(root, scaffold, 'project-management/hooks/on-issue-update.sh');
      fs.chmodSync(executable, 0o644);
      expect(() => syncScaffold(root, { check: true })).toThrow(/on-issue-update\.sh/);
      expect(syncScaffold(root).drift).toEqual(['project-management/hooks/on-issue-update.sh']);
      put(scaffold + 'total-recall/memory-vault/preferences/extra.md', 'Private state');
      expect(() => syncScaffold(root)).toThrow(/Unexpected scaffold path/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('carries no per-brain state (the release gate, asserted in-suite)', () => {
    // The gate checks curated seeds and hash-pinned bundled owner source.
    // Installed plugins remain per-brain state and must never be overwritten.
    expect(isBrainState('plugins/installed/config/secrets.enc')).toBe(true);
    const output = execFileSync(process.execPath, [path.join(REPO, 'scripts/check-scaffold-state.mjs')], { cwd: REPO, encoding: 'utf8' });
    expect(output).toContain('carries no per-brain state');
  });

  it('ships a brain-state manifest identical to the canonical one', () => {
    // sync-repo REFUSES to run without it, so a drifted copy is as dangerous
    // as a missing one.
    const canonical = fs.readFileSync(path.join(REPO, 'src/core/brain-state.json'), 'utf8');
    const shipped = fs.readFileSync(
      path.join(REPO, 'scaffold/.agent/skills/total-recall/scripts/brain-state.json'),
      'utf8',
    );
    expect(shipped).toBe(canonical);
  });

  it('the gate script exits non-zero when state is present', () => {
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-gate-'));
    try {
      for (const relative of ['scripts/check-scaffold-state.mjs', 'scripts/scaffold-plugins.json', 'src/core/brain-state.mjs', 'src/core/brain-state.json', 'src/core/scaffold-vault.mjs', 'package.json']) {
        const destination = path.join(fake, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(path.join(REPO, relative), destination);
      }
      const brain = path.join(fake, 'scaffold/.agent/skills/total-recall');
      fs.mkdirSync(path.join(brain, 'scripts'), { recursive: true });
      fs.copyFileSync(path.join(REPO, 'src/core/brain-state.json'), path.join(brain, 'scripts/brain-state.json'));
      fs.mkdirSync(path.join(brain, 'memory-vault/invariants'), { recursive: true });
      fs.copyFileSync(
        path.join(REPO, 'scaffold/.agent/skills/total-recall/memory-vault/invariants/operating-instructions.md'),
        path.join(brain, 'memory-vault/invariants/operating-instructions.md'),
      );
      fs.cpSync(path.join(REPO, 'scaffold/.agent/skills/total-recall/plugins'), path.join(brain, 'plugins'), { recursive: true });
      const run = () => execFileSync(process.execPath, [path.join(fake, 'scripts/check-scaffold-state.mjs')], { cwd: fake, encoding: 'utf8', stdio: 'pipe' });
      expect(run()).toContain('carries no per-brain state');
      fs.mkdirSync(path.join(brain, 'derived'));
      fs.writeFileSync(path.join(brain, 'derived/embeddings.db'), 'fixture');
      expect(run).toThrow();
      fs.rmSync(path.join(brain, 'derived'), { recursive: true });
      const source = path.join(brain, 'plugins/auth/plugin.json');
      const original = fs.readFileSync(source);
      fs.appendFileSync(source, '\n');
      expect(run).toThrow();
      fs.writeFileSync(source, original);
      fs.writeFileSync(path.join(brain, 'plugins/auth/leaked.enc'), 'fixture');
      expect(run).toThrow();
    } finally {
      fs.rmSync(fake, { recursive: true, force: true });
    }
  });
});
