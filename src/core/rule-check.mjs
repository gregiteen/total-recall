import { ruleBody, ruleFingerprint } from './context-policy.mjs';
import { jaccard, stemToken, tokenize } from './duplicate-guard.mjs';

const QUALIFIER = /(?:^|\s)(?=(?:unless|except|only|if|when|during|before|after|until|within|outside|on|in|for)(?:\s|$))/;
const MODAL = /^(?:(?:you|(?:the )?agents?) )?(must never|must not|do not|don't|never|may not|cannot|should not|avoid|must|always|should|may|can)\b/;
const MODALS = {
  'must never': 'prohibition', 'must not': 'prohibition', 'do not': 'prohibition',
  "don't": 'prohibition', never: 'prohibition', 'may not': 'prohibition', cannot: 'prohibition',
  'should not': 'discouragement', avoid: 'discouragement',
  must: 'requirement', always: 'requirement', should: 'recommendation', may: 'permission', can: 'permission',
};
const NEGATIVE = new Set(['prohibition', 'discouragement']);
const ORDER = ['possible_contradiction', 'possible_narrow_exception', 'possible_equivalent', 'related'];

function analyze(text) {
  const normalized = text.toLowerCase().replace(/’/g, "'").replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  const front = normalized.match(/^(?:if|when|during|before|after|unless)\b[^,]+,\s*/)?.[0] || '';
  const main = normalized.slice(front.length);
  const at = main.search(QUALIFIER);
  const action = at === -1 ? main : main.slice(0, at).trimEnd().replace(/,$/, '');
  const condition = [front.replace(/,\s*$/, ''), at === -1 ? '' : main.slice(at).trim()].filter(Boolean).join(' ');
  const modal = MODALS[action.match(MODAL)?.[1]];
  const directive = action.replace(MODAL, '').trim();
  // Keep quantifiers, word order and literal identifiers in the action comparison.
  const actionKey = directive.split(' ').filter(word => !['a', 'an', 'the'].includes(word))
    .map(word => /^[a-z]+$/.test(word) ? stemToken(word) : word).join(' ');
  return { normalized, condition, modal, tokens: tokenize(directive), actionKey };
}

function narrower(a, b) {
  return a !== b && (!b || (a.startsWith(b + ' ') && a.slice(b.length + 1).search(QUALIFIER) === 0));
}

function compare(draft, existing) {
  const { condition: draftCondition, modal: draftModal } = draft;
  const { condition: existingCondition, modal: existingModal } = existing;
  const sameAction = draft.actionKey && draft.actionKey === existing.actionKey;
  const sameCondition = draftCondition === existingCondition;
  const opposite = draftModal && existingModal && NEGATIVE.has(draftModal) !== NEGATIVE.has(existingModal) &&
    !(draftModal === 'permission' && existingModal === 'discouragement') &&
    !(existingModal === 'permission' && draftModal === 'discouragement');
  const draftNarrower = narrower(draftCondition, existingCondition);
  const existingNarrower = narrower(existingCondition, draftCondition);
  const exceptionClause = /(?:^| )(?:except|unless|only)\b/.test(draftCondition + ' ' + existingCondition);

  if (sameAction && (draftNarrower || existingNarrower) && (opposite || exceptionClause)) {
    return ['possible_narrow_exception', draftNarrower ? 'Draft adds an explicit condition' : 'Existing rule adds an explicit condition'];
  }
  if (sameAction && sameCondition && opposite) {
    return ['possible_contradiction', 'Same action terms and condition with opposing directive wording'];
  }
  if (draft.normalized === existing.normalized || (sameAction && sameCondition && draftModal && draftModal === existingModal)) {
    return ['possible_equivalent', draft.normalized === existing.normalized ? 'Same normalized text' : 'Same action terms, condition and directive strength'];
  }
  if (sameAction || (draft.tokens.size >= 2 && existing.tokens.size >= 2 && jaccard(draft.tokens, existing.tokens) >= 0.65)) {
    return ['related', 'Action terms overlap. Compare the full wording, scope and modality.'];
  }
  return null;
}

/** Advisory comparison of a draft against rules already selected for this scope. */
export function checkRuleDraft(body, rules) {
  const draft = analyze(body);
  const matches = [];
  for (const rule of rules) {
    const text = ruleBody(rule);
    if (!text) continue;
    const existing = analyze(text);
    const result = compare(draft, existing);
    if (!result) continue;
    const [kind, reason] = result;
    const id = `${rule._layer || 'project'}:${rule.slug}`;
    matches.push({
      kind,
      reason,
      id,
      source_hash: ruleFingerprint(rule),
      excerpt: text.length > 320 ? text.slice(0, 320) + '…' : text,
      scope: { project: rule.project ?? null, tags: (rule.tags || []).filter(tag => tag.startsWith('context:')) },
      modality: rule.modality ?? null,
      protected: rule.priority === 'absolute' || rule.immutable === true,
    });
  }
  matches.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.id.localeCompare(b.id));
  return { method: 'local-text', scanned_rules: rules.length, total_matches: matches.length, matches: matches.slice(0, 10) };
}
