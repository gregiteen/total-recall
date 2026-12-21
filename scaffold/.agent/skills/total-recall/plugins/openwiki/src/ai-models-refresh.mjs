/**
 * Incremental OpenWiki diff-refresh via `total-recall ai-models infer`.
 *
 * OpenWiki holds no API key, provider URL, or hardcoded model ID. It gathers
 * the non-automated git diff and existing wiki pages, delegates inference to
 * `ai-models` using the saved `openwiki/refresh` profile, validates strict
 * `openwiki/*.md` scope and front matter, and applies accepted updates.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { effectiveIgnores, ignorePathspecs, isGitRepo, staleness } from './refresh.mjs';
import { hasFrontMatter, MARKER_FILES } from './jobs.mjs';

const MAX_DIFF_BYTES = 200_000;
const MAX_PAGE_BYTES = 40_000;
const MAX_PAGES = 20;

const UPDATE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'updates'],
  properties: {
    summary: { type: 'string' },
    updates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'content'],
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
      },
    },
  },
});

const defaultTr = (args, options = {}) => spawnSync('total-recall', args, { encoding: 'utf8', timeout: 300_000, ...options });
const defaultGit = (_command, args, options) => spawnSync('git', args, { encoding: 'utf8', timeout: 30_000, ...options });

function writeMarker(root, name, value) {
  const dir = path.join(root, 'openwiki');
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, name);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function validateWikiUpdatePath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return { ok: false, reason: 'Update path must be a non-empty string' };
  const normalized = path.posix.normalize(relPath.replaceAll('\\', '/'));
  if (!normalized.startsWith('openwiki/') || !normalized.endsWith('.md') || normalized.includes('..') || path.isAbsolute(normalized)) {
    return { ok: false, reason: `Update path must stay inside openwiki/*.md: ${relPath}` };
  }
  const base = path.posix.basename(normalized);
  if (base.startsWith('.') || MARKER_FILES.includes(base)) {
    return { ok: false, reason: `Update path cannot modify plugin marker files: ${relPath}` };
  }
  return { ok: true, path: normalized };
}

export function collectExistingWikiPages(root, { maxPages = MAX_PAGES, maxPageBytes = MAX_PAGE_BYTES } = {}) {
  const wikiDir = path.join(root, 'openwiki');
  if (!fs.existsSync(wikiDir)) return [];
  const pages = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (pages.length >= maxPages) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md') && !entry.name.startsWith('.')) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        const raw = fs.readFileSync(full, 'utf8');
        const content = Buffer.byteLength(raw) > maxPageBytes ? raw.slice(0, maxPageBytes) : raw;
        pages.push({ path: rel, content });
      }
    }
  };
  walk(wikiDir);
  return pages;
}

export function buildDiffRefreshMessages({ name, generationCommit, head, diff, pages }) {
  const system = [
    'You update existing OpenWiki Markdown documentation based strictly on the provided git diff.',
    'Return valid JSON matching the requested schema: { "summary": string, "updates": [{ "path": "openwiki/...md", "content": "..." }] }.',
    'Rules:',
    '- Only touch files under openwiki/ ending in .md. Never edit dotfiles or files outside openwiki/.',
    '- Every updated or created Markdown file MUST begin with YAML front matter containing `title` and `description`.',
    '- Preserve existing pages; do not delete pages. If no documentation update is needed, return "updates": [].',
  ].join('\n');
  const pageBlock = pages.map((p) => `### ${p.path}\n${p.content}`).join('\n\n');
  const user = [
    `Repository: ${name}`,
    `Commit range: ${generationCommit}..${head}`,
    '',
    '## Changed Code Diff (automated files excluded)',
    diff || '(empty diff)',
    '',
    '## Existing OpenWiki Pages',
    pageBlock || '(none)',
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

export function validateRefreshUpdates(updates) {
  if (!Array.isArray(updates)) return { ok: false, reason: 'ai-models response must contain an updates array' };
  const validated = [];
  for (const entry of updates) {
    if (!entry || typeof entry !== 'object') return { ok: false, reason: 'Each update must be an object' };
    const checkedPath = validateWikiUpdatePath(entry.path);
    if (!checkedPath.ok) return checkedPath;
    if (typeof entry.content !== 'string' || !entry.content.trim()) {
      return { ok: false, reason: `Empty content for ${checkedPath.path}` };
    }
    if (!hasFrontMatter(entry.content)) {
      return { ok: false, reason: `Missing required title/description front matter for ${checkedPath.path}` };
    }
    validated.push({ path: checkedPath.path, content: entry.content });
  }
  return { ok: true, updates: validated };
}

export function applyRefreshUpdates(root, updates) {
  const written = [];
  for (const entry of updates) {
    const target = path.join(root, entry.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.content.endsWith('\n') ? entry.content : `${entry.content}\n`, 'utf8');
    written.push(entry.path);
  }
  return written;
}

export function runAiModelsRefresh(project, { run = defaultTr, git = defaultGit, clock = Date.now } = {}) {
  if (!isGitRepo(project.root, { git })) {
    return { ...project, action: 'skipped', reason: 'not a git repository' };
  }
  const state = staleness(project.root, { git });
  if (!state.head || !state.generationCommit) {
    return { ...project, action: 'failed', reason: 'Cannot run diff-refresh without generationCommit and HEAD; use generate for initial wiki creation' };
  }
  const ignores = effectiveIgnores(project.root);
  const diffResult = git('git', ['-C', project.root, 'diff', `${state.generationCommit}..${state.head}`, '--', '.', ...ignorePathspecs(ignores)]);
  if (diffResult.status !== 0) {
    return { ...project, action: 'failed', reason: `git diff failed: ${String(diffResult.stderr || diffResult.status).trim()}` };
  }
  const rawDiff = String(diffResult.stdout || '');
  const diff = Buffer.byteLength(rawDiff) > MAX_DIFF_BYTES ? rawDiff.slice(0, MAX_DIFF_BYTES) : rawDiff;
  const pages = collectExistingWikiPages(project.root);
  const messages = buildDiffRefreshMessages({
    name: project.name,
    generationCommit: state.generationCommit,
    head: state.head,
    diff,
    pages,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openwiki-infer-'));
  const reqFile = path.join(tmpDir, 'request.json');
  try {
    fs.writeFileSync(reqFile, JSON.stringify({
      app: 'openwiki',
      use: 'refresh',
      messages,
      schema: UPDATE_SCHEMA,
      requirements: { toolFree: true },
    }), 'utf8');
    const inferred = run(['ai-models', 'infer', '--input', reqFile, '--json']);
    let body = null;
    try { body = JSON.parse(String(inferred.stdout || '').trim()); } catch { /* handled below */ }
    if (inferred.status !== 0 || !body?.ok || typeof body.text !== 'string') {
      const reason = body?.error?.message || String(inferred.stderr || inferred.error?.message || `exit ${inferred.status}`).trim();
      return { ...project, action: 'failed', reason: `ai-models infer failed: ${reason}` };
    }
    let parsed;
    try { parsed = JSON.parse(body.text); } catch {
      return { ...project, action: 'failed', reason: 'ai-models infer returned invalid JSON' };
    }
    const checked = validateRefreshUpdates(parsed.updates);
    if (!checked.ok) {
      return { ...project, action: 'failed', reason: checked.reason };
    }
    const written = applyRefreshUpdates(project.root, checked.updates);
    const nowIso = new Date(clock()).toISOString();
    writeMarker(project.root, '.generation.json', {
      status: 'completed',
      mode: 'update',
      commit: state.head,
      generatedAt: nowIso,
      completedAt: nowIso,
      engine: 'ai-models',
      provider: body.receipt?.provider || null,
      model: body.receipt?.model || null,
    });
    writeMarker(project.root, '.last-update.json', {
      updatedAt: nowIso,
      status: 'completed',
      commit: state.head,
      summary: String(parsed.summary || '').slice(0, 500),
      updatedPages: written,
    });
    return {
      ...project,
      action: written.length ? 'refreshed' : 'current',
      updatedPages: written,
      summary: String(parsed.summary || ''),
      receipt: body.receipt || null,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
