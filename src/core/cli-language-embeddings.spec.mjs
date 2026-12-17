import {describe,it,expect} from 'vitest';
import {createLocalCliDenseRanker} from './cli-language-embeddings.mjs';
const a={id:'a',verb:'total-recall a',description:'first',usage:'a'};
const b={id:'b',verb:'total-recall b',description:'second',usage:'b'};
const vec=(n=0)=>Array.from({length:768},(_,i)=>i===n?1:0);
function fixture(options={}){
 let revision='r1',fail=false,active=0,peak=0;
 const calls=[];
 const rank=createLocalCliDenseRanker({
  resolve:async()=>({name:'fixture',revision}),
  embedBatch:async texts=>{
   active++;peak=Math.max(peak,active);calls.push([...texts]);
   try{await Promise.resolve();if(fail){fail=false;throw Error('fixture failure');}
    return texts.map(t=>vec(t.includes('second')?1:0));
   }finally{active--;}
  },...options
 });
 return {rank,calls,changeRevision:()=>revision='r2',failNext:()=>fail=true,peak:()=>peak};
}
describe('local CLI content cache',()=>{
 it('builds once under concurrent requests and preserves candidate order',async()=>{
  const f=fixture();
  const [one,two]=await Promise.all([f.rank('first',[a,b]),f.rank('second',[b,a])]);
  expect(one.cacheMisses).toBe(2);expect(two.cacheMisses).toBe(0);
  expect(two.cacheHits).toBe(2);expect(one.scores.get('a')).toBe(1);
  expect(two.scores.get('b')).toBe(1);expect(two.scores.get('a')).toBe(0);
  expect(f.calls).toHaveLength(3);expect(f.peak()).toBe(1);
 });
 it('re-embeds only the altered declaration',async()=>{
  const f=fixture();await f.rank('first',[a,b]);
  const result=await f.rank('second',[a,{...b,description:'second changed'}]);
  expect(result.cacheHits).toBe(1);expect(result.cacheMisses).toBe(1);
  expect(f.calls[2]).toHaveLength(1);expect(f.calls[2][0]).toContain('changed');
 });
 it('does not reuse vectors across a model revision',async()=>{
  const f=fixture();await f.rank('first',[a,b]);f.changeRevision();
  const result=await f.rank('first',[a,b]);
  expect(result.revision).toBe('r2');expect(result.cacheMisses).toBe(2);
 });
 it('recovers after a failed batch without poisoning the queue',async()=>{
  const f=fixture();f.failNext();await expect(f.rank('first',[a,b])).rejects.toThrow('fixture failure');
  expect((await f.rank('first',[a,b])).cacheMisses).toBe(2);
 });
 it('bounds cache entries and preserves a snapshot larger than the cache',async()=>{
  const f=fixture({maxEntries:1});const result=await f.rank('first',[a,b]);
  expect(result.scores.get('a')).toBe(1);
  expect((await f.rank('second',[b])).cacheHits).toBe(1);
  expect((await f.rank('first',[a])).cacheMisses).toBe(1);
 });
 it('does not cache a partial request when its model changes mid-build',async()=>{
  let revision='r1',changed=false;
  const rank=createLocalCliDenseRanker({
   resolve:async()=>({name:'fixture',revision}),
   embedBatch:async texts=>{if(!changed){changed=true;revision='r2';}return texts.map(()=>vec());}
  });
  await expect(rank('first',[a,b])).rejects.toThrow('model changed');
  revision='r1';
  expect((await rank('first',[a,b])).cacheMisses).toBe(2);
 });
 it('does not reuse an unstamped or wrong-revision persistent vector',async()=>{
  const f=fixture();
  const index={verbs:[{...a,embedding:vec()},{...b,embedding:vec(1),embeddingIdentity:{provider:'ollama',name:'fixture',revision:'old',textHash:'bad'}}]};
  expect(await f.rank('first',[a,b],{index})).toMatchObject({indexHits:0,cacheMisses:2});
 });
 it('rejects invalid vector shape',async()=>{
  const rank=createLocalCliDenseRanker({resolve:async()=>({name:'fixture',revision:'r1'}),embedBatch:async()=>[[1,2]]});
  await expect(rank('first',[a])).rejects.toThrow('Invalid local vectors');
 });
});
