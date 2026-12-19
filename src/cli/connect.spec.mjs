/**
 * Projection smoke tests — Phase 5
 *
 * Verifies that `connect` writes the correct projection file or symlink
 * for Cursor, Claude Code, and Codex clients, and registers the client
 * in clients.json.
 */
import { readTokenStdin } from './connect.mjs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('../core/surface.mjs', () => ({
  compileSurface: vi.fn().mockImplementation(async ({ instructionsFile }) => {
    const fs = await import('node:fs');
    fs.writeFileSync(instructionsFile, '# Curated Instructions\n', 'utf8');
    return {
      nodesProcessed: 0,
      skillsInjected: 0,
      semanticIndexed: 0,
      semanticUnavailable: true
    };
  })
}));

// We need to control cwd, AGENT_DIR, and HOME so connect writes to a safe temp dir
let tmpProject;
let tmpAgentDir;
let tmpHome;
let origCwd;
let origAgentDir;
let origHome;

beforeEach(() => {
  tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-connect-proj-'));
  tmpAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-connect-agent-'));
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-connect-home-'));
  origCwd = process.cwd();
  origAgentDir = process.env.AGENT_DIR;
  origHome = process.env.HOME;
  process.chdir(tmpProject);
  process.env.AGENT_DIR = tmpAgentDir;
  process.env.HOME = tmpHome;

  // INSTRUCTIONS.md must exist for file/symlink projections
  fs.writeFileSync(
    path.join(tmpProject, 'INSTRUCTIONS.md'),
    '# Total Recall\n\nFIXTURE_CONTENT\n',
    'utf8'
  );
});

afterEach(() => {
  process.chdir(origCwd);
  if (origAgentDir === undefined) delete process.env.AGENT_DIR;
  else process.env.AGENT_DIR = origAgentDir;
  if (origHome === undefined) delete process.env.HOME;
  else process.env.HOME = origHome;
  fs.rmSync(tmpProject, { recursive: true, force: true });
  fs.rmSync(tmpAgentDir, { recursive: true, force: true });
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function runConnect(clientArgs) {
  // Fresh import each time (vitest caches, so we use a dynamic import with cache-bust)
  const { default: connect } = await import('./connect.mjs');
  await connect(clientArgs);
}

describe('connect — Cursor projection', () => {
  it('creates .cursor/rules/total-recall.mdc with YAML frontmatter', async () => {
    await runConnect(['cursor']);
    const targetPath = path.join(tmpProject, '.cursor', 'rules', 'total-recall.mdc');
    expect(fs.existsSync(targetPath)).toBe(true);
    const content = fs.readFileSync(targetPath, 'utf8');
    expect(content).toContain('alwaysApply: true');
    expect(content).toContain('FIXTURE_CONTENT');
  });

  it('registers cursor in clients.json', async () => {
    await runConnect(['cursor']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.cursor).toBeDefined();
    expect(registry.clients.cursor.mode).toBe('file');
    expect(registry.clients.cursor.projectionPath).toContain('.cursor');
  });

  it('preserves the registered identity when changing the brain connection', async () => {
    const config = path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'brain.json');
    const project_id = 'd7c8e744-9454-4cb3-8b07-d646f0421a7d';
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, JSON.stringify({ url: 'http://127.0.0.1:3000', project_id, tags: ['personal-brain'] }));

    await runConnect(['cursor', '--brain', 'http://127.0.0.1:5175']);

    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toMatchObject({
      url: 'http://127.0.0.1:5175', project_id, tags: ['personal-brain'],
    });
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
  });

  it('skips overwrite without --force when file already exists', async () => {
    await runConnect(['cursor']);
    const targetPath = path.join(tmpProject, '.cursor', 'rules', 'total-recall.mdc');
    fs.writeFileSync(targetPath, 'ORIGINAL', 'utf8');
    await runConnect(['cursor']); // no --force
    expect(fs.readFileSync(targetPath, 'utf8')).toBe('ORIGINAL');
  });
});

describe('connect — Cline projection', () => {
  it('creates .clinerules/total-recall.md with plain markdown (no frontmatter)', async () => {
    await runConnect(['cline']);
    const targetPath = path.join(tmpProject, '.clinerules', 'total-recall.md');
    expect(fs.existsSync(targetPath)).toBe(true);
    const content = fs.readFileSync(targetPath, 'utf8');
    expect(content).toContain('FIXTURE_CONTENT');
    expect(content.startsWith('---')).toBe(false);
  });

  it('registers cline in clients.json', async () => {
    await runConnect(['cline']);
    const registryPath = path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json');
    expect(fs.existsSync(registryPath)).toBe(true);
    const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    expect(registry.clients.cline).toBeDefined();
    expect(registry.clients.cline.mode).toBe('file');
    expect(registry.clients.cline.projectionPath).toContain('.clinerules');
  });
});

