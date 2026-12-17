/** Offline/loopback-only dense retrieval experiment; does not invoke capabilities. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {harvestAllCliVerbs,queryCliSemanticIndex} from '../src/core/cli-semantic-index.mjs';
import {createCliLexicalRanker} from '../src/core/cli-lexical-ranking.mjs';
import {selectEmbeddingModel} from '../src/core/ollama-embeddings.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const prior=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const cases=prior.rows.baseline.map(({id,split,intent,labels})=>({id,split,intent,labels}));
const verbs=harvestAllCliVerbs({projectRoot:root}).filter(v=>['core','cli','composed'].includes(v.kind)&&v.callable!==false);
const base='http://127.0.0.1:11434';
const model=await selectEmbeddingModel(base,{dims:768});
if(!model) throw Error('No local embedding model');
const embed=async texts=>{
 const res=await fetch(base+'/api/embed',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:texts}),signal:AbortSignal.timeout(60000),redirect:'error'});
 if(!res.ok) throw Error('Local embedding failed: '+res.status);
 const {embeddings}=await res.json();
 if(embeddings.length!==texts.length||embeddings.some(v=>v.length!==768||v.some(x=>!Number.isFinite(x))))throw Error('Invalid embedding batch');
 return embeddings;
};
const docs=verbs.map(v=>v.verb+': '+v.description+' (usage: '+v.usage+')');
const vectors=[];
const t=performance.now();
for(let i=0;i<docs.length;i+=32) vectors.push(...await embed(docs.slice(i,i+32)));
const queries=[];
for(let i=0;i<cases.length;i+=16) queries.push(...await embed(cases.slice(i,i+16).map(c=>c.intent)));
const embeddingMs=performance.now()-t;
const rank=createCliLexicalRanker(verbs,'intent-fusion');
const variants=['dense','hybrid-25','hybrid-50','hybrid-75','rrf-dense','lexical'];
const rows=Object.fromEntries(variants.map(v=>[v,[]]));
const norm=v=>Math.sqrt(v.reduce((s,x)=>s+x*x,0));
const norms=vectors.map(norm);
for(let i=0;i<cases.length;i++){
 const c=cases[i],q=queries[i],qn=norm(q);
 const lex=rank(c.intent),lm=new Map(lex.map((h,j)=>[h.id,{score:h.score,rank:j+1}]));
 const dense=verbs.map((v,j)=>({id:v.id,verb:v.verb,score:Math.max(0,vectors[j].reduce((s,x,k)=>s+x*q[k],0)/(norms[j]*qn))})).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
 const dm=new Map(dense.map((v,j)=>[v.id,j+1]));
 for(const variant of variants){
  const hits=dense.map(h=>{
   const l=lm.get(h.id),w=Number(variant.slice(7))/100;
   const score=variant==='dense'?h.score:variant==='lexical'?(l?.score??0):variant==='rrf-dense'?1/(30+dm.get(h.id))+(l?1/(30+l.rank):0):w*h.score+(1-w)*(l?.score??0);
   return {...h,score};
  }).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id)).slice(0,10);
  rows[variant].push({...c,hits});
 }
}
const scores=Object.fromEntries(Object.entries(rows).map(([name,rr])=>[name,Object.fromEntries(['development','confirmation'].map(split=>{
 const pos=rr.filter(r=>r.labels.length&&(split==='confirmation'?r.split===split:r.split!== 'confirmation'));
 const ranks=pos.map(r=>r.hits.findIndex(h=>r.labels.includes(h.verb))+1);
 return [split,{n:pos.length,top1:ranks.filter(x=>x===1).length/pos.length,top5:ranks.filter(x=>x>0&&x<=5).length/pos.length,mrr:ranks.reduce((s,x)=>s+(x?1/x:0),0)/pos.length}];
}))]));
const result={model,endpoint:base,catalogCount:verbs.length,queryCount:cases.length,embeddingMs,scores,rows};
fs.writeFileSync(process.argv[3],JSON.stringify(result,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify({model,catalogCount:verbs.length,queryCount:cases.length,embeddingMs,scores},null,2));
