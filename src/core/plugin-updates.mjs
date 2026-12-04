/** Automatic maintenance keeps every installed plugin current with the source it was installed from. */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { discoverPlugins, listBundledPlugins } from './plugin-loader.mjs';
import { describePlugin } from './plugin-store.mjs';
import { hashPluginDir } from './plugin-bundle.mjs';
import { DEFAULT_PLUGIN_IDS } from './default-plugins.mjs';
import { comparePackageVersions } from './package-version.mjs';

const execFileAsync = promisify(execFile);

/** The commit a git source's default branch points at now. */
export async function remoteGitHead(ref) {
  const { stdout } = await execFileAsync('git', ['ls-remote', '--', ref, 'HEAD'], { timeout: 30_000 });
  const commit = stdout.split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`No HEAD commit advertised by ${ref}`);
  return commit;
}

async function peerSha({ id, ref }) {
  const { listPeerPlugins } = await import('./plugin-peers.mjs');
  const host = ref.slice('peer:'.length, ref.lastIndexOf('/'));
  const { peers } = await listPeerPlugins();
  const peer = peers.find(p => p.hostname === host || p.ip === host);
  if (!peer) throw new Error(`Mesh peer '${host}' is not reachable`);
  const offered = (peer.plugins || []).find(p => p.id === id);
  if (!offered?.sha256) throw new Error(`Mesh peer '${host}' no longer shares '${id}'`);
  return offered.sha256;
}

async function gitOut(dir, args, timeout = 30_000) {
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], { timeout });
  return stdout.trim();
}

/**
 * Whether a linked plugin's checkout can be fast-forwarded safely. Only a work tree whose root is
 * the plugin, on its upstream's default branch, with no uncommitted tracked changes and nothing
 * unpushed qualifies; anything else is left to its owner. Fetches the upstream; changes nothing else.
 */