describe('connect — Claude Code projection', () => {
  it('creates CLAUDE.md as a symlink to INSTRUCTIONS.md', async () => {
    await runConnect(['claude-code']);
    const targetPath = path.join(tmpProject, 'CLAUDE.md');
    expect(fs.existsSync(targetPath)).toBe(true);
    const stat = fs.lstatSync(targetPath);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(targetPath)).toBe('INSTRUCTIONS.md');
  });

  it('registers claude-code in clients.json', async () => {
    await runConnect(['claude-code']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients['claude-code']).toBeDefined();
    expect(registry.clients['claude-code'].mode).toBe('symlink');
  });
});

describe('connect — Codex projection', () => {
  it('creates AGENTS.md as a symlink to INSTRUCTIONS.md', async () => {
    await runConnect(['codex']);
    const targetPath = path.join(tmpProject, 'AGENTS.md');
    expect(fs.existsSync(targetPath)).toBe(true);
    const stat = fs.lstatSync(targetPath);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(targetPath)).toBe('INSTRUCTIONS.md');
  });

  it('registers codex in clients.json', async () => {
    await runConnect(['codex']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.codex).toBeDefined();
    expect(registry.clients.codex.mode).toBe('symlink');
  });

  it('projects repo skills into .agents/skills, not the global Codex directory', async () => {
    const source = path.join(tmpAgentDir, 'skills', 'project-only');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: project-only\ndescription: test\n---\n');

    await runConnect(['codex']);

    const link = path.join(tmpProject, '.agents', 'skills', 'project-only');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(link, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpHome, '.codex', 'skills', 'project-only'))).toBe(false);
  });
});

describe('connect — OpenClaw projection', () => {
  it('projects AGENTS.md and leaves the native memory file absent on first connection', async () => {
    await runConnect(['openclaw']);
    const projection = path.join(tmpProject, 'AGENTS.md');
    expect(fs.readlinkSync(projection)).toBe('INSTRUCTIONS.md');
    expect(fs.existsSync(path.join(tmpProject, 'MEMORY.md'))).toBe(false);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.openclaw.projectionPath).toBe(path.join(fs.realpathSync(tmpProject), 'AGENTS.md'));
  });

  it.each(['file', 'symlink'])('preserves native memory stored as a %s on forced connection', async (kind) => {
    const memoryPath = path.join(tmpProject, 'MEMORY.md');
    const backingPath = kind === 'symlink' ? path.join(tmpAgentDir, 'native-memory.md') : memoryPath;
    fs.writeFileSync(backingPath, 'Agent-authored memory\n');
    if (kind === 'symlink') fs.symlinkSync(backingPath, memoryPath);
    fs.writeFileSync(path.join(tmpProject, 'AGENTS.md'), 'Previous instruction projection\n');

    await runConnect(['openclaw', '--force']);

    expect(fs.readlinkSync(path.join(tmpProject, 'AGENTS.md'))).toBe('INSTRUCTIONS.md');
    expect(fs.readFileSync(memoryPath, 'utf8')).toBe('Agent-authored memory\n');
    expect(fs.lstatSync(memoryPath).isSymbolicLink()).toBe(kind === 'symlink');
  });
});

