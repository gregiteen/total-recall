import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import matter from '../core/frontmatter.mjs';
import { resolveBrainDir, parseLayerFlag, getBothBrains } from './agent-dir.mjs';
import { withTargetBrains } from './brain-target.mjs';
import { writeNodeValidatedAsync } from '../core/validated-write.mjs';
import { queueConciseRuleWrite } from '../core/rule-concise.mjs';
import { isSafeVaultName } from '../core/vault.mjs';
import { RULE_CATEGORIES } from '../core/context-policy.mjs';
import { contradictionMessage, resolveContradiction, ruleRevisionDraft, withRuleSaveLock } from '../core/rule-contradiction.mjs';

const PRIORITIES = ['absolute', 'high', 'normal', 'low'];
const MODALITIES = ['must', 'must_not', 'should', 'should_not', 'descriptive', 'preference'];
const STATUSES = ['active', 'archived', 'deprecated'];

function printHelp() {
  console.log(`
  total-recall edit — Change an existing memory node in place (same slug)

  Usage: total-recall edit <slug> ["<new content>"] [options]

    Options:
    --title <text>            Replace the title
    --importance, -i <1-5>    Replace the importance
    --priority, -p <level>    absolute | high | normal | low
    --modality, -m <type>     must | must_not | should | should_not | descriptive | preference
    --tags, -t <list>         Replace the tags (comma-separated)
    --status <status>         active | archived | deprecated
    --superseded-by <slug>    Name the rule that replaces this one ('none' clears it). The
                              successor must exist in the project or global vault. Without
                              --status the node becomes deprecated; it cannot stay active.
    --routes-to-skills <ids>  Hold a rule for these skills ('none' clears it). It leaves every task
                              capsule and is delivered when one of the skills loads or its command runs
    --global                 Edit the node in the global brain
    --project                 Edit the node in the project brain
    --brain <name|path>       Edit the node in this brain: a name from 'total-recall brain list',
                              a repository path, a brain path or 'global'. Repeatable.
                              Not combined with --global or --project.
    --review-request          Print the exact rule-review inputs and digest; write nothing
    --review-file <path>      Validate a direct review of those exact inputs; never activate a rule
    --no-compile              Skip auto-recompilation after the edit
    --help, -h                Show this help

  Pass "-" as the content to read the new body from stdin. Omit the content to
  keep the body and change only the options given.

  If neither --global nor --project is specified, the node is looked up in the
  project brain first (if one exists), then in the global brain.

  Examples:
    npx total-recall edit <slug> "Never run tests on the MacBook."
    npx total-recall edit my-rule --priority absolute --modality must --global
    cat new-body.md | npx total-recall edit my-fact -
    npx total-recall edit my-fact "Corrected text." --brain other-repo
`);
}

/** Path of `<slug>.md` inside any category directory of `vaultDir`, or null. */
export function findNodeFile(slug, vaultDir) {
  if (!isSafeVaultName(slug) || !fs.existsSync(vaultDir)) return null;
  for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const filePath = path.join(vaultDir, entry.name, `${slug}.md`);
    if (fs.existsSync(filePath)) return filePath;
  }
  return null;
}

/**
 * Parse edit arguments into { slug, body, changes, noCompile }.
 * Throws with a user-facing message on invalid input.
 */
