import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { collectAudit, collectIdentity, isPassthrough } from '../../cli.mjs';
import { checkSecrets } from './secret-firewall.mjs';
import { failure, gitText, helpOnly, invocation, outgoingPush, output, prospectiveCommit, repoId, stateStore, trJson } from './_support.mjs';

const isWorkflow = file => file === '.github/workflows' || file.startsWith('.github/workflows/');

export const machineEmail = address => {
  const domain = address.split('@')[1]?.toLowerCase();
  return !domain || !domain.includes('.') || /\.(local|lan|home|internal|localdomain)$/.test(domain) || domain === 'localhost';
};

// Only send the Auth credential to GitHub's fixed API origin. Reject ambiguous
// paths, embedded credentials and unknown providers rather than guessing privacy.
export function githubRepository(remote) {
  if (typeof remote !== 'string') return null;
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)$/i.exec(remote.trim());
  if (!match) return null;
  const name = match[2].replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return null;
  return { owner: match[1], name };
}

async function visibility(ctx, destination) {
  const target = githubRepository(destination);
  if (!target) throw new Error('Cannot verify repository visibility for internal project records');
  const repository = repoId(ctx);
  const remote = createHash('sha256').update(destination).digest('hex');
  let store;
  let cached;
  try {
    store = await stateStore(ctx, 'visibility');
    cached = store.read({})[repository];
  } catch { /* Live visibility can still prove the rule. */ }
  let value;
  try {
    const secret = trJson(ctx, ['auth', 'secret', 'get', 'github_token', '--json']);
    if (!secret.found || typeof secret.value !== 'string' || !secret.value || /[\r\n\0]/.test(secret.value)) throw new Error('Auth unavailable');
    const response = await fetch('https://api.github.com/repos/' + encodeURIComponent(target.owner) + '/' + encodeURIComponent(target.name), {
      headers: { Authorization: 'Bearer ' + secret.value, Accept: 'application/vnd.github+json', 'User-Agent': 'Total-Recall-Git' },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (response.ok) {
      const data = await response.json();
      if (typeof data.full_name === 'string' && data.full_name.toLowerCase() === (target.owner + '/' + target.name).toLowerCase()) {
        value = data.visibility?.toUpperCase();
      }
    }
  } catch { /* Never include HTTP or Auth diagnostics in guard output. */ }
  if (['PUBLIC', 'PRIVATE', 'INTERNAL'].includes(value)) {
    if (store) {
      try {
        const cache = store.read({});
        cache[repository] = { value, remote, checkedAt: new Date().toISOString() };
        store.write(cache);
      } catch { /* A verified live result is sufficient. */ }
    }
    return value;
  }
  // Cached public status can deny a push. Never use stale private status to
  // authorize disclosure after a repository may have become public.
  if (cached?.remote === remote && cached.value === 'PUBLIC' &&
      Date.now() - Date.parse(cached.checkedAt) < 24 * 60 * 60 * 1000) return cached.value;
  throw new Error('Cannot verify repository visibility for internal project records');
}

function commitDestinations(ctx) {
  if (!String(ctx.git(['remote']).stdout || '').trim()) return [];
  const result = ctx.git(['remote', 'get-url', '--push', '--all', 'origin']);
  if (result.status !== 0) throw new Error('Cannot verify repository visibility for internal project records');
  return String(result.stdout || '').trim().split('\n').filter(Boolean);
}

export async function checkRules(args, ctx) {
  const call = invocation(args, ctx);
  if (!['commit', 'push'].includes(call.command) || helpOnly(args)) return;
  let prospective;
  try {
    const paths = new Set();
    let destinations;
    // GitHub reads workflows only from the commit a ref points to, so a push is checked on
    // its tips; history may carry an upstream's workflows that a later merge deleted.
    const workflowPaths = new Set();
    const checkIdentity = text => {
      const emails = [...text.matchAll(/<([^<>\s]+)>/g)].map(m => m[1]);
      if (!emails.length || emails.some(machineEmail)) throw new Error('Refusing a machine-derived identity');
    };
    if (call.command === 'commit') {
      prospective = prospectiveCommit(call.ctx, call.args);
      call.ctx = prospective.ctx;
      for (const type of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) checkIdentity(gitText(call.ctx, ['var', type]));
      const authorAt = call.args.findIndex(a => a === '--author');
      const author = authorAt >= 0 ? call.args[authorAt + 1] : call.args.find(a => a.startsWith('--author='))?.slice(9);
      if (author) checkIdentity(author);
      // --amend and -C/-c reuse identities from history unless reset-author is set.
      if (!call.args.includes('--reset-author')) {
        const reuseAt = call.args.findIndex(a => ['-C', '-c', '--reuse-message', '--reedit-message'].includes(a));
        const reuse = reuseAt >= 0 ? call.args[reuseAt + 1] : call.args.find(a => /^--(reuse|reedit)-message=/.test(a))?.split('=').slice(1).join('=');
        if (reuse || call.args.includes('--amend')) checkIdentity(gitText(call.ctx, ['show', '-s', '--format=%an <%ae>', reuse || 'HEAD']));
      }
      for (const file of gitText(call.ctx, ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z', '--']).split('\0').filter(Boolean)) {
        paths.add(file);
        workflowPaths.add(file);
      }
    } else {
      const { commits, tips, destinations: actualDestinations } = outgoingPush(call.ctx, call.args);
      destinations = actualDestinations;
      const tipSet = new Set(tips || commits);
      for (const commit of commits) {
        checkIdentity(gitText(call.ctx, ['show', '-s', '--format=%an <%ae>%n%cn <%ce>', commit]));
        for (const file of gitText(call.ctx, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean)) {
          paths.add(file);
          if (tipSet.has(commit)) workflowPaths.add(file);
        }
      }
      // A tip the remote already has sends no commits but still moves a ref.
      for (const tip of tipSet) {
        if (commits.includes(tip)) continue;
        for (const file of gitText(call.ctx, ['ls-tree', '-r', '--name-only', '-z', tip]).split('\0').filter(Boolean)) {
          paths.add(file);
          workflowPaths.add(file);
        }
      }
    }
    if ([...workflowPaths].some(isWorkflow)) return { refuse: 'Workflow files are prohibited (.github/workflows)' };
    if ([...paths].some(file => file.startsWith('docs/projects/'))) {
      if (call.command === 'commit') destinations = commitDestinations(call.ctx);
      if (!Array.isArray(destinations) || (call.command === 'push' && !destinations.length)) {
        throw new Error('Cannot verify repository visibility for internal project records');
      }
      for (const destination of destinations) {
        if (await visibility(call.ctx, destination) === 'PUBLIC') return { refuse: 'Internal project records cannot enter a public repository (docs/projects)' };
      }
    }
  } catch (error) { return { refuse: error.message }; }
  finally { prospective?.cleanup(); }
}

export const guards = [{ name: 'rules', before: checkRules }];
