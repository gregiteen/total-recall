/**
 * Hermes-Grade Fail-Closed Duplicate Memory Guard
 *
 * Implements pre-write semantic collision checking co-opted from Nous Hermes / Hindsight
 * (_find_related_observations).
 *
 * Prevents agents from polluting the vault with duplicate rules or disguising
 * rule-violation incidents by re-recording existing invariants.
 *
 * Invariant:
 * If a rule in force has the same text, or wording that overlaps heavily, the write MUST FAIL
 * CLOSED (Exit Code 1) with ZERO disk bytes written. A rule that is only close in embedding is
 * reported and never refused: a correction is as close to the rule it corrects as a repeat is.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getNodes } from './vault-cache.mjs';
import { loadEmbeddingsIndex, cosineSimilarity } from './embeddings.mjs';
import { DUPLICATE_SIMILARITY, isDuplicateRule } from './context-compactor.mjs';
import { logger } from './logger.mjs';

const RULE_CATEGORIES = new Set(['invariants', 'anti-patterns', 'preferences', 'rules']);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'he',
  'in', 'is', 'it', 'its', 'of', 'on', 'that', 'the', 'to', 'was', 'were',
  'will', 'with', 'before', 'after', 'using', 'used', 'use', 'any', 'all',
  'should', 'must', 'each', 'this', 'these', 'those', 'such', 'than', 'then'
]);

/**
 * Normalize and stem a token to its canonical semantic root.
 */
export function stemToken(word) {
  let w = word.toLowerCase();
  // Strip trailing punctuation
  w = w.replace(/[^a-z0-9_-]/g, '');
  if (w.length <= 2) return w;

  // Synonyms and domain stems
  if (w === 'docs' || w === 'documentation') return 'doc';
  if (w === 'apis' || w === 'api') return 'api';
  if (w === 'models' || w === 'model') return 'model';
  if (w === 'names' || w === 'strings' || w === 'string') return 'name';
  if (w.startsWith('search')) return 'search';
  if (w.startsWith('hardcod')) return 'hardcode';
  if (w.startsWith('pretrain')) return 'pretrain';
  if (w.startsWith('reli') || w.startsWith('rely')) return 'rely';
  if (w.startsWith('specif')) return 'spec';
  if (w.startsWith('push')) return 'push';
  if (w.startsWith('commit')) return 'commit';
  if (w.startsWith('verif')) return 'verify';
  if (w.startsWith('check')) return 'check';

  // Standard suffix stripping
  if (w.endsWith('ing') && w.length > 5) return w.slice(0, -3);
  if (w.endsWith('es') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  if (w.endsWith('ed') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('ly') && w.length > 4) return w.slice(0, -2);

  return w;
}

/**
 * Tokenize text into stemmed, stopword-filtered semantic tokens.
 */
export function tokenize(text) {
  if (!text || typeof text !== 'string') return new Set();
  const rawWords = text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));

  const stems = new Set();
  for (const word of rawWords) {
    const s = stemToken(word);
    if (s && !STOPWORDS.has(s)) {
      stems.add(s);
    }
  }
  return stems;
}

/**
 * Compute Jaccard similarity between two token sets.
 */
export function jaccard(setA, setB) {
  if (setA.size === 0 && setB.size === 0) return 1;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Compute containment ratio (how much of candidate's core tokens exist in target).
 */
export function containment(candidateSet, targetSet) {
  if (candidateSet.size === 0) return 0;
  let matches = 0;
  for (const token of candidateSet) {
    if (targetSet.has(token)) matches++;
  }
  return matches / candidateSet.size;
}

/**
 * Find the location of an existing slug in compiled instruction surfaces.
 */
export function findSurfaceLocation(existingSlug, projectRoot = process.cwd()) {
  const homeDir = process.env.HOME || '';
  const candidates = [
    path.join(projectRoot, 'AGENTS.md'),
    path.join(projectRoot, 'INSTRUCTIONS.md'),
    path.join(projectRoot, 'CLAUDE.md'),
    path.join(projectRoot, '.cursorrules'),
    path.join(homeDir, '.agent', 'INSTRUCTIONS.md'),
    path.join(homeDir, '.agent', 'AGENTS.md'),
  ];

  for (const candidatePath of candidates) {
    if (fs.existsSync(candidatePath)) {
      try {
        const content = fs.readFileSync(candidatePath, 'utf8');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes(existingSlug)) {
            return {
              file: path.basename(candidatePath),
              path: candidatePath,
              line: i + 1,
              snippet: lines[i].trim().slice(0, 100),
            };
          }
        }
      } catch {
        // Ignore read errors
      }
    }
  }
  return null;
}

