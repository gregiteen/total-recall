/** Read-only receipt-backed markers for effective general lessons.
 * The canonical selected rule remains the only instruction authority.
 */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ruleBody } from './context-policy.mjs';

const maxAgeMs = 24 * 60 * 60 * 1000;
const isRecent = (value, now) => {
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= now && now - at <= maxAgeMs;
};
const validSlug = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,127}$/.test(value);

export async function effectiveLessonAttention(rules, scopes, { now = Date.now(), readPlacement } = {}) {
  const roots = new Map();
  for (const scope of scopes ?? []) {
    if (['project', 'global'].includes(scope.layer) && scope.derivedDir) {
      const root = path.resolve(scope.derivedDir, '..');
      const prior = roots.get(scope.layer);
      if (prior !== undefined && prior !== root) roots.set(scope.layer, null);
      else roots.set(scope.layer, root);
    }
  }
  const markers = [];
  let unavailable = false;
  const seen = new Set();
  for (const node of rules) {
    const layer = node._layer || 'project';
    const brain = roots.get(layer);
    const sourceRef = node.source?.session_id;
    if (!brain || !validSlug(node.slug) || node.status !== 'active' || node.superseded_by ||
        !node.tags?.includes('lesson-review') || typeof sourceRef !== 'string' || !sourceRef ||
        !(isRecent(node.created, now) || isRecent(node.updated, now))) continue;
    const directive = ruleBody(node);
    if (!directive) continue;
    const id = createHash('sha256').update(JSON.stringify([sourceRef, directive])).digest('hex');
    const key = JSON.stringify([layer, id]);
    if (seen.has(key)) continue;
    seen.add(key);
    let receipt;
    try {
      const read = readPlacement ?? (await import('./lesson-placement.mjs')).readLessonPlacement;
      receipt = await read(brain, id);
    } catch { unavailable = true; continue; }
    if (receipt?.id !== id || !['saved', 'applied'].includes(receipt.status) ||
        receipt.placement?.kind !== 'general' || receipt.target?.slug !== node.slug ||
        typeof receipt.target?.brainDir !== 'string' || !path.isAbsolute(receipt.target.brainDir) ||
        path.resolve(receipt.target.brainDir) !== brain ||
        receipt.evidence?.sourceRef !== sourceRef || receipt.directive !== directive) continue;
    if (receipt.status === 'applied' &&
        (receipt.settled?.decision !== 'apply' || receipt.settled.verification?.ruleStatus !== 'active' ||
         receipt.settled.verification?.targetSlug !== node.slug)) continue;
    if (receipt.status === 'saved' && receipt.settled) continue;
    const at = receipt.status === 'applied' ? receipt.settled.at : node.created;
    if (!isRecent(at, now)) continue;
    markers.push({ layer, slug: node.slug, at: new Date(at).toISOString() });
  }
  markers.sort((a,b) => b.at.localeCompare(a.at) || a.layer.localeCompare(b.layer) || a.slug.localeCompare(b.slug));
  if (!markers.length && !unavailable) return [];
  const lines = markers.slice(0, 5).map(({layer,slug,at}) => `> Effective reviewed rule [${layer}:${slug}] — ${at}`);
  if (markers.length > 5) lines.push(`> ${markers.length - 5} more recent effective lesson rules are present in the required rule section.`);
  if (unavailable) lines.push('> Some recent lesson receipt evidence is unavailable; no implementation claim is made for those records.');
  return [{ id: 'attention:effective-lessons', attention: true, retain: true,
    text: ['## Recent effective lessons', 'Receipt-backed evidence only. The applicable canonical rules below remain the sole instruction authority.', ...lines].join('\n\n') }];
}
