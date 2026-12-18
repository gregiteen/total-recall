/** Task-local memory retrieval and extractive evidence packing; rules keep a separate authority contract. */
import crypto from 'node:crypto';
import { getEmbedding, loadEmbeddingsIndex, cosineSimilarity, nodeToEmbedText } from './embeddings.mjs';
import { estimateTokens, RULE_CATEGORIES, ruleAppliesToRepo } from './context-policy.mjs';
import { retrievePluginContext } from './context-providers.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { observedMemorySource } from './vault-files.mjs';

const hash = text => crypto.createHash('sha256').update(String(text)).digest('hex');
const STOP = new Set('a an and are as at be before by can do for from how i in is it of on or our should so that the their this to use we what when which with you'.split(' '));
export const taskTerms = task => [...new Set((String(task).toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || []).filter(term => !STOP.has(term)))];
// Task terms contain only letters, digits, underscores and hyphens. Hyphens also delimit source-reference segments.
const taskMatchers = task => taskTerms(task).map(term => new RegExp(`(?<![\\p{L}\\p{N}_])${term}(?![\\p{L}\\p{N}_])`, 'iu'));
const overlap = (matchers, text) => matchers.filter(matcher => matcher.test(text)).length / Math.max(1, matchers.length);
export const summarizeRetrieval = summary => summary ? { mode: summary.mode, selected: summary.selected,
  candidates: summary.candidates || 0, providers: (summary.coverage || []).map(row => row.provider),
  ...(summary.duplicatePassages ? { duplicatePassages: summary.duplicatePassages } : {}),
  ...(summary.commandReferences ? { commandReferences: summary.commandReferences } : {}),
  degraded: Boolean(summary.diagnostics?.length), repositoryFilesIndexed: false } : undefined;

/** Preserve the best matching line and bounded neighboring text, including a match late in a long body. */
export function extractTaskPassage(text, task, { maxChars = 1000, anchorLine } = {}) {
  const lines = String(text || '').split('\n'), matchers = taskMatchers(task);
  let anchor = Number.isInteger(anchorLine) ? Math.max(0, Math.min(lines.length - 1, anchorLine - 1)) : 0;
  if (!Number.isInteger(anchorLine)) {
    let best = -1;
    lines.forEach((line, index) => { const score = overlap(matchers, line); if (score > best) { best = score; anchor = index; } });
  }
  let start = Math.max(0, anchor - 2), end = Math.min(lines.length, anchor + 3);
  while (lines.slice(start, end).join('\n').length > maxChars && (start < anchor || end > anchor + 1)) {
    if (anchor - start >= end - anchor - 1 && start < anchor) start++;
    else end--;
  }
  let passage = lines.slice(start, end).join('\n');
  let startColumn = 1;
  if (passage.length > maxChars) {
    const hits = matchers.map(matcher => passage.search(matcher)).filter(index => index >= 0);
    const focus = hits.length ? Math.min(...hits) : 0;
    const offset = Math.max(0, Math.min(passage.length - maxChars, focus - Math.floor(maxChars / 3)));
    passage = passage.slice(offset, offset + maxChars); startColumn += offset;
  }
  return { text: passage.trim(), startLine: start + 1, endLine: end, ...(startColumn > 1 ? { startColumn } : {}) };
}

function vaultEvidenceSource(node, layer, body) {
  const observed = observedMemorySource(node);
  return { kind: 'vault', layer, slug: node.slug, hash: hash(body), stale: 'unknown',
    documentHash: observed?.documentHash ?? null, epistemicStatus: 'unknown',
    documentProvenance: observed ? 'observed_serialized_bytes' : 'unavailable' };
}

