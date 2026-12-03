import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validatePluginManifest,
  discoverPlugins,
  getPlugin,
  getPluginCategories,
  getPluginWatchPaths,
  projectPluginsDir,
  globalPluginsDir,
  bundledPluginsDir,
  PACKAGE_ROOT,
  listBundledPlugins,
  getPluginMonetization,
  readPluginsDir
} from './plugin-loader.mjs';

describe('Plugin Loader & Schema Validation', () => {
  describe('validatePluginManifest', () => {
    it('rejects invalid or empty manifests', () => {
      expect(validatePluginManifest(null).valid).toBe(false);
      expect(validatePluginManifest({}).valid).toBe(false);
    });

    it('rejects missing required fields', () => {
      const res = validatePluginManifest({
        id: 'test-plugin'
      });
      expect(res.valid).toBe(false);
      expect(res.errors).toContain("Missing required field 'name'");
      expect(res.errors).toContain("Missing required field 'version'");
      expect(res.errors).toContain("Missing required field 'description' (minimum 5 characters)");
    });

    it('enforces kebab-case id and semver version', () => {
      const res = validatePluginManifest({
        id: 'Invalid_ID!',
        name: 'Test',
        version: 'v1.0',
        description: 'Valid description text'
      });
      expect(res.valid).toBe(false);
      expect(res.errors.some(e => e.includes('Invalid id'))).toBe(true);
      expect(res.errors.some(e => e.includes('Invalid version'))).toBe(true);
    });

    it('accepts a fully conformant plugin manifest', () => {
      const res = validatePluginManifest({
        id: 'my-plugin',
        name: 'My Plugin',
        version: '1.2.3',
        description: 'Valid description of the plugin capability',
        ssss_schemas: {
          categories: [
            { name: 'custom-notes', description: 'Custom plugin notes', node_type: 'memory' }
          ]
        },
        use_cases: ['research'],
        cli: { command: 'my-plugin', handler: './cli.mjs' },
        ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'my-plugin-home', module: 'ui/home.js' }] },
        tasks: [
          { intent: 'Run daily crawl', schedule: '0 0 * * *', command: 'crawl' }
        ]
      });
      expect(res.valid).toBe(true);
      expect(res.errors.length).toBe(0);
    });

    it('rejects a task that has nothing to run', () => {
      const base = { id: 'my-plugin', name: 'My Plugin', version: '1.0.0', description: 'Valid description' };
      const noCommand = validatePluginManifest({ ...base, tasks: [{ intent: 'x', schedule: '0 * * * *' }] });
      expect(noCommand.valid).toBe(false);
      expect(noCommand.errors.some(e => e.includes("must define 'command'"))).toBe(true);
      expect(noCommand.errors.some(e => e.includes("requires 'cli.handler'"))).toBe(true);
    });

    it('rejects malformed schedules and use cases', () => {
      const res = validatePluginManifest({
        id: 'my-plugin', name: 'My Plugin', version: '1.0.0', description: 'Valid description',
        use_cases: ['Not Kebab'],
        cli: { handler: './cli.mjs' },
        tasks: [{ intent: 'x', schedule: 'hourly', command: 'go' }]
      });
      expect(res.valid).toBe(false);
      expect(res.errors.some(e => e.includes('invalid schedule'))).toBe(true);
      expect(res.errors.some(e => e.includes('Invalid use case'))).toBe(true);
    });

    it('validates deploy contract correctly', () => {
      const validDeploy = {
        id: 'cap-plugin',
        name: 'Capability Plugin',
        version: '1.0.0',
        description: 'Valid capability plugin',
        deploy: {
          targets: ['ssss-app', 'flask', 'nextjs'],
          required_ssss_version: '>=0.9.3',
          access_grants: ['ssss:vault:read', 'ssss:events:append'],
          resources: { db: 'sqlite' }
        },
        skills: [{ id: 'cap-plugin', path: './skills/cap/SKILL.md' }],
        ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'cap-plugin-home', module: 'ui/home.js' }] },
        commands: [{ name: 'cap', handler: './cli.mjs' }]
      };
      expect(validatePluginManifest(validDeploy).valid).toBe(true);

      const invalidDeploy = {
        ...validDeploy,
        deploy: {
          targets: [],
          access_grants: ['invalid grant with spaces!']
        }
      };
      const invRes = validatePluginManifest(invalidDeploy);
      expect(invRes.valid).toBe(false);
      expect(invRes.errors.some(e => e.includes("'deploy.targets' must be a non-empty array"))).toBe(true);
      expect(invRes.errors.some(e => e.includes("Invalid access grant"))).toBe(true);
    });

    it('rejects path traversal in artifact paths', () => {
      const traversalManifest = {
        id: 'traversal-plugin',
        name: 'Traversal Plugin',
        version: '1.0.0',
        description: 'Tests security path boundary',
        cli: { command: 't', handler: '../../etc/passwd' },
        skills: [{ id: 's', path: '../secrets/SKILL.md' }],
        commands: [{ name: 'c', handler: '/absolute/path/cli.mjs' }],
        ui: { design_tokens: '../../tokens.yaml' }
      };
      const res = validatePluginManifest(traversalManifest);
      expect(res.valid).toBe(false);
      expect(res.errors.some(e => e.includes('cli.handler must be a safe relative path'))).toBe(true);
      expect(res.errors.some(e => e.includes('invalid or unsafe \'path\''))).toBe(true);
      expect(res.errors.some(e => e.includes('invalid or unsafe \'handler\''))).toBe(true);
      expect(res.errors.some(e => e.includes('ui.design_tokens must be a normalized relative path'))).toBe(true);
    });

    it('validates plugin monetization models and license configuration', () => {
      const paidManifest = {
        id: 'paid-plugin',
        name: 'Paid Plugin',
        version: '1.0.0',
        description: 'Commercial capability with license key',
        ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'paid-plugin-home', module: 'ui/home.js' }] },
        monetization: {
          model: 'take-rate',
          take_rate_basis_points: 250,
          period: 'per-ticket',
          license_key_secret: 'TICKETS_LICENSE_KEY',
          checkout_url: 'https://example.com/checkout'
        }
      };
      const res = validatePluginManifest(paidManifest);
      expect(res.valid).toBe(true);

      const mon = getPluginMonetization({ manifest: paidManifest });
      expect(mon.model).toBe('take-rate');
      expect(mon.requiresLicense).toBe(true);
      expect(mon.priceFormatted).toBe('2.5% platform fee');

      const invalidManifest = {
        ...paidManifest,
        monetization: {
          model: 'unsupported-model',
          take_rate_basis_points: 15000,
          license_key_secret: 'invalid secret with spaces!'
        }
      };
      const invRes = validatePluginManifest(invalidManifest);
      expect(invRes.valid).toBe(false);
      expect(invRes.errors.some(e => e.includes("'monetization.model' must be one of"))).toBe(true);
      expect(invRes.errors.some(e => e.includes("'monetization.take_rate_basis_points' must be an integer between 0 and 10000"))).toBe(true);
      expect(invRes.errors.some(e => e.includes("'monetization.license_key_secret' must be an uppercase alphanumeric identifier"))).toBe(true);
    });
  });

  describe('plugin directories', () => {
    it('keeps plugins inside the brain directory, never directly under .agent/', () => {
      expect(projectPluginsDir('/p')).toBe(path.join('/p', '.agent', 'skills', 'total-recall', 'plugins'));
      expect(globalPluginsDir()).toMatch(/[\\/]skills[\\/]total-recall[\\/]plugins$/);
      expect(globalPluginsDir()).not.toMatch(/\.agent[\\/]plugins$/);
    });

    it('lists the bundled plugins shipped with the package, all valid', () => {
      const bundled = listBundledPlugins();
      expect(bundled.length).toBeGreaterThan(0);
      const skillManagerEntry = fileURLToPath(import.meta.resolve('tr-plugin-skill-manager/bundled-skills'));
      const skillManagerSource = fs.realpathSync(path.resolve(path.dirname(skillManagerEntry), '..'));
      expect(bundled.find(plugin => plugin.id === 'skill-manager')).toMatchObject({ dir: skillManagerSource });
      for (const p of bundled) {
        // A templated plugin is invalid by construction; each one is rebuilt by
        // hand with its own Home. This assertion is the migration gauge.
        expect(p.errors, `${p.id} has no valid native Home`).toEqual([]);
        expect(p.valid).toBe(true);
        if (p.id !== 'skill-manager') {
          expect(
            p.dir.startsWith(bundledPluginsDir()) ||
            p.dir.startsWith(path.join(PACKAGE_ROOT, '.agent', 'skills', 'total-recall', 'plugins'))
          ).toBe(true);
        }
        expect(p.manifest.use_cases === undefined || Array.isArray(p.manifest.use_cases)).toBe(true);
      }
    });

    it('ignores dot-prefixed staging directories', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-plugin-staging-'));
      try {
        const staging = path.join(projectPluginsDir(root), '.staging-x-1234');
        fs.mkdirSync(staging, { recursive: true });
        fs.writeFileSync(path.join(staging, 'plugin.json'), JSON.stringify({ id: 'x' }));
        expect(discoverPlugins(root).some(p => p.id === 'x')).toBe(false);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('discoverPlugins & category extraction', () => {
    // Self-contained fixture. These tests used to read a developer's private
    // project (a sibling directory outside the repository), so they could
    // only ever pass on one machine — and the plugin they depended on is gone
    // even there. Build the manifest we assert against instead.
    let fixtureRoot;
    let previousAgentDir;

    beforeAll(() => {
      fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-plugin-loader-'));
      // Plugins are discovered only from the shared folder, so the fixture is that folder.
      previousAgentDir = process.env._TR_TEST_AGENT_DIR;
      process.env._TR_TEST_AGENT_DIR = path.join(fixtureRoot, '.agent');
      const pluginDir = path.join(fixtureRoot, '.agent', 'skills', 'total-recall', 'plugins', 'scientific-frontiers');
      fs.mkdirSync(path.join(pluginDir, 'watched'), { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, 'plugin.json'),
        JSON.stringify({
          id: 'scientific-frontiers',
          name: 'Scientific Frontiers Engine',
          version: '1.0.0',
          description: 'Fixture plugin used by the plugin-loader tests.',
          ssss_schemas: {
            categories: [
              { name: 'research' },
              { name: 'benchmarks' },
              { name: 'user-projects' },
            ],
          },
          // A native Home is mandatory: the plugin owns its own interface.
          ui: { home: 'home', design_tokens: 'DESIGN.md', elements: [{ id: 'home', kind: 'panel', tag: 'scientific-frontiers-home', module: 'ui/home.js' }] },
          // getPluginWatchPaths only returns paths that exist on disk.
          compile: { watch: ['watched'] },
        }),
      );
    });

    afterAll(() => {
      if (previousAgentDir === undefined) delete process.env._TR_TEST_AGENT_DIR;
      else process.env._TR_TEST_AGENT_DIR = previousAgentDir;
      fs.rmSync(fixtureRoot, { recursive: true, force: true });
    });

    it('discovers plugins in the shared folder', () => {
      const plugins = discoverPlugins(fixtureRoot);
      const sf = plugins.find(p => p.id === 'scientific-frontiers');
      expect(sf).toBeDefined();
      expect(sf.valid).toBe(true);
      expect(sf.manifest.name).toBe('Scientific Frontiers Engine');
    });

    it('labels the shared directory global when invoked from its home root', () => {
      vi.stubEnv('AGENT_DIR', path.join(fixtureRoot, '.agent'));
      try {
        expect(getPlugin('scientific-frontiers', fixtureRoot)?.scope).toBe('global');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('retrieves specific plugin with getPlugin', () => {
      const plugin = getPlugin('scientific-frontiers', fixtureRoot);
      expect(plugin).toBeDefined();
      expect(plugin.id).toBe('scientific-frontiers');
    });

    it('returns null for nonexistent plugin', () => {
      const plugin = getPlugin('nonexistent-plugin', fixtureRoot);
      expect(plugin).toBeNull();
    });

    it('extracts all SSSS categories declared by active plugins', () => {
      const categories = getPluginCategories(fixtureRoot);
      const names = categories.map(c => c.name);
      expect(names).toContain('research');
      expect(names).toContain('benchmarks');
      expect(names).toContain('user-projects');
    });

    it('collects watch paths for compiler', () => {
      const watchPaths = getPluginWatchPaths(fixtureRoot);
      expect(watchPaths.length).toBeGreaterThan(0);
    });
  });

  describe('broken installs', () => {
    it('reports a link whose target is missing as an invalid, removable plugin and still ignores plain folders', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugins-broken-'));
      try {
        fs.symlinkSync(path.join(dir, 'gone-target'), path.join(dir, 'gone'));
        fs.mkdirSync(path.join(dir, 'not-a-plugin'));
        fs.mkdirSync(path.join(dir, 'ok'));
        fs.writeFileSync(path.join(dir, 'ok', 'plugin.json'), JSON.stringify({ id: 'ok', name: 'Ok', version: '1.0.0', description: 'x', author: 'x' }));
        const found = readPluginsDir(dir, 'project');
        const broken = found.find((p) => p.id === 'gone');
        expect(broken).toMatchObject({ broken: true, linked: true, valid: false });
        expect(broken.errors[0]).toMatch(/Linked plugin target is missing: .*gone-target.*plugin remove gone/);
        expect(found.some((p) => p.id === 'not-a-plugin')).toBe(false);
        expect(found.find((p) => p.id === 'ok')).toBeTruthy();
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
