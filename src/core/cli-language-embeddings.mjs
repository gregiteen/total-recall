/** Loopback-only CLI vectors; no hosted fallback and no separate disk index. */
import crypto from 'node:crypto';
import {selectEmbeddingModel,listOllamaModels} from './ollama-embeddings.mjs';
const base='http://127.0.0.1:11434';
const dims=768;
const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
export const cliEmbeddingText=v=>v.verb+': '+(v.description||'')+' (usage: '+(v.usage||'')+')';
const norm=v=>Math.sqrt(v.reduce((s,x)=>s+x*x,0));
export function validCliVector(v){
 return Array.isArray(v)&&v.length===dims&&v.every(Number.isFinite)&&Number.isFinite(norm(v))&&norm(v)>0;
}
function validate(vectors,n){
 if(!Array.isArray(vectors)||vectors.length!==n||vectors.some(v=>!validCliVector(v)))throw Error('Invalid local vectors');
 return vectors;
}
export async function embedLocalCliBatch(texts,model){
 const res=await fetch(base+'/api/embed',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:texts}),signal:AbortSignal.timeout(30000),redirect:'error'});
 if(!res.ok)throw Error('Local embedding HTTP '+res.status);
 const {embeddings}=await res.json();
 return validate(embeddings,texts.length);
}
export async function resolveLocalCliModel(){
 const name=await selectEmbeddingModel(base,{dims});
 if(!name)throw Error('Local embedding model unavailable');
 const models=await listOllamaModels(base);
 const model=models?.find(v=>(v.name||v.model)===name);
 if(!model?.digest)throw Error('Local embedding model revision unavailable');
 return {name,revision:model.digest};
}
export function sameCliModel(a,b){
 return Boolean(a?.name&&a?.revision&&a.name===b?.name&&a.revision===b?.revision);
}
export const cliVectorIdentity=(model,verb)=>({provider:'ollama',name:model.name,revision:model.revision,textHash:digest(cliEmbeddingText(verb))});
export function matchesCliVector(row,verb,model){
 const identity=row?.embeddingIdentity;
 return Boolean(row&&row.id===verb.id&&identity?.provider==='ollama'&&sameCliModel(identity,model)&&identity.textHash===digest(cliEmbeddingText(verb))&&validCliVector(row.embedding));
}
/** Reuse only vectors stamped by the existing canonical index builder. */
export function createLocalCliDenseRanker({resolve=resolveLocalCliModel,embedBatch=embedLocalCliBatch,maxEntries=4096}={}){
 if(!Number.isSafeInteger(maxEntries)||maxEntries<1)throw Error('Invalid vector cache capacity');
 const cache=new Map();
 let queue=Promise.resolve();
 const serial=fn=>{
  const task=queue.then(fn);
  queue=task.catch(()=>{});
  return task;
 };
 const put=(key,value)=>{
  cache.delete(key);cache.set(key,value);
  while(cache.size>maxEntries)cache.delete(cache.keys().next().value);
 };
 const get=key=>{
  const value=cache.get(key);
  if(value){cache.delete(key);cache.set(key,value);}
  return value;
 };
 const unit=v=>{
  const n=norm(v);
  return Float32Array.from(v,x=>x/n);
 };
 return async function localDenseScores(query,verbs,{index=null}={}){
  return serial(async()=>{
   const model=await resolve();
   const {name,revision}=model;
   if(!name||!revision)throw Error('Local embedding identity unavailable');
   if(!verbs.length)return {scores:new Map(),model:name,revision,cacheHits:0,cacheMisses:0,indexHits:0};
   const docs=verbs.map(cliEmbeddingText);
   const keys=docs.map((doc,i)=>digest([name,revision,verbs[i].id,doc]));
   const indexed=new Map((Array.isArray(index?.verbs)?index.verbs:[]).map(v=>[v.id,v]));
   const staged=new Map();
   let indexHits=0;
   const snapshot=keys.map((key,i)=>{
    const prior=get(key);
    if(prior)return prior;
    const row=indexed.get(verbs[i].id);
    if(!matchesCliVector(row,verbs[i],model))return undefined;
    const value=unit(row.embedding);staged.set(key,value);indexHits++;return value;
   });
   const missing=new Map();
   for(let i=0;i<keys.length;i++)if(!snapshot[i]){
    const group=missing.get(keys[i])??{key:keys[i],doc:docs[i],positions:[]};
    group.positions.push(i);missing.set(keys[i],group);
   }
   const entries=[...missing.values()];
   for(let i=0;i<entries.length;i+=32){
    const batch=entries.slice(i,i+32);
    const vectors=validate(await embedBatch(batch.map(e=>e.doc),name),batch.length);
    if(!sameCliModel(model,await resolve()))throw Error('Embedding model changed during catalog build');
    for(let j=0;j<batch.length;j++){
     const v=unit(vectors[j]);
     staged.set(batch[j].key,v);
     for(const position of batch[j].positions)snapshot[position]=v;
    }
   }
   const q=unit(validate(await embedBatch([query],name),1)[0]);
   if(!sameCliModel(model,await resolve()))throw Error('Embedding model changed during query');
   // Publish only a fully checked request. A failed or changed revision cannot
   // poison the next request's cache. The provider is checked at batch boundaries.
   for(const [key,value] of staged)put(key,value);
   const scores=new Map(verbs.map((v,j)=>{
    let dot=0;for(let k=0;k<dims;k++)dot+=snapshot[j][k]*q[k];
    return [v.id,Math.min(1,Math.max(0,dot))];
   }));
   return {scores,model:name,revision,cacheHits:keys.length-entries.reduce((s,e)=>s+e.positions.length,0),cacheMisses:entries.length,indexHits};
  });
 };
}
export const localCliDenseScores=createLocalCliDenseRanker();
