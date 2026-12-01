import { parseLayerFlag } from './agent-dir.mjs';
import { loadContextNodes } from './context.mjs';
import { curatedRules, selectRules, originalRuleText, renderRule, currentConciseReview, ruleBody } from '../core/context-policy.mjs';
import { compactRules } from '../core/context-compactor.mjs';
import { cosineSimilarity, getEmbedding, loadEmbeddingsIndex } from '../core/embeddings.mjs';
import { legacyRuleContributions } from '../core/surface.mjs';

const DEFAULT_BUDGET = 4000;
const EMBED_TIMEOUT_MS = 8000;

const USAGE = `Usage: total-recall compact "task" [--budget 4000] [--action edit,test] [--expand slug,slug] [--format text|json] [--project|--global]
Ranks all applicable rules and delivers verified concise wording or full original text for each. --expand <slug> forces original text. --budget sets a reporting target.`;

function parseArgs(args) {
  const options = { budget: DEFAULT_BUDGET, actions: [], expand: [], format: 'text' };
  for (let i = 1; i < args.length; i++) {
    const flag = args[i];
    const value = args[++i];
    if (flag === '--budget') options.budget = Number(value);
    else if (flag === '--action') options.actions = value?.split(',').filter(Boolean) || [];
    else if (flag === '--expand') options.expand = value?.split(',').filter(Boolean) || [];
    else if (flag === '--format' && ['json', 'text'].includes(value)) options.format = value;
    else throw new Error(`Unknown compact option: ${flag}`);
  }
  if (!Number.isFinite(options.budget) || options.budget < 1) throw new Error('--budget must be a positive number of tokens');
  return options;
}

function loadVectors(derivedDirs) {
  const vectors = {};
  for (const dir of derivedDirs) {
    try {
      for (const [slug, entry] of Object.entries(loadEmbeddingsIndex(dir))) vectors[slug] ??= entry.embedding;
    } catch { /* a brain without an index simply contributes no vectors */ }
  }
  return vectors;
}

async function embedTask(task) {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), EMBED_TIMEOUT_MS); });
  try {
    return await Promise.race([getEmbedding(task), timeout]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function lexicalScore(terms, text) {
  if (!terms.length) return 0;
  const haystack = text.toLowerCase();
  return terms.filter(term => haystack.includes(term)).length / terms.length;
}

/** Rank the applicable rules against the task with full rule coverage. */
export async function compactNodes({ task, actions = [], budget, expand = [], rank = true, nodes, projectRoot = process.cwd(), skillsDir, derivedDirs, header, taskVector: suppliedVector }) {
  const rules = selectRules(curatedRules(nodes), { actions, projectRoot });
  const vectors = loadVectors(derivedDirs);
  const taskVector = suppliedVector !== undefined ? suppliedVector : rank ? await embedTask(task) : null;
  const terms = String(task).toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || [];
  const semantic = Boolean(taskVector);

  const score = (slug, text, node) => {
    const lex = lexicalScore(terms, text);
    const base = semantic && vectors[slug] ? cosineSimilarity(taskVector, vectors[slug]) * 0.75 + lex * 0.25 : lex;
    const invariantBoost = node?.category === 'invariants' ? 0.05 : 0;
    return base + invariantBoost;
  };
  const items = rules.map(node => {
    const body = ruleBody(node);
    return {
      slug: node.slug, importance: node.importance,
      original: originalRuleText(node), text: renderRule(node),
      concise: currentConciseReview(node)?.verdict === 'verified',
      score: score(node.slug, `${node.title || ''} ${body}`, node),
    };
  });
  for (const { id, text } of legacyRuleContributions(skillsDir)) {
    items.push({ slug: id, text, score: lexicalScore(terms, text) });
  }

  const ranking = semantic ? 'semantic' : 'lexical';
  return { ranking, ...compactRules(items, { budget, expand, header: (counts, tokens) => header(counts, tokens, ranking) }) };
}

export default async function compact(args = []) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const { layer, remainingArgs } = parseLayerFlag(args);
  const task = remainingArgs[0];
  const { budget, actions, expand, format } = parseArgs(remainingArgs);
  const { nodes, projectRoot, skillsDir, derivedDirs } = loadContextNodes(layer);
  const header = (counts, tokens, ranking) => [
    `ready:true tokens:${tokens} budget:${budget} rules:${counts.rules} full:${counts.full} concise:${counts.concise} referenced:0 ranking:${ranking}`,
    'Use --expand <slug> to print a rule in its original wording.',
  ].join('\n');

  let result;
  try {
    result = await compactNodes({ task, actions, budget, expand, nodes, projectRoot, skillsDir, derivedDirs, header });
  } catch (error) {
    console.log(`ready:false reason:${error.message}`);
    process.exitCode = 2;
    return;
  }
  const { context, counts, tokens, tiers, ranking } = result;
  console.log(format === 'json'
    ? JSON.stringify({ ready: true, compacted: counts.concise > 0, ranking, budget, tokens, counts, tiers, context })
    : context);
}
