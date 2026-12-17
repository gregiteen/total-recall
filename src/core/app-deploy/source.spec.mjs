import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  resolveCapabilitySource,
  isProhibitedSecretFile,
  assertSafeSourcePath,
  scanAndVerifyDirectory,
  extractEntriesSafely
} from './source.mjs';
import { packPlugin } from '../plugin-bundle.mjs';
import { listBundledPlugins } from '../plugin-loader.mjs';
import { withFixtureHome } from '../testing/plugin-fixture.mjs';

describe('Capability Source Resolver (app-deploy/source.mjs)', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-source-test-'));
  });

  afterEach(() => {
    if (fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  function createValidPluginFixture(dir, overrides = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const manifest = {
      $schema: 'https://github.com/total-recall/total-recall/blob/main/metadata.plugin.schema.json',
      id: 'test-cap',
      name: 'Test Capability',
      version: '1.0.0',
      description: 'Test capability description for app deployment',
      deploy: {
        targets: ['ssss-app', 'flask', 'nextjs'],
        required_ssss_version: '>=0.9.3',
        access_grants: ['ssss:vault:read']
      },
      skills: [{ id: 'test-cap', path: './skills/test/SKILL.md' }],
      cli: { command: 'test-cap', handler: './cli.mjs' },
      ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'tr-fixture-home', module: 'ui/home.js' }] },
      ...overrides
    };
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
    fs.mkdirSync(path.join(dir, 'skills', 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'skills', 'test', 'SKILL.md'), '# Test Skill\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'cli.mjs'), 'export default function(){}\n', 'utf8');
    return manifest;
  }

  describe('Path & Secret Boundary Checks', () => {
    it('detects prohibited secret and env credential files', () => {
      expect(isProhibitedSecretFile('.env')).toBe(true);
      expect(isProhibitedSecretFile('.env.production')).toBe(true);
      expect(isProhibitedSecretFile('server.key')).toBe(true);
      expect(isProhibitedSecretFile('cert.pem')).toBe(true);
      expect(isProhibitedSecretFile('id_rsa')).toBe(true);
      expect(isProhibitedSecretFile('id_ed25519')).toBe(true);
      expect(isProhibitedSecretFile('secrets.enc')).toBe(true);
      expect(isProhibitedSecretFile('client_secret.json')).toBe(true);

      expect(isProhibitedSecretFile('plugin.json')).toBe(false);
      expect(isProhibitedSecretFile('SKILL.md')).toBe(false);
      expect(isProhibitedSecretFile('cli.mjs')).toBe(false);
    });

    it('enforces assertSafeSourcePath against traversal and absolute paths', () => {
      expect(() => assertSafeSourcePath('../etc/passwd')).toThrow(/illegal traversal/);
      expect(() => assertSafeSourcePath('foo/../../bar')).toThrow(/illegal traversal/);
      expect(() => assertSafeSourcePath('/usr/bin/node')).toThrow(/must be relative/);
      expect(() => assertSafeSourcePath('C:\\Windows\\system32')).toThrow(/forbidden characters/);
      expect(() => assertSafeSourcePath('foo\0bar')).toThrow(/forbidden characters/);
      expect(() => assertSafeSourcePath('')).toThrow(/empty or exceeds/);

      expect(() => assertSafeSourcePath('skills/test/SKILL.md')).not.toThrow();
      expect(() => assertSafeSourcePath('plugin.json')).not.toThrow();
    });
  });

  describe('Local Source Scanning & Safe Extraction', () => {
    it('resolves and stages a valid local capability plugin directory', async () => {
      const srcDir = path.join(tmpRoot, 'plugin-src');
      createValidPluginFixture(srcDir);

      const resolved = await resolveCapabilitySource(srcDir);
      try {
        expect(resolved.id).toBe('test-cap');
        expect(resolved.version).toBe('1.0.0');
        expect(resolved.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(resolved.sourceType).toBe('local');
        expect(fs.existsSync(path.join(resolved.stagedDir, 'plugin.json'))).toBe(true);
        expect(fs.existsSync(path.join(resolved.stagedDir, 'cli.mjs'))).toBe(true);
      } finally {
        resolved.cleanup();
      }
    });

    it('asserts hash pin and rejects on hash mismatch', async () => {
      const srcDir = path.join(tmpRoot, 'plugin-src');
      createValidPluginFixture(srcDir);

      const bogusHash = 'a'.repeat(64);
      await expect(resolveCapabilitySource(srcDir, { expectedHash: bogusHash })).rejects.toThrow(
        /Capability source hash mismatch/
      );
    });

    it('omits regular environment examples from staged source without admitting actual secrets', async () => {
      const srcDir = path.join(tmpRoot, 'template-plugin');
      createValidPluginFixture(srcDir);
      const baseline = scanAndVerifyDirectory(srcDir).sha256;
      fs.writeFileSync(path.join(srcDir, '.env.example'), 'EXAMPLE_TOKEN=placeholder\n');
      const resolved = await resolveCapabilitySource(srcDir);
      try {
        expect(resolved.sha256).toBe(baseline);
        expect(fs.existsSync(path.join(resolved.stagedDir, '.env.example'))).toBe(false);
      } finally {
        resolved.cleanup();
      }
      expect(() => extractEntriesSafely([{ path: '.env.example', data: Buffer.from('placeholder') }], path.join(tmpRoot, 'reject-example'))).toThrow(/prohibited secret file/);
      fs.writeFileSync(path.join(srcDir, '.env.production'), 'SECRET_TOKEN=fixture-only');
      await expect(resolveCapabilitySource(srcDir)).rejects.toThrow(/Prohibited credential file/);
    });

    it('rejects an environment example that is a symbolic link', async () => {
      const srcDir = path.join(tmpRoot, 'template-link-plugin');
      createValidPluginFixture(srcDir);
      fs.symlinkSync(path.join(srcDir, 'plugin.json'), path.join(srcDir, '.env.example'));
      await expect(resolveCapabilitySource(srcDir)).rejects.toThrow(/Prohibited credential file/);
    });

    it('rejects source directory containing prohibited secret files', async () => {
      const srcDir = path.join(tmpRoot, 'leaky-plugin');
      createValidPluginFixture(srcDir);
      fs.writeFileSync(path.join(srcDir, '.env'), 'SECRET_TOKEN=12345', 'utf8');

      await expect(resolveCapabilitySource(srcDir)).rejects.toThrow(/Prohibited credential file/);
    });

    it('excludes root development instruction shims without following their links', async () => {
      const srcDir = path.join(tmpRoot, 'instruction-plugin');
      createValidPluginFixture(srcDir);
      const baseline = scanAndVerifyDirectory(srcDir).sha256;
      const outside = path.join(tmpRoot, 'private-instructions.md');
      fs.writeFileSync(outside, 'private fixture instructions');
      fs.symlinkSync(outside, path.join(srcDir, 'AGENTS.md'));
      fs.writeFileSync(path.join(srcDir, 'INSTRUCTIONS.md'), 'development-only fixture');
      const resolved = await resolveCapabilitySource(srcDir);
      try {
        expect(resolved.sha256).toBe(baseline);
        expect(fs.existsSync(path.join(resolved.stagedDir, 'AGENTS.md'))).toBe(false);
        expect(fs.existsSync(path.join(resolved.stagedDir, 'INSTRUCTIONS.md'))).toBe(false);
      } finally {
        resolved.cleanup();
      }
      fs.mkdirSync(path.join(srcDir, 'src'));
      fs.symlinkSync(outside, path.join(srcDir, 'src', 'AGENTS.md'));
      await expect(resolveCapabilitySource(srcDir)).rejects.toThrow(/Symbolic link detected/);
    });

    it('rejects capability sources containing symbolic links', async () => {
      const srcDir = path.join(tmpRoot, 'symlink-plugin');
      createValidPluginFixture(srcDir);
      const outsideTarget = path.join(tmpRoot, 'secret.txt');
      fs.writeFileSync(outsideTarget, 'classified', 'utf8');
      fs.symlinkSync(outsideTarget, path.join(srcDir, 'linked.txt'));

      await expect(resolveCapabilitySource(srcDir)).rejects.toThrow(/Symbolic link detected/);
    });

    it('resolves in-memory bundle objects with strict hash verification', async () => {
      const srcDir = path.join(tmpRoot, 'bundle-src');
      const manifest = createValidPluginFixture(srcDir);
      const bundle = packPlugin(srcDir, manifest);

      const resolved = await resolveCapabilitySource(bundle, { expectedHash: bundle.sha256 });
      try {
        expect(resolved.sourceType).toBe('bundle');
        expect(resolved.sha256).toBe(bundle.sha256);
        expect(fs.existsSync(path.join(resolved.stagedDir, 'plugin.json'))).toBe(true);
      } finally {
        resolved.cleanup();
      }
    });

    it('resolves bundled plugins by ID', async () => {
      const bundledId = listBundledPlugins()[0]?.id;
      expect(bundledId).toBeTruthy();
      // Isolated project root: a plugin installed in the repo running the suite
      // must not shadow the bundled one.
      const resolved = await resolveCapabilitySource(bundledId, { projectRoot: tmpRoot });
      try {
        expect(resolved.id).toBe(bundledId);
        expect(resolved.sourceType).toBe('bundled');
        expect(resolved.sha256).toMatch(/^[a-f0-9]{64}$/);
        expect(fs.existsSync(path.join(resolved.stagedDir, 'plugin.json'))).toBe(true);
      } finally {
        resolved.cleanup();
      }
    });
  });
});
