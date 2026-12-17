/** Bounded projection scan over the SSSS native signed archive.
 * No partial projection is returned. The caller's visitor must be side-effect free.
 * Native export verifies each page and checks stable source state.
 */
import { exportEventBatch } from '@ssss/cli/events';

export function sameHistoryHead(a,b) {
  return a===null ? b===null : !!a && !!b && a.workspace_id===b.workspace_id && a.seq===b.seq && a.hash===b.hash;
}
const unavailable=()=>Object.assign(new Error('Verified history unavailable'),{status:503,code:'history-unavailable'});
export async function scanVerifiedHistory(store,{workspaceId,resolveKey,anchors=[],visit,onPage=()=>{}}) {
  if (typeof visit!=='function' || typeof onPage!=='function' || typeof resolveKey!=='function') throw unavailable();
  const pins=anchors.filter(a=>a!==null&&a!==undefined);
  const first=await store.verify({workspaceId,resolveKey,expectedCheckpoint:pins[0],requirePostQuantum:true});
  if (!first.ok || first.legacy) throw unavailable();
  const head=first.checkpoint;
  for (const expectedCheckpoint of pins.slice(1)) {
    const check=await store.verify({workspaceId,resolveKey,expectedCheckpoint,requirePostQuantum:true});
    if (!check.ok || check.legacy || !sameHistoryHead(check.checkpoint,head)) throw unavailable();
  }
  let after=null;
  while ((after?.seq??0)<(head?.seq??0)) {
    onPage();
    const limit=Math.min(256,head.seq-(after?.seq??0));
    const batch=await exportEventBatch(store,{workspaceId,after,limit,maxBytes:2*1024*1024,resolveKey});
    if (!batch.events.length || !batch.end || batch.end.seq!==(after?.seq??0)+batch.events.length ||
        batch.end.seq>head.seq || batch.more!==(batch.end.seq<head.seq)) throw unavailable();
    for (const event of batch.events) visit(event);
    after=batch.end;
  }
  if (!sameHistoryHead(after,head)) throw unavailable();
  const stable=await store.verify({workspaceId,resolveKey,expectedCheckpoint:head??undefined,requirePostQuantum:true});
  if (!stable.ok || stable.legacy || !sameHistoryHead(stable.checkpoint,head)) throw unavailable();
  onPage();
  return head;
}
