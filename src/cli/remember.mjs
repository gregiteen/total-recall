import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withTargetBrains } from './brain-target.mjs';
import { resolveBrainDir, parseLayerFlag, getBothBrains, defaultLayerForCategory } from './agent-dir.mjs';
import { writeNodeValidatedAsync } from '../core/validated-write.mjs';
import { queueConciseRuleWrite } from '../core/rule-concise.mjs';
import { defaultTitleFromBody } from '../core/memory-title.mjs';
import { RULE_CATEGORIES, ruleRoutes } from '../core/context-policy.mjs';
import { isSafeVaultName } from '../core/vault.mjs';
import { readStoredNode } from '../core/rule-sort.mjs';
import { contradictionDraft, contradictionMessage, resolveContradiction, ruleRevisionDraft, withRuleSaveLock,
  writeRuleReplacement } from '../core/rule-contradiction.mjs';
import { DUPLICATE_RULE_EXIT_CODE } from '../core/lesson-memory.mjs';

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
    --routes-to-skills <ids>  Comma-separated skill IDs to compare and route this rule to
    --supersedes <slug>       Archive a conflicting active rule named by review. Repeat for several
                              Use the printed global: or project: prefix when a slug is shared
    --subject <string>        SPO Subject (default: system)
    --predicate <string>      SPO Predicate (default: remembers_fact)
    --object <string>         SPO Object (default: brain)
    --related <list>          Comma-separated list of related slugs
    --expires <duration>       TTL for temporary rules (e.g. "7d", "2w", "30d", "6h", "3m")
    --allow-long              Permit a rule above 800 characters (context:policy also permits it)
    --operator-approved       Approve active global directive writes during managed/untrusted runs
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

  if (!type || !bodyContent || type === '--help' || type === '-h' || layerArgs.slice(2).includes('--help')) {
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
  let subject = 'system';
  let predicate = 'remembers_fact';
  let object = 'brain';
  let related = [];
  let expiresAt = null;
  let allowLong = false;
  let operatorApproved = false;
  let routes = [];
  const supersedes = new Set();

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
    } else if (arg === '--no-dedup') {
      // Only the duplicate guard can be skipped.
    } else if (arg === '--routes-to-skills') {
      routes = (val || '').split(',').map(id => id.trim().toLowerCase());
      if (!routes.every(id => isSafeVaultName(id) && !id.includes('..'))) throw new Error('--routes-to-skills needs comma-separated skill IDs');
      i++;
    } else if (arg === '--supersedes') {
      if (!val || !isSafeVaultName(val.replace(/^(global|project):/, ''))) {
        throw new Error('--supersedes needs the slug of a conflicting active rule');
      }
      supersedes.add(val);
      i++;
    } else if (arg === '--allow-long') {
      allowLong = true;
    } else if (arg === '--operator-approved') {
      operatorApproved = true;
    } else if (arg === '--universal') {
      if (!tags.includes('context:universal')) {
        tags.push('context:universal');
      }
    }
  }

  const DIRECTIVE_INPUT_TYPES = new Set(['invariant', 'correction', 'anti-pattern', 'preference']);
  const isUntrustedManagedRun = Boolean(process.env.TR_META_HARNESS_RUN || process.env.TR_MANAGED_AGENT_UNTRUSTED);
  const allowGlobalActiveRemember = operatorApproved || process.env.TR_ALLOW_GLOBAL_ACTIVE_REMEMBER === '1';
  const quarantinedGlobalDirective = layer === 'global'
    && DIRECTIVE_INPUT_TYPES.has(type.toLowerCase())
    && isUntrustedManagedRun
    && !allowGlobalActiveRemember;

  if (quarantinedGlobalDirective && status !== 'draft') {
    status = 'draft';
    console.error('  ⚠️  Global directive quarantined to draft (managed/untrusted run without --operator-approved or TR_ALLOW_GLOBAL_ACTIVE_REMEMBER=1). Skipping cross-repo surface compilation.');
  }

  const resolvedBrainDir = resolveBrainDir(layer);
  const vaultDir = path.join(resolvedBrainDir, 'memory-vault');
  const derivedDir = path.join(resolvedBrainDir, 'memory-derived');
  const globalVaultDir = path.join(getBothBrains().global.brainDir, 'memory-vault');
  const projectRoot = project?.projectRoot || process.cwd();
  const activeRule = RULE_CATEGORIES.has(category) && status === 'active';
  if (supersedes.size && !activeRule) throw new Error('--supersedes requires an active rule.');
  if (routes.length && !RULE_CATEGORIES.has(category)) throw new Error('--routes-to-skills requires a rule category.');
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
    routes_to_skills: [...new Set(routes)],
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

  const guardDuplicate = activeRule && !layerArgs.includes('--force') && !layerArgs.includes('--no-dedup');
  const options = { vaultDir, derivedDir, globalVaultDir, projectRoot };
  const save = async () => {
    const { assertNoDuplicateRule } = await import('../core/duplicate-guard.mjs');
    if (guardDuplicate && !supersedes.size) {
      const scope = rule => JSON.stringify([rule.project, rule.modality, ruleRoutes(rule).sort(),
        (rule.tags || []).filter(tag => tag.startsWith('context:')).sort()]);
      assertNoDuplicateRule(node, { ...options, exactOnly: true, ignore: existing => scope(existing) !== scope(node) });
    }
    const decision = activeRule ? await resolveContradiction(node, { ...options, supersedes: [...supersedes] }) : { action: 'active', archives: [] };
    if (decision.action === 'block') {
      const retry = decision.conflicts.length && decision.conflicts.every(item => !item.skill && item.node.slug !== node.slug)
        ? `\nTo replace the conflicting rules, retry with ${decision.conflicts.map(item => `--supersedes ${item.slug}`).join(' ')}.` : '';
      return { refusal: contradictionMessage(node, decision) + retry };
    }
    if (decision.action === 'draft') {
      const existing = readStoredNode(node.slug, vaultDir);
      const draft = existing?.status === 'active' ? ruleRevisionDraft(node, decision) : contradictionDraft(node, decision);
      const written = await writeNodeValidatedAsync(draft, vaultDir, { allowLong });
      if (!written.success) return written;
      return { refusal: `${contradictionMessage(node, decision)}. Saved draft [${draft.slug}].` };
    }
    if (guardDuplicate) {
      const archivedPaths = new Set(decision.archives.map(item => item.node._filePath));
      assertNoDuplicateRule(node, { ...options, ignore: existing => archivedPaths.has(existing._filePath) });
    }
    if (!decision.archives.length) return writeNodeValidatedAsync(node, vaultDir, { allowLong });
    const written = await writeRuleReplacement(node, vaultDir, decision.archives, { allowLong });
    return { ...written, archivedGlobal: vaultDir !== globalVaultDir && decision.archives.some(item => item.vaultDir === globalVaultDir) };
  };
  let vaultResult;
  try { vaultResult = activeRule ? await withRuleSaveLock([vaultDir, globalVaultDir], save) : await save(); }
  catch (error) {
    if (error.code === 'ERR_DUPLICATE_RULE') { process.exit(DUPLICATE_RULE_EXIT_CODE); return; }
    throw error;
  }
  if (vaultResult.refusal) {
    console.error(vaultResult.refusal);
    process.exitCode = 1;
    return;
  }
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

  if (quarantinedGlobalDirective) {
    return;
  }

  queueConciseRuleWrite(node, vaultDir);

  // Automatically recompile surfaces and local indexes
  const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
  const compiled = await autoCompileSurfaces({ layer, force: true });
  const globalCompiled = !vaultResult.archivedGlobal || await autoCompileSurfaces({ layer: 'global', force: true });
  if (!compiled || !globalCompiled) {
    process.exitCode = 1;
  }
}