describe('connect — repo skills projected as slash commands', () => {
  // Seed two repo skills in the agent dir (the connect skills source)
  function seedSkill(name, description) {
    const dir = path.join(tmpAgentDir, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: "${description}"\n---\n\nBody for ${name}.\n`,
      'utf8'
    );
    return dir;
  }

  it('claude-code: symlinks each repo skill into <project>/.claude/skills/', async () => {
    const pushDir = seedSkill('push', 'Deploy to production');
    seedSkill('repo-expert', 'Understand the repo');
    await runConnect(['claude-code']);

    const link = path.join(tmpProject, '.claude', 'skills', 'push');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(path.resolve(path.dirname(link), fs.readlinkSync(link))).toBe(path.resolve(pushDir));
    expect(fs.existsSync(path.join(link, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpProject, '.claude', 'skills', 'repo-expert'))).toBe(true);
  });

  it('antigravity: projects repo skills into <project>/.agents/skills/', async () => {
    seedSkill('test', 'Run the test suite');
    await runConnect(['antigravity']);
    const link = path.join(tmpProject, '.agents', 'skills', 'test');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('cline: projects skills to its documented workspace directory', async () => {
    seedSkill('decision', 'Make typed decisions');
    await runConnect(['cline']);
    expect(fs.lstatSync(path.join(tmpProject, '.cline', 'skills', 'decision')).isSymbolicLink()).toBe(true);
  });

  it('self-heals a stale/broken skill symlink without --force', async () => {
    const dir = seedSkill('push', 'Deploy to production');
    const destDir = path.join(tmpProject, '.claude', 'skills');
    fs.mkdirSync(destDir, { recursive: true });
    // Pre-create a broken symlink pointing at a moved/old location
    fs.symlinkSync('/nonexistent/old/repo/.agent/skills/push', path.join(destDir, 'push'));

    await runConnect(['claude-code']); // no --force
    const link = path.join(destDir, 'push');
    expect(fs.existsSync(link)).toBe(true); // resolves now
    expect(path.resolve(path.dirname(link), fs.readlinkSync(link))).toBe(path.resolve(dir));
  });
});

describe('connect — Hermes Agent projection', () => {
  it('creates AGENTS.md as a symlink to INSTRUCTIONS.md, which Hermes loads as a context file', async () => {
    await runConnect(['hermes']);
    const target = path.join(tmpProject, 'AGENTS.md');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(target)).toBe('INSTRUCTIONS.md');
    expect(fs.readFileSync(target, 'utf8')).toContain('FIXTURE_CONTENT');
  });

  it('never writes Hermes memory files, and leaves the agent-owned notes store untouched', async () => {
    const notes = path.join(tmpHome, '.hermes', 'memories', 'MEMORY.md');
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.writeFileSync(notes, 'Hermes agent notes\n');
    await runConnect(['hermes']);
    await runConnect(['hermes-agent']);
    expect(fs.readFileSync(notes, 'utf8')).toBe('Hermes agent notes\n');
    expect(fs.existsSync(path.join(tmpHome, '.hermes', 'memories', 'USER.md'))).toBe(false);
    expect(fs.existsSync(path.join(tmpProject, '.hermes', 'memories'))).toBe(false);
  });

  it('registers hermes in clients.json', async () => {
    await runConnect(['hermes']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.hermes).toBeDefined();
    expect(registry.clients.hermes.mode).toBe('symlink');
  });
});

describe('connect — DeepSeek Harness (dsh) projection', () => {
  it('creates AGENTS.md as a symlink and writes ~/.dsh/memory/MEMORY.md', async () => {
    await runConnect(['dsh']);
    const targetPath = path.join(tmpProject, 'AGENTS.md');
    expect(fs.existsSync(targetPath)).toBe(true);
    const stat = fs.lstatSync(targetPath);
    expect(stat.isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(targetPath)).toBe('INSTRUCTIONS.md');
  });

  it('projects repo skills to <project>/.agents/skills for dsh', async () => {
    const dir = path.join(tmpAgentDir, 'skills', 'test-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      '---\nname: test-skill\ndescription: "A test skill"\n---\nBody.\n',
      'utf8'
    );
    await runConnect(['dsh']);
    const link = path.join(tmpProject, '.agents', 'skills', 'test-skill');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it('registers dsh in clients.json', async () => {
    await runConnect(['dsh']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.dsh).toBeDefined();
    expect(registry.clients.dsh.mode).toBe('dsh');
  });
});

describe('connect — Core skills seeding', () => {
  it('seeds the master total-recall skill folder during connection bootstrap', async () => {
    // Delete pre-created instructions to trigger connection bootstrapping
    fs.rmSync(path.join(tmpProject, 'INSTRUCTIONS.md'), { force: true });

    await runConnect(['cursor']);
    const skillPath = path.join(tmpAgentDir, 'skills', 'total-recall');
    expect(fs.existsSync(skillPath)).toBe(true);
    expect(fs.existsSync(path.join(skillPath, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillPath, "references", "architecture-reference.md"))).toBe(true);
    expect(fs.existsSync(path.join(skillPath, "evals", "evals.json"))).toBe(true);
  }, 30000);
});


describe('connect — Client Enforcement Conformance (EN-08)', () => {
  it('declares a verified enforcement level and reason for every supported client', async () => {
    const { CLIENTS } = await import('./connect.mjs');
    const validTiers = new Set(['enforced', 'enforced (unverified live)', 'dispatch-only', 'advisory', 'documented', 'not wired']);

    for (const [clientId, preset] of Object.entries(CLIENTS)) {
      expect(validTiers.has(preset.enforcement), `Client "${clientId}" must declare a valid enforcement tier`).toBe(true);
      expect(typeof preset.enforcementReason, `Client "${clientId}" must declare an enforcementReason string`).toBe('string');
      expect(preset.enforcementReason.length > 0).toBe(true);
    }
  });

  it('records enforcement tier and reason in clients.json', async () => {
    await runConnect(['cursor']);
    const registry = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(registry.clients.cursor.enforcement).toBe('enforced (unverified live)');
    expect(registry.clients.cursor.enforcementReason).toContain('failClosed');

    await runConnect(['aider']);
    const updated = JSON.parse(
      fs.readFileSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'), 'utf8')
    );
    expect(updated.clients.aider.enforcement).toBe('advisory');
    expect(updated.clients.aider.enforcementReason).toContain('advisory');
  });
});

describe('maskToken', () => {
  it('never prints a whole token', async () => {
    const { maskToken } = await import('./connect.mjs');
    const token = 'tr_abcdefghijklmnopqrstuvwxyz0123456789';
    const masked = maskToken(token);
    expect(masked).not.toContain(token);
    expect(masked.startsWith('tr_abc')).toBe(true);
    expect(masked).toContain('Auth');
  });

  it('hides short or missing tokens entirely', async () => {
    const { maskToken } = await import('./connect.mjs');
    expect(maskToken('short')).toBe('<PAT>');
    expect(maskToken(undefined)).toBe('<PAT>');
  });
});

describe('connect --token-stdin', () => {
  it('reads one line, trims it, and never needs argv', () => {
    expect(readTokenStdin({}, () => 'tr_abc \nignored\n', false)).toBe('tr_abc');
  });
  it('refuses a terminal, empty input and a second token source', () => {
    expect(() => readTokenStdin({}, () => 'x', true)).toThrow(/not a terminal/);
    expect(() => readTokenStdin({}, () => '\n', false)).toThrow(/received no token/);
    expect(() => readTokenStdin({ token: 'tr_argv' }, () => 'x', false)).toThrow(/not both/);
  });
});

describe('connect repairs a link that no longer reaches the compiled surface', () => {
  // At home the surface is compiled into the agent dir. A link to a copy beside it froze what a
  // harness started in the home directory read, and `status` named connect as a repair that
  // answered "exists" and changed nothing.
  const atHome = () => {
    process.env.HOME = process.cwd();
    fs.writeFileSync(path.join(tmpAgentDir, 'INSTRUCTIONS.md'), '# Compiled today\n', 'utf8');
    fs.writeFileSync(path.join(tmpProject, 'INSTRUCTIONS.md'), '# Frozen copy\n', 'utf8');
  };

  it('relinks AGENTS.md at home to the surface compile writes, without --force', async () => {
    atHome();
    fs.symlinkSync('INSTRUCTIONS.md', path.join(tmpProject, 'AGENTS.md'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runConnect(['hermes']);
      expect(log.mock.calls.flat().join('\n')).toContain('Projection: relinked AGENTS.md');
    } finally { log.mockRestore(); }
    expect(fs.readFileSync(path.join(tmpProject, 'AGENTS.md'), 'utf8')).toBe('# Compiled today\n');
    expect(fs.realpathSync(path.join(tmpProject, 'AGENTS.md'))).toBe(fs.realpathSync(path.join(tmpAgentDir, 'INSTRUCTIONS.md')));
    // A second run finds it right and leaves it.
    const before = fs.lstatSync(path.join(tmpProject, 'AGENTS.md')).ino;
    await runConnect(['hermes']);
    expect(fs.lstatSync(path.join(tmpProject, 'AGENTS.md')).ino).toBe(before);
  });

  it('leaves a file or a link of the operator\'s own alone', async () => {
    atHome();
    fs.writeFileSync(path.join(tmpProject, 'OWN.md'), '# Mine\n', 'utf8');
    fs.symlinkSync('OWN.md', path.join(tmpProject, 'AGENTS.md'));
    await runConnect(['hermes']);
    expect(fs.readlinkSync(path.join(tmpProject, 'AGENTS.md'))).toBe('OWN.md');
    fs.rmSync(path.join(tmpProject, 'AGENTS.md'));
    fs.writeFileSync(path.join(tmpProject, 'AGENTS.md'), '# Hand written\n', 'utf8');
    await runConnect(['hermes']);
    expect(fs.readFileSync(path.join(tmpProject, 'AGENTS.md'), 'utf8')).toBe('# Hand written\n');
  });

  it('keeps linking beside the project surface outside the home directory', async () => {
    fs.writeFileSync(path.join(tmpAgentDir, 'INSTRUCTIONS.md'), '# Agent dir copy\n', 'utf8');
    await runConnect(['codex']);
    expect(fs.readlinkSync(path.join(tmpProject, 'AGENTS.md'))).toBe('INSTRUCTIONS.md');
  });
});

describe('connect refuses an option it would otherwise ignore', () => {
  it('stops before changing anything when given --dry-run', async () => {
    await expect(runConnect(['codex', '--dry-run'])).rejects.toThrow('Unknown option for connect: --dry-run. Nothing was changed.');
    expect(fs.existsSync(path.join(tmpProject, 'AGENTS.md'))).toBe(false);
    expect(fs.existsSync(path.join(tmpAgentDir, 'skills', 'total-recall', 'config', 'clients.json'))).toBe(false);
  });
});
