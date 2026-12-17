import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { effectiveLessonAttention } from './lesson-attention.mjs';

const now = Date.parse('2026-12-17T11:00:00Z');
const at = new Date(now - 60000).toISOString();
const brain = path.resolve('/repo/brain');
const scopes = [{layer:'project',derivedDir:path.join(brain,'memory-derived')}];
const node = {slug:'lesson-rule-example',category:'invariants',status:'active',tags:['lesson-review'],
  source:{session_id:'private-session'},body:'Private canonical directive.',created:at,updated:at};
const id = createHash('sha256').update(JSON.stringify([node.source.session_id,node.body])).digest('hex');
const receipt = {id,status:'saved',placement:{kind:'general'},target:{slug:node.slug,brainDir:brain},
  evidence:{sourceRef:node.source.session_id},directive:node.body};
const read = (rule = node, value = receipt, scope = scopes) => effectiveLessonAttention([rule],scope,{now,readPlacement:async()=>value});

describe('effective lesson attention',()=>{
  it('matches the exact current selected canonical rule, without exposing private evidence',async()=>{
    const reader = vi.fn(async()=>receipt);
    const result=await effectiveLessonAttention([node],scopes,{now,readPlacement:reader});
    expect(reader).toHaveBeenCalledWith(brain,id);
    expect(result[0]).toMatchObject({id:'attention:effective-lessons',attention:true,retain:true});
    expect(result[0].text).toContain('project:lesson-rule-example');
    expect(result[0].text).not.toContain(node.body);
    expect(result[0].text).not.toContain(node.source.session_id);
  });
  it.each(['draft','duplicate','pending','held','submitted','conflict','rejected','superseded','archived'])('excludes %s receipts',async status=>{
    expect(await read(node,{...receipt,status})).toEqual([]);
  });
  it('rejects mismatched identities, directive, scope, target, and skill placements',async()=>{
    for(const patch of [{id:'wrong'},{directive:'changed'},{target:{...receipt.target,brainDir:'/elsewhere'}},
      {target:{...receipt.target,slug:'other'}},{evidence:{sourceRef:'other'}},{placement:{kind:'skill'}}])
      expect(await read(node,{...receipt,...patch})).toEqual([]);
    expect(await read({...node,status:'draft'})).toEqual([]);
    expect(await read({...node,superseded_by:'other'})).toEqual([]);
    expect(await read({...node,_layer:'global'})).toEqual([]);
    expect(await read(node,receipt,[])).toEqual([]);
  });
  it('requires explicit verified active target for applied settlement',async()=>{
    expect(await read(node,{...receipt,status:'applied'})).toEqual([]);
    const settled={decision:'apply',at,verification:{ruleStatus:'active',targetSlug:node.slug}};
    expect((await read(node,{...receipt,status:'applied',settled}))[0].text).toContain(node.slug);
    expect(await read(node,{...receipt,status:'applied',settled:{...settled,verification:{ruleStatus:'draft',targetSlug:node.slug}}})).toEqual([]);
  });
  it('does not infer implementation from absent receipts, expired or future timestamps',async()=>{
    const missing=await effectiveLessonAttention([node],scopes,{now,readPlacement:async()=>{throw Error('private path');}});
    expect(missing[0].text).toContain('unavailable');
    expect(missing[0].text).not.toContain('private path');
    expect(missing[0].text).not.toContain(node.slug);
    expect(await read({...node,created:'2026-12-15T00:00:00Z'})).toEqual([]);
    expect(await read({...node,created:'2026-12-18T00:00:00Z'})).toEqual([]);
  });
});