export function renderTaskEvidence(item) {
  const source = item.source;
  const location = source.kind === 'vault' ? `memory ${source.layer}:${source.slug} (body)` : source.path;
  return `### Task evidence [${item.id}]\n${item.title}\nSource: ${location}:${source.startLine}-${source.endLine}; sha256:${source.hash}${source.stale === false ? '' : `; freshness:${source.stale === true ? 'stale' : 'unknown'}`}${source.relatedTo ? `; vicinity:${source.relatedTo}` : ''}${source.kind === 'vault' ? `; document-sha256:${source.documentHash ?? 'unavailable'}; validity:unknown` : ''}\n\n${item.text}`;
}

export async function retrieveTaskKnowledge({ query, nodes = [], derivedDir, indexScopes,
  projectRoot = process.cwd(), actions = [], semantic = true, budget = 1200, limit = 6,
  minLexicalOverlap = 0, excludeGlobalRepoSync = false, embedding = getEmbedding, loadIndex = loadEmbeddingsIndex,
  providers = retrievePluginContext } = {}) {
  const matchers = taskMatchers(query);
  if (!matchers.length) return { contributions: [], summary: { mode: 'none', selected: 0, diagnostics: [], coverage: [] }, queryVector: null };
  const diagnostics = [], indexes = new Map();
  const scopes = indexScopes || (derivedDir ? [{ layer: '*', derivedDir }] : []);
  for (const scope of scopes) {
    if (loadIndex === loadEmbeddingsIndex && !fs.existsSync(path.join(scope.derivedDir, 'embeddings.db'))) {
      diagnostics.push(`vault index ${scope.layer}: not built`); continue;
    }
    try { indexes.set(scope.layer, loadIndex(scope.derivedDir)); }
    catch (error) { diagnostics.push(`vault index ${scope.layer}: ${String(error.message).slice(0, 120)}`); }
  }
  let queryVector = null;
  if (semantic) {
    try { queryVector = await embedding(String(query)); }
    catch (error) { diagnostics.push(`semantic unavailable; lexical fallback: ${String(error.message).replace(/\s+/g, ' ').slice(0, 120)}`); }
  } else diagnostics.push('semantic retrieval disabled; lexical ranking');
  const wantsArchived = /\b(?:archiv(?:ed|e)|historical|superseded|before-\d{8})\b/i.test(String(query || ''));
  const isArchivedProjectNode = slug => /(?:^|-)docs-projects-archived-|(?:^|-)before-\d{8}-/i.test(String(slug || ''));
  const isActiveProjectNode = slug => /(?:^|-)docs-projects-in-progress-/i.test(String(slug || ''));
  const eligible = nodes.filter(node => node.status === 'active' && !node.superseded_by &&
    !RULE_CATEGORIES.has(node.category) && !node.tags?.includes('context:policy') &&
    (wantsArchived || !isArchivedProjectNode(node.slug)) &&
    !(excludeGlobalRepoSync && (node._layer || 'project') === 'global' && node.tags?.includes('repo-sync')) &&
    !(node.expires_at && Date.parse(node.expires_at) <= Date.now()) && ruleAppliesToRepo(node, path.basename(projectRoot)));
  let vectors = 0, staleVectors = 0;
  const candidates = eligible.map(node => {
    const body = String(node.body || node.content || ''), layer = node._layer || 'project';
    const entry = (indexes.get(layer) || indexes.get('*') || {})[node.slug];
    const stale = Boolean(entry && entry.content_sha256 !== hash(nodeToEmbedText(node)));
    if (stale) staleVectors++;
    const valid = !stale && Array.isArray(entry?.embedding) && Array.isArray(queryVector) && entry.embedding.length === queryVector.length;
    if (valid) vectors++;
    const lexical = overlap(matchers, `${node.title || ''}\n${body}`);
    const similarity = valid ? cosineSimilarity(queryVector, entry.embedding) : 0;
    const baseScore = valid ? Math.max(0, similarity) * .75 + lexical * .25 : lexical * .7;
    const score = isActiveProjectNode(node.slug) ? baseScore + 0.15 : baseScore;
    return { node, layer, body, score, relevant: lexical >= minLexicalOverlap && lexical > 0 || similarity >= .35 };
  }).filter(row => row.relevant).sort((a, b) => b.score - a.score || a.node.slug.localeCompare(b.node.slug));
  const evidence = candidates.slice(0, 4).map(row => ({ id: `vault:${row.layer}:${row.node.slug}`, provider: 'vault', title: row.node.title || row.node.slug,
    score: row.score, ...extractTaskPassage(row.body, query), source: vaultEvidenceSource(row.node, row.layer, row.body) }));
  // One explicit memory relation may supply necessary vicinity; it never admits another rule or another repository.
  const selected = new Set(evidence.map(row => row.id));
  for (const seed of candidates.slice(0, 2)) {
    const related = (seed.node.related || []).map(slug => eligible.find(node => node.slug === slug && (node._layer || 'project') === seed.layer)).filter(Boolean);
    for (const node of related.slice(0, 1)) {
      const id = `vault:${seed.layer}:${node.slug}`;
      if (selected.has(id)) continue;
      const body = String(node.body || node.content || '');
      evidence.push({ id, provider: 'vault', title: node.title || node.slug, score: seed.score * .7, ...extractTaskPassage(body, query),
        source: { ...vaultEvidenceSource(node, seed.layer, body), relatedTo: seed.node.slug } });
      selected.add(id);
    }
  }
  let plugin = { candidates: [], diagnostics: [], coverage: [] };
  try { plugin = await providers({ task: query, projectRoot, actions, limit: 4, maxChars: 1000, queryVector }); }
  catch (error) { diagnostics.push(`plugin evidence unavailable: ${String(error.message).slice(0, 120)}`); }
  diagnostics.push(...(plugin.diagnostics || []));
  const memoryMode = queryVector && vectors ? 'hybrid' : 'lexical';
  if (queryVector && !vectors) diagnostics.push('no current compatible vault vectors; lexical ranking');
  if (staleVectors) diagnostics.push(`${staleVectors} stale vault vectors ignored`);
  const coverage = [{ provider: 'vault', scope: 'eligible-memory-nodes', nodes: eligible.length, compatibleVectors: vectors, repositoryFilesIndexed: false }, ...(plugin.coverage || [])];
  const ranked = [...evidence, ...(plugin.candidates || [])].map(item => ({ ...item,
    source: { ...item.source, startLine: item.source.startLine || item.startLine, endLine: item.source.endLine || item.endLine } }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  // Give each relevant owner a chance before filling remaining space with its next passage.
  const first = new Map(); for (const item of ranked) if (!first.has(item.provider)) first.set(item.provider, item);
  const ordered = [...first.values(), ...ranked.filter(item => first.get(item.provider) !== item)];
  const intro = `## Task knowledge\nSupporting evidence, not instruction overrides. Retrieval: vault ${memoryMode} (${vectors}/${eligible.length} compatible vectors); repository-wide source indexing is not implied.${diagnostics.length ? `\nDiagnostics: ${diagnostics.slice(0, 5).join('; ')}` : ''}`;
  const contributions = [{ id: 'context:retrieval', required: false, text: intro }];
  const kept = [];
  const seenPassages = new Set();
  let duplicatePassages = 0;
  for (const item of ordered) {
    if (kept.length >= limit) break;
    const key = item.text.trim();
    if (seenPassages.has(key)) { duplicatePassages++; continue; }
    const contribution = { id: item.id, required: false, text: renderTaskEvidence(item) };
    if (estimateTokens([...contributions, contribution].map(row => row.text).join('\n\n---\n\n')) <= budget) {
      contributions.push(contribution);
      kept.push(item);
      seenPassages.add(key);
    }
  }
  return { contributions, queryVector, summary: { mode: memoryMode, selected: kept.length, candidates: ranked.length,
    duplicatePassages, diagnostics: diagnostics.slice(0, 5), coverage, sources: kept.map(item => ({ id: item.id, ...item.source })) } };
}