/**
 * Record a rule violation incident into the persistent incidents log.
 */
export function logIncident(incident, derivedDir) {
  try {
    fs.mkdirSync(derivedDir, { recursive: true });
    const logPath = path.join(derivedDir, 'incidents.jsonl');
    fs.appendFileSync(logPath, JSON.stringify(incident) + '\n', 'utf8');
  } catch (err) {
    logger.warn('duplicate-guard', `Failed to record incident to ${derivedDir}: ${err.message}`);
  }
}

/**
 * Check if a candidate rule/invariant node is a duplicate of an existing active node.
 *
 * @param {object} candidate - The candidate node to be remembered.
 * @param {object} options
 * @param {string} options.vaultDir - Path to current vault directory.
 * @param {string} [options.derivedDir] - Path to memory-derived directory.
 * @param {string} [options.globalVaultDir] - Global vault, as resolved by the caller's brain owner. Also searched when it differs from vaultDir.
 * @param {string} [options.projectRoot] - Repository root directory.
 * @param {number} [options.jaccardThreshold=0.45] - Threshold for token overlap.
 * @param {number} [options.containmentThreshold=0.60] - Threshold for candidate containment.
 * @param {string[]} [options.derivedDirs] - Every memory-derived directory whose vectors may be compared (defaults to derivedDir).
 * @param {number[]} [options.candidateVector] - The candidate's embedding, made before the write. A rule that is not saved yet has no vector in any index, so without this only word overlap can match.
 * @param {string} [options.candidateModel] - The model that made candidateVector. Vectors from another model are never compared.
 * @param {number} [options.cosineThreshold] - Threshold for embedding cosine similarity; the capsule's duplicate threshold by default.
 * @returns {object} { isDuplicate: boolean, identical?: boolean, matchedNode?: object, similarity?: number, surfaceLoc?: object, similar?: { node: object, similarity: number } }
 */
export function checkDuplicateRule(candidate, options = {}) {
  const {
    vaultDir,
    derivedDir,
    globalVaultDir,
    projectRoot = process.cwd(),
    jaccardThreshold = 0.45,
    containmentThreshold = 0.60,
    derivedDirs = derivedDir ? [derivedDir] : [],
    candidateVector,
    candidateModel,
    cosineThreshold = DUPLICATE_SIMILARITY,
  } = options;

  if (!candidate || !RULE_CATEGORIES.has(candidate.category)) {
    return { isDuplicate: false };
  }

  // Only a rule still in force can already say something: a superseded or expired one is gone from every capsule.
  const inForce = (n) => n.status === 'active' && RULE_CATEGORIES.has(n.category) && n.slug !== candidate.slug
    && !n.superseded_by && !(n.expires_at && Date.parse(n.expires_at) <= Date.now());
  const vaultNodes = getNodes(vaultDir).filter(inForce);

  // If in a project brain, also check global vault to prevent duplicating global invariants
  let allNodes = [...vaultNodes];
  if (globalVaultDir && vaultDir !== globalVaultDir && fs.existsSync(globalVaultDir)) {
    try {
      const globalNodes = getNodes(globalVaultDir).filter(inForce);
      allNodes = [...allNodes, ...globalNodes];
    } catch {
      // Ignore global load errors if any
    }
  }

  if (allNodes.length === 0) {
    return { isDuplicate: false };
  }

  const candidateBody = (candidate.body || '').trim();
  // Title and body only: nearly every rule shares the generated subject, predicate and object.
  const candidateTokens = tokenize(`${candidate.title || ''} ${candidateBody}`);

  // Vectors by slug from every index given; the first index that has a slug wins.
  const embeddingsIndex = {};
  for (const dir of new Set(derivedDirs.filter(Boolean))) {
    if (!fs.existsSync(path.join(dir, 'embeddings.db'))) continue;
    try {
      for (const [slug, entry] of Object.entries(loadEmbeddingsIndex(dir))) embeddingsIndex[slug] ??= entry;
    } catch {
      // An unreadable index contributes no vectors.
    }
  }
  const candidateEntry = candidateVector
    ? { embedding: candidateVector, model: candidateModel }
    : embeddingsIndex[candidate.slug];

  let similar, worded;
  for (const existing of allNodes) {
    const existingBody = (existing.body || '').trim();

    // 1. Identical text
    if (isDuplicateRule({ body: candidateBody, modality: candidate.modality }, { body: existingBody, modality: existing.modality })) {
      const surfaceLoc = findSurfaceLocation(existing.slug, projectRoot);
      return {
        isDuplicate: true,
        identical: true,
        matchedNode: existing,
        similarity: 1.0,
        surfaceLoc,
      };
    }

    // 2. Token Jaccard similarity & Containment
    const existingTokens = tokenize(`${existing.title || ''} ${existingBody}`);
    const tokenSim = jaccard(candidateTokens, existingTokens);
    const containSim = containment(candidateTokens, existingTokens);

    if (tokenSim >= jaccardThreshold || containSim >= containmentThreshold) {
      const overlap = Math.max(tokenSim, containSim);
      // Keep looking: a later rule may be identical, and identical is the stronger answer.
      if (!worded || overlap > worded.overlap) worded = { existing, overlap };
      continue;
    }

    // 3. Vector Embedding similarity (if available)
    const existingEntry = embeddingsIndex[existing.slug];
    // Similarity between vectors from two models means nothing, so those pairs are skipped.
    const sameModel = existingEntry && candidateEntry
      && (!candidateEntry.model || !existingEntry.model || candidateEntry.model === existingEntry.model);
    if (sameModel) {
      try {
        const vecSim = cosineSimilarity(candidateEntry.embedding, existingEntry.embedding);
        if (vecSim >= cosineThreshold && (!similar || vecSim > similar.similarity)) similar = { node: existing, similarity: vecSim };
      } catch {
        // Fall back to token match
      }
    }
  }

  if (worded) {
    return {
      isDuplicate: true,
      identical: false,
      matchedNode: worded.existing,
      similarity: Math.round(worded.overlap * 1000) / 1000,
      surfaceLoc: findSurfaceLocation(worded.existing.slug, projectRoot),
    };
  }
  return { isDuplicate: false, ...(similar && { similar: { node: similar.node, similarity: Math.round(similar.similarity * 1000) / 1000 } }) };
}

