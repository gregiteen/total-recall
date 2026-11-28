import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withTargetBrains } from './brain-target.mjs';
import { resolveAgentDir, resolveBrainDir, parseLayerFlag, getBothBrains, defaultLayerForCategory, resolveSurfaceDir } from './agent-dir.mjs';
import { compileSurface } from '../core/surface.mjs';
import { writeNodeValidatedAsync } from '../core/validated-write.mjs';
import { defaultTitleFromBody } from '../core/memory-title.mjs';

const RULE_CATEGORIES = new Set(['invariants', 'anti-patterns', 'preferences', 'rules']);
const EMBED_TIMEOUT_MS = 20_000;

/**
 * The vector a rule would get in the index, made before the rule is written, so a rule close in
 * meaning can be pointed out. Returns null, and says so, when no embedding provider answers.
 */
export async function embedCandidate(node, { embed, timeoutMs = EMBED_TIMEOUT_MS } = {}) {
  if (!RULE_CATEGORIES.has(node.category)) return null;
  let timer;
  try {
    const { getEmbeddingWithProvenance, nodeToEmbedText } = await import('../core/embeddings.mjs');
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs / 1000}s`)), timeoutMs); });
    const { embedding, model } = await Promise.race([(embed || getEmbeddingWithProvenance)(nodeToEmbedText(node)), timeout]);
    return Array.isArray(embedding) && embedding.length ? { embedding, model } : null;
  } catch (err) {
    console.error(`  ⚠️  Meaning check for similar rules did not run (${err.message}); only identical text and shared words were checked.`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function printHelp() {
  console.log(`
  total-recall remember — Remember rules, preferences, corrections, and facts in real time

  Usage: total-recall remember <category> "<content>" [options]

  Categories:
    invariant     - Mandatory behavioral directive in the canonical vault
    preference    - User style preference in the canonical vault
    correction    - Learned correction in the canonical vault
    fact          - Factual memory node
    concept       - Domain concept node
    pattern       - Positive design/behavior pattern
    anti-pattern  - Negative design/behavior anti-pattern
    decision      - Architectural decision
    lore          - Backstory and system context

  Options (SSSS v2 Frontmatter):
    --tags, -t <list>         Comma-separated list of tags (e.g. "config,server")
    --importance, -i <1-5>    Numerical importance level (default: 3)
    --priority, -p <level>    absolute | high | normal | low (default: normal)
    --modality, -m <type>     must | must_not | should | should_not | descriptive | preference
    --confidence, -c <0-1>    Confidence level (default: 1.0)
    --slug <custom-slug>      Define custom kebab-case slug
    --title <custom-title>    Define custom human-readable title
    --status <state>          active | draft | archived (default: active)
    --subject <string>        SPO Subject (default: system)
    --predicate <string>      SPO Predicate (default: remembers_fact)
    --object <string>         SPO Object (default: brain)
    --related <list>          Comma-separated list of related slugs
    --expires <duration>       TTL for temporary rules (e.g. "7d", "2w", "30d", "6h", "3m")
    --draft-if-similar        Save as a draft when an active rule is similar but not identical
    --allow-long              Permit a rule above 800 characters (context:policy also permits it)
    --brain <name|path>        Save into this brain: a name from 'total-recall brain list', a repository path,
                               a brain path or 'global'. Repeat for several. Not combined with --global/--project
    --confined-fact            Create a descriptive fact with generated identity; refresh local search without executable generators

  Examples:
    npx total-recall remember invariant "Never run tsc directly." --importance 5 --priority absolute
    npx total-recall remember preference "Always use single quotes." --tags "style,js" --modality preference
    npx total-recall remember fact "The server runs on port 3000." --tags "config,port" --importance 4
    npx total-recall remember fact "Uses Drizzle ORM" --project   # Saves to project brain
    npx total-recall remember invariant "No var" --global          # Saves to global brain
    npx total-recall remember fact "Billing moved" --brain other-repo   # Saves to that repository's brain
`);
}

/**
 * Parse a human-friendly duration string and return a Date in the future.
 * Supported units: h (hours), d (days), w (weeks), m (months).
 * E.g. "7d" → 7 days from now, "2w" → 14 days from now.
 */
function parseDuration(str) {
  if (!str || typeof str !== 'string') {
    throw new Error(`Invalid duration: "${str}". Expected format like "7d", "2w", "30d", "6h", "3m".`);
  }
  const match = str.trim().match(/^(\d+)([hdwm])$/i);
  if (!match) {
    throw new Error(`Invalid duration: "${str}". Expected format like "7d", "2w", "30d", "6h", "3m".`);
  }
  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const date = new Date();
  switch (unit) {
    case 'h': date.setHours(date.getHours() + amount); break;
    case 'd': date.setDate(date.getDate() + amount); break;
    case 'w': date.setDate(date.getDate() + amount * 7); break;
    case 'm': date.setMonth(date.getMonth() + amount); break;
    default: throw new Error(`Unknown duration unit: "${unit}".`);
  }
  return date;
}

export default function remember(args) {
  return withTargetBrains(args, rememberInBrain);
}

async function rememberInBrain(args) {
  // Parse layer flag first
  const { layer: explicitLayer, remainingArgs: layerArgs } = parseLayerFlag(args);
  const type = layerArgs[0];
  const bodyContent = layerArgs[1];

  if (!type || !bodyContent || type === '--help' || type === '-h') {
    printHelp();
    return;
  }

  if (layerArgs.slice(2).includes('--confined-fact')) {
    // Same memory owner as restricted invoke. Reject unsupported options rather
    // than quietly discarding metadata that the caller expected to persist.
    const params = { category: type, content: bodyContent };
    for (let i = 2; i < layerArgs.length; i++) {
      if (layerArgs[i] === '--confined-fact') continue;
      if (!['--title', '--tags', '-t'].includes(layerArgs[i]) || !layerArgs[i + 1]) throw new Error('Unsupported confined fact option');
      const option = layerArgs[i++], value = layerArgs[i];
      if (option === '--title') params.title = value;
      else params.tags = value.split(',');
    }
    const { createConfinedFact } = await import('../core/confined-memory.mjs');
    try {
      const result = await createConfinedFact(resolveBrainDir(explicitLayer), params);
      console.log(JSON.stringify(result));
    } catch (err) {
      if (err.result) console.log(JSON.stringify(err.result));
      throw err;
    }
    return;
  }

  const categoryMap = {
    invariant: 'invariants',
    preference: 'preferences',
    correction: 'anti-patterns',
    'anti-pattern': 'anti-patterns',
    pattern: 'patterns',
    decision: 'decisions',
    concept: 'concepts',
    fact: 'facts',
    lore: 'lore'
  };

  const category = categoryMap[type.toLowerCase()];

  if (!category) {
    console.error(`Invalid memory category: "${type}". Run total-recall remember --help for details.`);
    process.exit(1);
  }

  // Resolve layer: explicit flag > category heuristic > auto-detect
  let layer = explicitLayer;
  const project = getBothBrains().project;
  if (layer === 'auto') {
    layer = defaultLayerForCategory(category);
    // Fall back to global if no project brain exists
    // const project moved up
    if (layer === 'project' && !project) {
      layer = 'global';
    }
  }

  // Parse Options
  let tags = [];
  let importance = 3;
  let priority = 'normal';
  let modality = 'should';
  let confidence = 1.0;
  let slug = null;
  let title = null;
  let status = 'active';
  let draftIfSimilar = false;
  let subject = 'system';
  let predicate = 'remembers_fact';
  let object = 'brain';
  let related = [];
  let expiresAt = null;
  let allowLong = false;

  for (let i = 2; i < layerArgs.length; i++) {
    const arg = layerArgs[i];
    const val = layerArgs[i + 1];

    if (arg === '--tags' || arg === '-t') {
      if (val) {
        tags = val.split(',').map(t => t.trim());
        i++;
      }
    } else if (arg === '--importance' || arg === '-i') {
      if (val) {
        const num = parseInt(val, 10);
        if (!isNaN(num)) importance = num;
        i++;
      }
    } else if (arg === '--priority' || arg === '-p') {
      if (val) {
        priority = val.toLowerCase();
        i++;
      }
    } else if (arg === '--modality' || arg === '-m') {
      if (val) {
        modality = val.toLowerCase();
        i++;
      }
    } else if (arg === '--confidence' || arg === '-c') {
      if (val) {
        const num = parseFloat(val);
        if (!isNaN(num)) confidence = num;
        i++;
      }
    } else if (arg === '--slug') {
      if (val) {
        slug = val.trim();
        i++;
      }
    } else if (arg === '--title') {
      if (val) {
        title = val.trim();
        i++;
      }
    } else if (arg === '--status') {
      if (val) {
        status = val.toLowerCase();
        i++;
      }
    } else if (arg === '--subject') {
      if (val) {
        subject = val.trim();
        i++;
      }
    } else if (arg === '--predicate') {
      if (val) {
        predicate = val.trim();
        i++;
      }
    } else if (arg === '--object') {
      if (val) {
        object = val.trim();
        i++;
      }
    } else if (arg === '--related') {
      if (val) {
        related = val.split(',').map(r => r.trim());
        i++;
      }
    } else if (arg === '--expires') {
      if (val) {
        try {
          expiresAt = parseDuration(val).toISOString();
        } catch (err) {
          console.error(`❌ ${err.message}`);
          process.exit(1);
        }
        i++;
      }
    } else if (arg === '--draft-if-similar') {
      draftIfSimilar = true;
    } else if (arg === '--no-dedup') {
      // Skips the duplicate guard below; remember never archives another node.
    } else if (arg === '--allow-long') {
      allowLong = true;
    } else if (arg === '--universal') {
      if (!tags.includes('context:universal')) {
        tags.push('context:universal');
      }
    }
  }

  const resolvedAgentDir = resolveAgentDir(layer);
  const resolvedBrainDir = resolveBrainDir(layer);
  const skillsDir = path.join(resolvedAgentDir, 'skills');
  const vaultDir = path.join(resolvedBrainDir, 'memory-vault');
  const derivedDir = path.join(resolvedBrainDir, 'memory-derived');
  const instructionsFile = path.join(resolveSurfaceDir(layer), 'INSTRUCTIONS.md');
  const layerLabel = layer === 'project' ? '[project]' : '[global]';

  // Create individual SSSS v2 node in the vault
  const contentHash = crypto.createHash('md5').update(bodyContent).digest('hex').slice(0, 8);
  const finalSlug = slug || `${category}-${contentHash}`;
  // Provenance lives in source.type + tags — not a title prefix
  const finalTitle = title || defaultTitleFromBody(bodyContent);
  const finalTags = Array.isArray(tags) ? [...tags] : [];
  if (!finalTags.includes('self-captured') && !title) {
    finalTags.push('self-captured');
  }
  if ((type.toLowerCase() === 'invariant' || priority === 'absolute' || finalTags.includes('universal')) && !finalTags.includes('context:universal')) {
    finalTags.push('context:universal');
  }

  const now = new Date().toISOString();
  
  // Construct schema-compliant SSSS node
  const node = {
    type: 'memory',
    slug: finalSlug,
    category,
    title: finalTitle,
    project: (layer === 'project' && project) ? path.basename(project.projectRoot) : undefined,
    status,
    confidence,
    importance,
    created: now,
    updated: now,
    last_accessed: now,
    source: {
      type: 'remember-cli',
      session_id: process.env.TR_SESSION_ID || 'remember-session',
      evidence_count: 1,
      capture: 'self',
    },
    supersedes: [],
    superseded_by: null,
    contradicts: [],
    tags: finalTags,
    related,
    routes_to_skills: [],
    sentiment_polarity: type.toLowerCase() === 'preference' ? 'preference' : 'descriptive',
    sentiment_target: subject,
    modality,
    subject,
    predicate,
    object,
    decay: {
      half_life_days: 180,
      access_count: 1
    },
    schema_version: 2,
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    x_temporal_context: now,
    body: bodyContent
  };

  // Add absolute invariant properties if priority is absolute
  if (priority === 'absolute') {
    node.priority = 'absolute';
    node.immutable = true;
  }

  // Hermes-grade fail-closed duplicate guard: prevent writing duplicate rules/invariants
  if (!layerArgs.includes('--force') && !layerArgs.includes('--no-dedup')) {
    try {
      const guards = await import('../core/duplicate-guard.mjs');
      const globalBrain = getBothBrains().global.brainDir;
      const candidate = await embedCandidate(node);
      const guard = {
        vaultDir,
        derivedDir,
        derivedDirs: [derivedDir, path.join(globalBrain, 'memory-derived')],
        candidateVector: candidate?.embedding,
        candidateModel: candidate?.model,
        globalVaultDir: path.join(globalBrain, 'memory-vault'),
        projectRoot: (project && project.projectRoot) ? project.projectRoot : process.cwd(),
      };
      // Not identical means nobody has established that it says the same thing, so a caller that
      // cannot ask keeps the rule as a draft instead of losing it or putting it in force.
      const check = draftIfSimilar ? guards.checkDuplicateRule(node, guard) : guards.assertNoDuplicateRule(node, guard);
      const near = check?.similar?.node || (check?.isDuplicate && !check.identical ? check.matchedNode : null);
      if (check?.identical) guards.assertNoDuplicateRule(node, guard);
      if (near && draftIfSimilar) {
        node.status = 'draft';
        node.related = [...new Set([...(node.related || []), near.slug])];
        console.log(`  Saved as a draft: similar to the active rule [${near.slug}].`);
      } else if (near) {
        console.error(`  ⚠️  Similar to the active rule [${near.slug}] (${Math.round(check.similar.similarity * 100)}% alike). Saved; check that they agree and that both are needed.`);
      }
    } catch (err) {
      if (err.code === 'ERR_DUPLICATE_RULE') {
        // A distinct code so a lesson review can tell "already saved" from a real failure.
        // Nothing is written for a duplicate; every other failure keeps exit code 1.
        const { DUPLICATE_RULE_EXIT_CODE } = await import('../core/lesson-memory.mjs');
        process.exit(DUPLICATE_RULE_EXIT_CODE);
      }
      throw err;
    }
  }

  // Saving memory never optimizes or archives other canonical documents.

  const vaultResult = await writeNodeValidatedAsync(node, vaultDir, { allowLong });
  if (!vaultResult.success) {
    console.error(`  ❌ Validation failed: ${vaultResult.validation.errors.join('; ')}`);
    if (vaultResult.repair) {
      console.error(`  🔧 Repair hints:`);
      for (const fe of vaultResult.repair.field_errors || []) {
        console.error(`     • ${fe.field}: ${fe.issue}`);
      }
    }
    process.exit(1);
  }
  for (const warning of vaultResult.validation?.warnings || []) console.error(`  ⚠️  ${warning}`);
  console.log(`  ✅ Permanent SSSS memory node created ${layerLabel} in vault: memory-vault/${category}/${finalSlug}.md`);

  // Automatically recompile surfaces and local indexes
  const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
  const compiled = await autoCompileSurfaces({ layer, semantic: false, force: true });
  if (!compiled) {
    process.exitCode = 1;
  }
}