export function parseEditArgs(args) {
  const result = { slug: null, body: undefined, changes: {}, noCompile: false };
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = () => {
      const value = args[++i];
      if (value === undefined) throw new Error(`${arg} requires a value.`);
      return value;
    };
    if (arg === '--no-compile') result.noCompile = true;
    else if (arg === '--force') result.force = true;
    else if (arg === '--review-request') result.reviewRequest = true;
    else if (arg === '--review-file') result.reviewFile = next();
    else if (arg === '--title') result.changes.title = next();
    else if (arg === '--importance' || arg === '-i') {
      const value = Number(next());
      if (!Number.isInteger(value) || value < 1 || value > 5) {
        throw new Error('--importance must be an integer from 1 to 5.');
      }
      result.changes.importance = value;
    } else if (arg === '--priority' || arg === '-p') {
      const value = next().toLowerCase();
      if (!PRIORITIES.includes(value)) throw new Error(`--priority must be one of: ${PRIORITIES.join(', ')}.`);
      result.changes.priority = value;
    } else if (arg === '--modality' || arg === '-m') {
      const value = next().toLowerCase();
      if (!MODALITIES.includes(value)) throw new Error(`--modality must be one of: ${MODALITIES.join(', ')}.`);
      result.changes.modality = value;
    } else if (arg === '--tags' || arg === '-t') {
      result.changes.tags = next().split(',').map((t) => t.trim()).filter(Boolean);
    } else if (arg === '--status') {
      const value = next().toLowerCase();
      if (!STATUSES.includes(value)) throw new Error(`--status must be one of: ${STATUSES.join(', ')}.`);
      result.changes.status = value;
    } else if (arg === '--superseded-by') {
      const value = next().trim();
      if (value === 'none') result.changes.superseded_by = null;
      else if (!isSafeVaultName(value)) throw new Error('--superseded-by must be a memory slug or none.');
      else result.changes.superseded_by = value;
    } else if (arg === '--routes-to-skills') {
      const value = next().trim().toLowerCase();
      const skills = value === 'none' ? [] : value.split(',').map((id) => id.trim()).filter(Boolean);
      if (skills.some((id) => !/^[a-z0-9][\w.-]*$/.test(id)) || (value !== 'none' && !skills.length)) throw new Error('--routes-to-skills takes skill ids separated by commas, or none.');
      result.changes.routes_to_skills = skills.length ? skills : undefined;
    } else if (/^--?[a-z]/i.test(arg)) {
      throw new Error(`Unknown option: ${arg}`);
    } else positional.push(arg);
  }
  if (result.reviewRequest && result.reviewFile) throw new Error('Choose --review-request or --review-file, not both.');
  if (positional.length > 2) throw new Error('Quote the new content as a single argument.');
  [result.slug, result.body] = positional;
  const successor = result.changes.superseded_by;
  if (successor) {
    if (successor === result.slug) throw new Error('A node cannot supersede itself.');
    // A replaced rule leaves force: deprecated unless the caller chose another inactive status.
    if (result.changes.status === 'active') throw new Error('A superseded node cannot stay active; omit --status or choose archived or deprecated.');
    result.changes.status ??= 'deprecated';
  }
  return result;
}

/**
 * Apply an edit to a parsed node. Returns the updated node and the list of
 * changed field names. `immutable` follows `priority`, as in `remember`.
 */
export function applyEdit(node, { body, changes }, now = new Date().toISOString()) {
  const updated = { ...node };
  const changed = [];
  if (body !== undefined && body.trim() !== (node.body || '').trim()) {
    updated.body = body.trim();
    changed.push('body');
  }
  for (const [key, value] of Object.entries(changes)) {
    if (JSON.stringify(node[key]) === JSON.stringify(value)) continue;
    if (value === undefined) delete updated[key];
    else updated[key] = value;
    changed.push(key);
  }
  if (changed.includes('title') && node.description === node.title) {
    updated.description = updated.title;
  }
  if (changed.includes('priority')) {
    if (updated.priority === 'absolute') updated.immutable = true;
    else delete updated.immutable;
  }
  if (changed.length) updated.updated = now;
  return { node: updated, changed };
}

function locate(slug, explicitLayer) {
  const layers = explicitLayer === 'auto' ? ['project', 'global'] : [explicitLayer];
  const brains = getBothBrains();
  for (const layer of layers) {
    if (layer === 'project' && !brains.project) continue;
    const vaultDir = path.join(resolveBrainDir(layer), 'memory-vault');
    const filePath = findNodeFile(slug, vaultDir);
    if (filePath) return { layer, vaultDir, filePath };
  }
  return null;
}

