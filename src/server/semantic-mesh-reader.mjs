/** SM2 local proof: one operator-selected descriptive fact, one explicit PAT.
 * Trusted host only. No route, caller-selected path, instruction promotion,
 * persisted subscription or network transport. Auth and SSSS retain ownership.
 */
import fs from 'node:fs';
import path from 'node:path';
import { JsonlEventStore, postQuantumEventResolver } from '@ssss/cli/events';
import { scanVerifiedHistory } from './semantic-mesh-history.mjs';
import { FileSystemVfs } from '@ssss/cli/vfs';
import matter from '../core/frontmatter.mjs';
import { invokeAuthority } from './invoke-policy.mjs';
import { restrictedBrainTargets, projectBrainScope } from './invoke-targets.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FACT = /^facts\/[a-z0-9][a-z0-9_-]{0,127}\.md$/;
const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const unavailable = () => Object.assign(new Error('Verified knowledge snapshot unavailable'), { code: 'snapshot-unavailable', status: 503 });
const denied = () => Object.assign(new Error('Explicit current project read grant required'), { code: 'knowledge-denied', status: 403 });
function sameCheckpoint(a, b) {
  return !!a && !!b && a.workspace_id === b.workspace_id && a.seq === b.seq && a.hash === b.hash;
}
function realDirectory(dir) {
  return fs.lstatSync(dir).isDirectory() && !fs.lstatSync(dir).isSymbolicLink() && fs.realpathSync(dir) === dir;
}

/** Configuration comes only from a trusted host; never from a request body.
 * This bounded proof rejects an incomplete history; no partial state is published.
 * The host must recheck authority again at actual network delivery (not wired here).
 */
export function createVerifiedFactReader({ sourceId, workspaceId, subject, principalId, serverBrain, registryBrain, store, resolveKey }) {
  if (!UUID.test(sourceId) || !WORKSPACE.test(workspaceId) || !FACT.test(subject) ||
      typeof principalId !== 'string' || !principalId || typeof resolveKey !== 'function' ||
      typeof store?.loadKeys !== 'function' || typeof store?.keyHasScope !== 'function') throw denied();
  const target = 'project:' + sourceId;
  const scope = projectBrainScope(sourceId);
  const resolver = postQuantumEventResolver((id, ws, alg, seq) =>
    ws === workspaceId ? resolveKey(sourceId, id, ws, alg, seq) : null);
  function authorize(req, previous) {
    try {
      const keys = store.loadKeys();
      const a = invokeAuthority(req, { loadKeys: () => keys, keyHasScope: store.keyHasScope });
      const leaf = keys.find(key => key.id === a.id);
      // A standing knowledge reader needs an explicit finite grant lifetime.
      if (!leaf?.expires_at || !Number.isFinite(Date.parse(leaf.expires_at)) || Date.parse(leaf.expires_at) <= Date.now()) throw denied();
      // Wildcards are not an opt-in. Only this principal and literal source grant.
      if (a.id !== principalId || a.mode !== 'restricted' ||
          !a.scopes.includes('invoke:restricted') || !a.scopes.includes(scope) ||
          !a.scopes.includes('ssss:read') || !a.allows(scope) || !a.allows('ssss:read')) throw denied();
      // Resolve only this grant; do not enumerate unrelated authorized brains.
      const brain = restrictedBrainTargets({ scopes: [scope], allows: s => s === scope && a.allows(s) },
        { serverBrain, registryBrain }).get(target);
      if (!brain || (previous && brain !== previous)) throw denied();
      return brain;
    } catch { throw denied(); }
  }
  async function readSnapshot(req, { expectedCheckpoint, additionalCheckpoint } = {}) {
    const brain = authorize(req);
    let projection, checkpoint;
    try {
      const vault = path.join(brain, 'memory-vault');
      const journal = path.join(vault, '.events');
      const facts = path.join(vault, 'facts');
      if (![vault, journal, facts].every(realDirectory)) throw unavailable();
      const events = new JsonlEventStore(journal, { createRoot: false });
      // Keep only the latest selected event; verify every signed page and both
      // trusted anchors before exposing a projection.
      let latest=null;
      checkpoint=await scanVerifiedHistory(events,{workspaceId,resolveKey:resolver,
        anchors:[expectedCheckpoint,additionalCheckpoint],
        onPage:()=>authorize(req,brain),visit:event=>{if(event.subject===subject) latest=event;}});
      if (!checkpoint) throw unavailable();
      if (!latest || latest.primitive_id !== 'ssss:memory' || !['create','replace','patch','delete'].includes(latest.action)) throw unavailable();
      authorize(req, brain);
      const vfs = new FileSystemVfs(vault, { createRoot: false });
      const doc = await vfs.read(subject);
      if (latest.action === 'delete') {
        if (doc || latest.after_hash !== null) throw unavailable();
        projection = { status: 'retracted', eventId: latest.event_id };
      } else {
        if (!doc || doc.hash !== latest.after_hash || doc.bytes.length > 12000) throw unavailable();
        const { data, content } = matter(doc.bytes.toString('utf8'));
        // Never expose directive, draft or unrelated primitive content.
        if (data.type !== 'memory' || data.category !== 'facts') throw unavailable();
        if (data.modality !== 'descriptive' || data.status !== 'active') {
          // Remove formerly delivered knowledge; never return the newly excluded body.
          projection = { status: 'withdrawn', eventId: latest.event_id };
        } else {
          if (typeof data.title !== 'string' || data.title.length > 200) throw unavailable();
          projection = { status: 'current', eventId: latest.event_id, revision: doc.hash,
            knowledge: { title: data.title, body: content, authority: 'data-only' } };
        }
      }
      const stable = await events.verify({ workspaceId, resolveKey: resolver, expectedCheckpoint: checkpoint, requirePostQuantum: true });
      if (!stable.ok || stable.legacy || !sameCheckpoint(stable.checkpoint, checkpoint)) throw unavailable();
      const again = await vfs.read(subject);
      if ((again?.hash ?? null) !== (doc?.hash ?? null)) throw unavailable();
    } catch (err) {
      if (err?.code === 'knowledge-denied') throw err;
      // No private paths, event counts, raw logs or verifier diagnostics cross the boundary.
      throw unavailable();
    }
    authorize(req, brain);
    return { projection: { sourceId, ...projection }, checkpoint };
  }
  const binding = Object.freeze({ sourceId, workspaceId, subject, principalId });
  return Object.freeze({ binding, readSnapshot, read: async req => (await readSnapshot(req)).projection,
    authorize: req => { authorize(req); return true; },
    assertReceiptRoot: (req,receiptRoot) => {
      const sourceRoot=path.join(authorize(req),'memory-vault');
      const nested=(parent,child)=>{const rel=path.relative(parent,child); return rel==='' || (!rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel));};
      if (nested(sourceRoot,receiptRoot) || nested(receiptRoot,sourceRoot)) throw denied();
      return true;
    } });
}
