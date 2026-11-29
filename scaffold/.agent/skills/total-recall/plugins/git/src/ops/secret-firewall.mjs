import { spawnSync } from 'node:child_process';
import { gitText, helpOnly, invocation, outgoingCommits, prospectiveCommit } from './_support.mjs';

/**
 * Ask the auth plugin which stored values occur in the text. One call per check; values never
 * enter this process, only key names come back (`auth secret scan --stdin`, exit 1 on a match).
 */
export function scanText(ctx, text) {
  const result = spawnSync(ctx.env?.GIT_PLUGIN_TR_BIN || 'total-recall', ['auth', 'secret', 'scan', '--stdin', '--json'], {
    cwd: ctx.cwd, env: ctx.env, input: text, encoding: 'utf8', shell: false, timeout: 120000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw new Error(`auth secret scan could not start (${result.error.code || 'spawn failed'})`);
  if (result.signal) throw new Error(`auth secret scan was stopped (${result.signal})`);
  let reply = null;
  try { reply = JSON.parse(result.stdout); } catch { /* named below; a parse error can quote the output */ }
  if (![0, 1].includes(result.status) || !reply) throw new Error(scanFailure(result));
  if (!Array.isArray(reply.keys)) throw new Error('auth secret scan returned no key list');
  return reply.keys;
}

/**
 * Name why the scan gave no result without forwarding the child's output,
 * which can hold credential material. A generic "could not complete" hid that
 * auth was simply turned off for the repository (2026-11-12).
 */
function scanFailure(result) {
  const stderr = String(result.stderr || '');
  if (/Plugin auth is inactive/.test(stderr)) return 'the auth plugin is turned off for this repository; run total-recall plugin on auth';
  if (/Unknown (plugin|command)|not installed/i.test(stderr)) return 'the auth plugin is not installed here or has no secret scan';
  return `auth secret scan exited ${result.status} without a result`;
}

/**
 * The publishable part of a patch: everything except removed lines. A removed line is content the
 * commit takes out; scanning it blocked the very commit that redacts a secret already in history
 * (a project tracker, 2026-11-12). Added lines, headers, binary patches and the commit message
 * are still scanned, and every staged or outgoing blob is scanned whole.
 */
export function publishedPatchText(patch) {
  return String(patch).split('\n').filter((line) => !(line.startsWith('-') && !line.startsWith('---'))).join('\n');
}

/**
 * Blob ids that a `--raw -z` diff adds or changes. A submodule entry (mode 160000) names a commit
 * in another repository, so this one has no content to scan: reading it as a blob failed every
 * push of a history that once added a submodule (2026-11-29).
 */
export function changedBlobs(rawZ) {
  return changedEntries(rawZ).map((entry) => entry.blob);
}

/** `{ blob, path }` for each added or changed blob in a `--raw -z` diff (the path is the new one for a rename or copy). */
export function changedEntries(rawZ) {
  const parts = String(rawZ).split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    const m = parts[i].match(/^:\d+ (\d+) [a-f0-9]+ ([a-f0-9]+) ([ACMRTDUX])\d*/);
    if (!m) continue;
    const paths = /[RC]/.test(m[3]) ? 2 : 1;
    const path = parts[i + paths] || '';
    i += paths;
    if ('ACMRT'.includes(m[3]) && m[1] !== '160000' && !/^0+$/.test(m[2])) entries.push({ blob: m[2], path });
  }
  return entries;
}

// Locating a match costs extra scans only after one is found; this bounds them for a huge commit.
const MAX_LOCATE_SCANS = 400;

/**
 * Where the matched values are: each file scanned alone, then its lines halved until each match
 * is pinned to a line. Only key names come back from auth, so the value never enters this process.
 */
function locateMatches(ctx, items) {
  let budget = MAX_LOCATE_SCANS;
  const scan = (text) => { budget -= 1; return budget >= 0 ? scanText(ctx, text) : []; };
  const places = [];
  const located = new Set();
  // Files first; a commit's patch text is reported only for keys no file accounts for (its message).
  const ordered = [...items.filter((item) => !item.patch), ...items.filter((item) => item.patch)];
  for (const { label, text, patch } of ordered) {
    if (budget <= 0) break;
    const keys = scan(text).filter((key) => !patch || !located.has(key));
    if (!keys.length) continue;
    for (const key of keys) located.add(key);
    const lines = String(text).split('\n');
    const found = [];
    const halve = (lo, hi) => {
      if (budget <= 0 || found.length >= 10) return;
      if (hi - lo === 1) { found.push(lo + 1); return; }
      const mid = Math.floor((lo + hi) / 2);
      for (const [a, b] of [[lo, mid], [mid, hi]]) if (scan(lines.slice(a, b).join('\n')).length) halve(a, b);
    };
    halve(0, lines.length);
    places.push(`${[...keys].sort().join(', ')} in ${label}${found.length ? `:${found.join(',')}` : ''}`);
  }
  return places;
}

export function checkSecrets(args, ctx) {
  const call = invocation(args, ctx);
  if (!['commit', 'push'].includes(call.command) || helpOnly(args)) return;
  let prospective;
  try {
    if (call.command === 'commit') { prospective = prospectiveCommit(call.ctx, call.args); call.ctx = prospective.ctx; }
    // Collect what would be published, then scan it in one auth call. Each blob keeps its path so a
    // match can be located; the patch text (headers, message) is labelled by what it is.
    const chunks = [];
    const items = [];
    const add = (value, label = null, patch = false) => {
      const text = Buffer.isBuffer(value) ? value.toString('utf8') : value;
      chunks.push(text);
      if (label) items.push({ label, text, patch });
    };
    if (call.command === 'commit') {
      add(publishedPatchText(gitText(call.ctx, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', '--'])));
      for (const { blob, path } of changedEntries(gitText(call.ctx, ['diff', '--cached', '--raw', '--no-abbrev', '--diff-filter=ACMRT', '-z', '--']))) {
        const row = call.ctx.git(['cat-file', 'blob', blob], { encoding: null });
        if (row.error || row.status !== 0) throw new Error('Cannot scan a staged object');
        add(row.stdout, path);
      }
    } else {
      const scanned = new Set();
      for (const commit of outgoingCommits(call.ctx, call.args)) {
        const short = commit.slice(0, 8);
        add(publishedPatchText(gitText(call.ctx, ['show', '--format=fuller', '--root', '--no-ext-diff', '--no-textconv', '--binary', commit, '--'])), `commit ${short}`, true);
        // Raw blobs of the files this commit changed: a binary patch does not contain the original bytes.
        for (const { blob, path } of changedEntries(gitText(call.ctx, ['diff-tree', '-r', '-z', '--root', '--no-commit-id', commit]))) {
          if (scanned.has(blob)) continue;
          scanned.add(blob);
          const row = call.ctx.git(['cat-file', 'blob', blob], { encoding: null });
          if (row.error || row.status !== 0) throw new Error('Cannot scan an outgoing object');
          add(row.stdout, `${path}@${short}`);
        }
      }
    }
    // Batches stay under the auth scan input limit (64 MB) with room to spare.
    const matches = new Set();
    let batch = [], size = 0;
    const flush = () => { if (batch.length) for (const key of scanText(call.ctx, batch.join('\n'))) matches.add(key); batch = []; size = 0; };
    for (const chunk of chunks) {
      if (size + chunk.length > 32 * 1024 * 1024) flush();
      batch.push(chunk); size += chunk.length + 1;
    }
    flush();
    if (matches.size) {
      // Say where, so the value can be redacted without searching for it (2026-11-29).
      const places = locateMatches(call.ctx, items);
      return { refuse: `Auth secret match: ${places.length ? places.join('; ') : [...matches].sort().join(', ')}` };
    }
  } catch (error) {
    // Our own messages only: git failures and scanFailure never carry file or secret content.
    return { refuse: `Secret firewall could not complete: ${error.message}. Check auth store and repository access.` };
  } finally { prospective?.cleanup(); }
}

export const guards = [{ name: 'secret-firewall', before: checkSecrets }];