/** Bind a direct review to the same evidence and instructions as the normal reviewer. */
export function directReviewRequest(prompt, instructions) {
  return { request_sha256: createHash('sha256').update(JSON.stringify([prompt, instructions])).digest('hex'), instructions, ...JSON.parse(prompt) };
}

export function directReviewVerdict(request, receipt) {
  if (!receipt || receipt.request_sha256 !== request.request_sha256 ||
      typeof receipt.reviewer !== 'string' || !receipt.reviewer.trim() ||
      typeof receipt.operator_approval !== 'string' || !receipt.operator_approval.trim() ||
      !Array.isArray(receipt.assessments)) throw new Error('Missing or stale direct rule review receipt');
  const sources = [...request.neighbours, ...request.skillText];
  const expected = new Set(sources.map(source => source.slug));
  const seen = new Set();
  const contradicts = [];
  for (const row of receipt.assessments) {
    if (!expected.has(row?.slug) || seen.has(row.slug) ||
        typeof row.rationale !== 'string' || !row.rationale.trim() ||
        !['compatible', 'conflict'].includes(row.disposition)) throw new Error('Invalid direct review source assessment');
    seen.add(row.slug);
    if (row.disposition === 'conflict') {
      const source = sources.find(item => item.slug === row.slug);
      if (typeof row.quote_new !== 'string' || !row.quote_new.trim() || !request.candidate.text.includes(row.quote_new) ||
          typeof row.quote_old !== 'string' || !row.quote_old.trim() || !source.text.includes(row.quote_old)) {
        throw new Error('Direct review conflict must cite exact excerpts');
      }
      contradicts.push({ slug: row.slug, quote_new: row.quote_new, quote_old: row.quote_old });
    }
  }
  if (seen.size !== expected.size) throw new Error('Direct review must assess every supplied source');
  return { contradicts };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export default function edit(args) {
  return withTargetBrains(args, editInBrain);
}

async function editInBrain(args) {
  const { layer: explicitLayer, remainingArgs } = parseLayerFlag(args);
  if (!remainingArgs.length || remainingArgs.includes('--help') || remainingArgs.includes('-h')) {
    printHelp();
    return;
  }

  let parsed;
  try {
    parsed = parseEditArgs(remainingArgs);
  } catch (err) {
    console.error(`  ❌ ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.body === '-') parsed.body = await readStdin();
  if (parsed.body !== undefined && !parsed.body.trim()) {
    console.error('  ❌ The new content is empty. Use `total-recall forget` to delete a node.');
    process.exitCode = 1;
    return;
  }

  const found = locate(parsed.slug, explicitLayer);
  if (!found) {
    const where = explicitLayer === 'auto' ? 'project or global' : explicitLayer;
    console.error(`  ❌ Node "${parsed.slug}" not found in the ${where} vault.`);
    process.exitCode = 1;
    return;
  }
  const successor = parsed.changes.superseded_by;
  if (successor && !locate(successor, 'auto')) {
    console.error(`  ❌ Successor "${successor}" not found in the project or global vault.`);
    process.exitCode = 1;
    return;
  }

  const raw = fs.readFileSync(found.filePath, 'utf8');
  const { data, content } = matter(raw);
  // An immutable/absolute rule is operator policy: a change to its meaning needs an explicit
  // --force (or the supersede path), never a silent rewrite. Priority demotion is allowed.
  if ((data.immutable === true || data.priority === 'absolute') && !parsed.force) {
    const before = { ...data };
    const { changed: wouldChange } = applyEdit({ ...before, body: content.trim() }, parsed);
    const demotionOnly = wouldChange.length > 0 && wouldChange.every(field => ['priority', 'importance'].includes(field));
    if (wouldChange.length && !demotionOnly) {
      console.error('  ❌ This rule is immutable (priority absolute). Editing it requires --force, or supersede it with `total-recall remember ... --supersedes ' + parsed.slug + '`.');
      process.exitCode = 1;
      return;
    }
  }
  const { node, changed } = applyEdit({ ...data, body: content.trim() }, parsed);
  const layerLabel = `[${found.layer}]`;
  const relPath = path.relative(path.dirname(found.vaultDir), found.filePath);

  if (!changed.length) {
    console.log(`  ℹ️  Nothing to change in ${layerLabel} ${relPath}.`);
    return;
  }

  const globalVaultDir = path.join(getBothBrains().global.brainDir, 'memory-vault');
  const projectRoot = getBothBrains().project?.projectRoot || process.cwd();
  const rule = RULE_CATEGORIES.has(node.category);
  const needsReview = rule && node.status === 'active' && !node.superseded_by &&
    changed.some(field => ['body', 'routes_to_skills', 'status', 'modality', 'tags', 'superseded_by'].includes(field));
  if ((parsed.reviewRequest || parsed.reviewFile) && !needsReview) {
    console.error('Direct review is only for an active rule revision requiring contradiction review.');
    process.exitCode = 1;
    return;
  }
  let receipt, request;
  if (parsed.reviewFile) {
    try { receipt = JSON.parse(fs.readFileSync(parsed.reviewFile, 'utf8')); }
    catch (error) { console.error('Cannot read direct review receipt: ' + error.message); process.exitCode = 1; return; }
  }
  const reason = parsed.reviewRequest || receipt ? async (prompt, instructions) => {
    request = directReviewRequest(prompt, instructions);
    if (parsed.reviewRequest) throw new Error('Direct review requested; no mutation');
    return JSON.stringify(directReviewVerdict(request, receipt));
  } : undefined;
  const write = async () => {
    if (needsReview) {
      const decision = await resolveContradiction(node, { vaultDir: found.vaultDir, globalVaultDir, projectRoot, reason });
      if (parsed.reviewRequest) {
        console.log(JSON.stringify(request || { review_required: false, detail: decision.detail || null }, null, 2));
        return { preview: true };
      }
      if (parsed.reviewFile) {
        // A caller-supplied review is evidence, not authority. Never enter the
        // canonical write path until an authenticated owner approval exists.
        if (request && decision.action === 'active') {
          console.log(JSON.stringify({ request_sha256: request.request_sha256, review_validated: true, activation_authorized: false }));
        }
        return { refusal: 'Direct review cannot activate a rule without authenticated owner approval.' };
      }
      if (decision.action === 'block') return { refusal: contradictionMessage(node, decision) };
      if (decision.action === 'draft') {
        const draft = ruleRevisionDraft(node, decision);
        const saved = await writeNodeValidatedAsync(draft, found.vaultDir);
        if (!saved.success) return saved;
        return { refusal: `${contradictionMessage(node, decision)}. Saved draft [${draft.slug}].` };
      }
      if (node.x_contradicts || node.x_rule_review) {
        delete node.x_contradicts;
        delete node.x_rule_review;
        delete node.x_review_hold;
      }
    }
    return writeNodeValidatedAsync(node, found.vaultDir, {
      path: path.relative(found.vaultDir, found.filePath).split(path.sep).join('/'),
      expectedBeforeHash: `sha256:${createHash('sha256').update(raw).digest('hex')}`,
    });
  };
  const result = rule ? await withRuleSaveLock([found.vaultDir, globalVaultDir], write) : await write();
  if (result.preview) return;
  if (result.refusal) {
    console.error(result.refusal);
    process.exitCode = 1;
    return;
  }
  if (!result.success) {
    const errors = result.validation?.errors || [result.error || 'unknown validation failure'];
    console.error(`  ❌ Validation failed: ${errors.join('; ')}`);
    process.exitCode = 1;
    return;
  }
  console.log(`  ✅ Updated ${layerLabel} ${relPath} (${changed.join(', ')})`);

  queueConciseRuleWrite(node, found.vaultDir);
  if (parsed.noCompile) return;
  const { autoCompileSurfaces } = await import('../core/auto-compile.mjs');
  const compiled = await autoCompileSurfaces({ layer: found.layer });
  if (!compiled) {
    process.exitCode = 1;
  }
}