/**
 * Enforces that a candidate rule is not a duplicate.
 * Throws an Error and logs an incident if a collision occurs; otherwise returns the check.
 */
export function assertNoDuplicateRule(candidate, options = {}) {
  const check = checkDuplicateRule(candidate, options);
  if (!check.isDuplicate) return check;

  const { matchedNode, similarity, surfaceLoc } = check;
  const surfaceStr = surfaceLoc ? `${surfaceLoc.file} at Line ${surfaceLoc.line}` : 'Active Invariant Pool';

  const incident = {
    timestamp: new Date().toISOString(),
    session_id: process.env.TR_SESSION_ID || 'unknown',
    event: 'rule_write_rejected',
    reason: 'An attempt was made to write a rule that already exists in active memory.',
    attempted: {
      category: candidate.category,
      title: candidate.title,
      body: candidate.body,
      priority: candidate.priority || 'normal',
    },
    existing: {
      slug: matchedNode.slug,
      title: matchedNode.title,
      body: matchedNode.body,
      priority: matchedNode.priority || 'normal',
      category: matchedNode.category,
    },
    similarity,
    surface_location: surfaceStr,
  };

  if (options.derivedDir) {
    logIncident(incident, options.derivedDir);
  }

  const message = [
    '',
    '================================================================================',
    '🚨 VIOLATION INCIDENT DETECTED: DUPLICATE RULE REJECTED',
    '--------------------------------------------------------------------------------',
    `Attempted Rule: "${candidate.body}"`,
    `Existing Rule:  [${matchedNode.slug}] "${matchedNode.body}"`,
    `Match:          ${check.identical ? 'identical text' : `overlapping wording, ${Math.round(similarity * 100)}%`}`,
    `Surface Status: Active (${surfaceStr})`,
    '',
    'ROOT-CAUSE ANALYSIS:',
    'The agent attempted to write a rule that ALREADY exists in the active instruction',
    'surface. This indicates the agent failed to follow an invariant that was already',
    'active in its context.',
    '',
    'Refusing to write duplicate node. Zero disk bytes written.',
    'Fix the agent\'s behavior at the source.',
    '================================================================================',
    '',
  ].join('\n');

  console.error(message);

  const error = new Error(`Rule already exists: [${matchedNode.slug}] "${matchedNode.body}" (${Math.round(similarity * 100)}% match)`);
  error.code = 'ERR_DUPLICATE_RULE';
  error.incident = incident;
  error.matchedNode = matchedNode;
  throw error;
}