export async function inspectLinkedCheckout(dir, { run = gitOut } = {}) {
  let root;
  try { root = await run(dir, ['rev-parse', '--show-toplevel']); } catch { return { reason: 'not a git checkout' }; }
  if (fs.realpathSync(root) !== fs.realpathSync(dir)) return { reason: 'not a git checkout' };
  let branch;
  try { branch = await run(dir, ['symbolic-ref', '--short', '-q', 'HEAD']); } catch { return { reason: 'detached HEAD' }; }
  let upstream;
  try { upstream = await run(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']); } catch { return { reason: 'no upstream' }; }
  const remote = upstream.slice(0, upstream.indexOf('/'));
  if (!remote || upstream.slice(remote.length + 1) !== branch) return { reason: 'not on the default branch' };
  try {
    const advertised = await run(dir, ['ls-remote', '--symref', remote, 'HEAD'], 60_000);
    const defaultBranch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(advertised)?.[1];
    if (defaultBranch && defaultBranch !== branch) return { reason: 'not on the default branch' };
    await run(dir, ['fetch', '-q', remote, branch], 60_000);
  } catch {
    return { reason: 'upstream unreachable' };
  }
  if (await run(dir, ['status', '--porcelain', '--untracked-files=no'])) return { reason: 'uncommitted changes' };
  const [ahead, behind] = (await run(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])).split(/\s+/).map(Number);
  if (ahead > 0) return { reason: 'unpushed commits' };
  if (!behind) return { reason: 'up to date' };
  return { behind, from: await run(dir, ['rev-parse', 'HEAD']), to: await run(dir, ['rev-parse', '@{upstream}']) };
}

/**
 * Compare an installed default plugin with the copy this package ships.
 * `current` same bytes; `behind` / `ahead` by version; `differs` same version, other bytes
 * (an edited copy, or one installed from its owner's checkout); `unknown` when the package
 * ships no such plugin or either side cannot be read.
 */
export function defaultPackageState(plugin, bundled = listBundledPlugins) {
  try {
    const shipped = bundled().find(p => p.id === plugin.id && p.valid);
    if (!shipped) return { package_state: 'unknown' };
    const versions = { package_version: shipped.manifest.version };
    const installed = plugin.sha256 || hashPluginDir(plugin.dir).sha256;
    if (hashPluginDir(shipped.dir).sha256 === installed) return { package_state: 'current', ...versions };
    const order = comparePackageVersions(plugin.version, shipped.manifest.version);
    return { package_state: order === -1 ? 'behind' : order === 1 ? 'ahead' : 'differs', ...versions };
  } catch {
    return { package_state: 'unknown' };
  }
}

/**
 * Decide whether one installed plugin is behind its source.
 * Returns { status, install? } where install is the source to reinstall from.
 */
export async function checkPlugin(plugin, { gitHead = remoteGitHead, peerHash = peerSha, bundled = listBundledPlugins, linkedCheckout = inspectLinkedCheckout } = {}) {
  const { id, source } = plugin;
  // The filesystem decides, not the record: a linked plugin is its owner's checkout (often
  // recorded long ago as a copy). It is never replaced; a clean checkout that is only behind its
  // upstream is fast-forwarded, so install clones nobody develops in do not drift.
  if (plugin.linked || source?.kind === 'link') {
    const ref = source?.ref || plugin.dir;
    const state = await linkedCheckout(plugin.dir);
    return state.behind ? { status: 'linked-behind', ref, behind: state.behind, from: state.from, to: state.to } : { status: 'linked', ref, reason: state.reason };
  }
  if (DEFAULT_PLUGIN_IDS.includes(id) && source?.kind !== 'git') {
    return { status: 'package', ...defaultPackageState(plugin, bundled) };
  }
  // A copy that records itself (or nothing) as its source has no upstream to follow.
  if (!source?.ref || (source.kind === 'local' && path.resolve(source.ref) === path.resolve(plugin.dir))) {
    return { status: 'unmanaged', error: 'No install source recorded; reinstall it from its git repository or a mesh peer with --replace to keep it updated' };
  }
  switch (source.kind) {
    case 'public':
      // A public share link pins one content hash by design.
      return { status: 'pinned', ref: source.ref };
    case 'bundled': {
      const shipped = bundled().find(p => p.id === id);
      if (!shipped) return { status: 'failed', error: `Bundled plugin '${id}' is no longer shipped in this package; reinstall it from its git repository with: total-recall plugin install <git-url> --global --replace` };
      return hashPluginDir(shipped.dir).sha256 === plugin.installed_sha256 ? { status: 'current' } : { status: 'behind', install: id };
    }
    case 'git': {
      if (source.pinned) return { status: 'pinned', ref: source.ref, commit: source.commit };
      const head = await gitHead(source.ref);
      return head === source.commit ? { status: 'current', commit: head } : { status: 'behind', install: source.ref, from: source.commit || null, to: head };
    }
    case 'peer': {
      const sha = await peerHash({ id, ref: source.ref });
      return sha === plugin.installed_sha256 ? { status: 'current' } : { status: 'behind', install: source.ref, from: plugin.installed_sha256, to: sha };
    }
    case 'local': {
      if (!source.ref || !fs.existsSync(source.ref)) {
        return { status: 'failed', error: `Installed from a directory that no longer exists (${source.ref}); reinstall it from its git repository or a mesh peer with --replace` };
      }
      return hashPluginDir(source.ref).sha256 === plugin.installed_sha256 ? { status: 'current' } : { status: 'behind', install: source.ref };
    }
    default:
      return { status: 'failed', error: `Plugin '${id}' has no recorded install source` };
  }
}

/**
 * Check every installed plugin under the given roots and reinstall the ones that
 * are behind. Surfaces are compiled once by the caller, not once per plugin.
 */
export async function updateInstalledPlugins({ roots = [process.cwd()], dryRun = false, automatic = false, check = checkPlugin, install, discover = discoverPlugins, describe = describePlugin } = {}) {
  if (!install) ({ installPlugin: install } = await import('./plugin-distribution.mjs'));
  const seen = new Set();
  const results = [];
  for (const root of roots) {
    let plugins;
    try { plugins = discover(root); }
    catch (error) { results.push({ root, status: 'failed', error: error.message }); continue; }
    for (const found of plugins) {
      if (found.scope === 'scaffold' || !found.dir || seen.has(found.dir)) continue;
      seen.add(found.dir);
      const row = { id: found.id, scope: found.scope, dir: found.dir };
      results.push(row);
      try {
        const plugin = describe(found);
        row.version = plugin.version;
        row.source = plugin.source?.kind || null;
        const verdict = await check(plugin);
        Object.assign(row, verdict);
        delete row.install;
        if (verdict.status === 'linked-behind' && !dryRun) {
          await gitOut(found.dir, ['merge', '--ff-only', '-q', '@{upstream}'], 120_000);
          row.status = 'linked-updated';
          row.previous_version = plugin.version;
          row.version = JSON.parse(fs.readFileSync(path.join(found.dir, 'plugin.json'), 'utf8')).version;
          continue;
        }
        if (verdict.status !== 'behind' || dryRun) continue;
        const result = await install(verdict.install, {
          projectRoot: root,
          global: found.scope === 'global',
          replace: true,
          recompile: false,
          automatic,
          expectedPluginId: found.id,
          expectedSource: plugin.source,
        });
        if (result.unchanged) {
          row.status = 'current';
          row.version = result.plugin.version;
          row.commit = result.source.commit;
          delete row.from;
          delete row.to;
          continue;
        }
        row.status = 'updated';
        row.previous_version = plugin.version;
        row.version = result.plugin.version;
        if (result.source?.kind === 'git') row.to = result.source.commit;
        row.previous_directory = result.previousDirectory;
      } catch (error) {
        row.status = 'failed';
        row.error = error.message;
      }
    }
  }
  return {
    updated: results.filter(row => row.status === 'updated' || row.status === 'linked-updated').length,
    failed: results.filter(row => row.status === 'failed').length,
    unmanaged: results.filter(row => row.status === 'unmanaged').length,
    results
  };
}
