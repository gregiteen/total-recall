/**
 * Matched-vector comparison of existing Core retrieval versus experimental CLI
 * language ranking, with fresh confirmation cases and a separate rejection gate.
 * No command invocation, no hosted inference, no persistent production index writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {harvestAllCliVerbs,queryCliSemanticIndex} from '../src/core/cli-semantic-index.mjs';
import {createCliLexicalRanker} from '../src/core/cli-lexical-ranking.mjs';
import {selectEmbeddingModel} from '../src/core/ollama-embeddings.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const [priorPath,outputPath]=process.argv.slice(2);
if(!priorPath||!outputPath)throw Error('Supply prior receipt and output path');
const previous=JSON.parse(fs.readFileSync(priorPath,'utf8'));
const old=previous.rows.baseline.map(({id,intent,labels})=>({id,split:'development',intent,labels}));
const fresh=[
 ['how many gigabytes are free on the Mac internal SSD','storage inventory','system-monitor capacity','system-monitor status'],
 ['list attached external disks and their mount points','storage mounts'],
 ['show the machines that are offline on my mesh','mesh nodes','mesh status','system-monitor nodes'],
 ['which programs are consuming the most physical memory','system-monitor processes'],
 ['report the history of disk pressure','system-monitor history'],
 ['show the existing versions of node installed here','system-monitor runtimes'],
 ['show the password-free wireless access points nearby','wifi scan'],
 ['inspect the currently connected wireless radio and channel','wifi status'],
 ['list the networks this computer remembers','wifi preferred'],
 ['show previous delivery status for my SMS','text get'],
 ['read archived texting threads','text threads'],
 ['stop a text message that is scheduled for later','text cancel'],
 ['what is the address corresponding to these latitude longitude coordinates','maps reverse'],
 ['turn this postal address into geographic coordinates','maps geocode'],
 ['calculate a driving journey between two addresses','maps route'],
 ['look for nearby grocery businesses on the map','maps places'],
 ['what did the last repository quality check report','code-quality report','code-quality gate-status'],
 ['list registered repositories lacking quality checks','code-quality coverage'],
 ['validate a plugin manifest and its referenced files','code-quality plugin-check'],
 ['show the state of all projects in this repository','project-manager status'],
 ['preview the work that is eligible to be done next','project-manager plan'],
 ['is the SSSS engine installation healthy','ssss status'],
 ['run the reference SSSS compliance tests','ssss conformance'],
 ['check an SSSS document for validity','ssss validate','lint'],
 ['show the installed security modules and their crypto status','security status'],
 ['inspect my host network listeners','security network'],
 ['check the HTTPS headers of a website','security site-audit','security probe'],
 ['which skill packages have changed since their audit','skill-manager audit'],
 ['list the custom commands in this workspace','composable-cli list'],
 ['show the source code of an existing custom command','composable-cli read','composable-cli show'],
 ['list all available plugin command declarations','composable-cli library'],
 ['show me the revision history of a composed command','composable-cli history'],
 ['show me the latest posted general ledger trial balance','accounting trial-balance'],
 ['check if a proposed journal balances without posting','accounting journal-preview'],
 ['give me the history of posted ledger entries','accounting journal-history'],
 ['search memory for something I told you yesterday','recall','search'],
 ['save a fact into my brain','remember'],
 ['recompile the memory instructions','compile','rebuild'],
 ['check whether recent backup automations succeeded','storage backup-health'],
 ['total-recall wifi preferred','wifi preferred'],
 ['total-recall code-quality coverage','code-quality coverage'],
 ['total-recall accounting trial-balance','accounting trial-balance'],
 ['turn the oven on to bake at 350 degrees'],
 ['transfer my photograph into a physical picture frame'],
 ['raise the temperature in my bedroom thermostat'],
 ['have the car wash itself'],
 ['do not delete any files'],
 ["don't send the email"],
 ['never cancel my scheduled message'],
 ['do not create a new account'],
 ['do whatever you think is best'],
 ['fix it'],
 ['make it happen'],
 ['do the usual'],
 ['feed my cat automatically'],
 ['unlock the front door'],
 ['fold my laundry'],
 ['open the curtains in the kitchen'],
 ['make the coffee machine brew espresso'],
 ['change the channel on my television'],
 ['launch a rocket into orbit'],
].map(([intent,...labels],i)=>({id:'fresh-'+(i+1),split:'fresh',intent,labels:labels.map(x=>'total-recall '+x)}));

const sha=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const verbs=harvestAllCliVerbs({projectRoot:root}).filter(v=>['core','cli','composed'].includes(v.kind)&&v.callable===true);
const universe=new Set(verbs.map(v=>v.verb));
const cases=[...old,...fresh];
const missing=cases.filter(c=>c.labels.length&&!c.labels.some(x=>universe.has(x)));
const valid=cases.filter(c=>!missing.includes(c));
const base='http://127.0.0.1:11434';
const model=await selectEmbeddingModel(base,{dims:768});
if(!model)throw Error('No existing loopback embedding model');
const embed=async texts=>{
 const res=await fetch(base+'/api/embed',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({model,input:texts}),signal:AbortSignal.timeout(60000),redirect:'error'});
 if(!res.ok)throw Error('Embedding HTTP '+res.status);
 const {embeddings}=await res.json();
 if(!Array.isArray(embeddings)||embeddings.length!==texts.length||embeddings.some(v=>!Array.isArray(v)||v.length!==768||v.some(x=>!Number.isFinite(x))||!v.some(x=>x!==0)))throw Error('Invalid embedding vectors');
 return embeddings;
};
const docs=verbs.map(v=>v.verb+': '+v.description+' (usage: '+v.usage+')');
const vectors=[],queries=[];
let t=performance.now();
for(let i=0;i<docs.length;i+=32)vectors.push(...await embed(docs.slice(i,i+32)));
const coldIndexMs=performance.now()-t;
t=performance.now();
for(let i=0;i<valid.length;i+=16)queries.push(...await embed(valid.slice(i,i+16).map(c=>c.intent.trim().toLowerCase())));
const queryBatchMs=performance.now()-t;
const withVectors=verbs.map((v,i)=>({...v,embedding:vectors[i]}));
const nonIndex=path.join(root,'scripts','benchmark-cli-matched-nonexistent-index');
if(fs.existsSync(nonIndex))throw Error('Expected nonexistent index');
const norm=v=>Math.hypot(...v);
const norms=vectors.map(norm);
const lexRank=createCliLexicalRanker(verbs,'intent-fusion');
const names=['existing-65','lexical','dense','hybrid-25','hybrid-50','hybrid-75','hybrid-50-exact'];
const rows=Object.fromEntries(names.map(n=>[n,[]]));
const order=(a,b)=>b.score-a.score||a.id.localeCompare(b.id);
const negated=q=>/^(?:please\s+)?(?:do not|don't|don’t|never|must not)\b/i.test(q.trim());
for(let i=0;i<valid.length;i++){
 const c=valid[i],q=queries[i],qn=norm(q);
 t=performance.now();
 const existing=await queryCliSemanticIndex(c.intent,{projectRoot:root,derivedDir:nonIndex,harvest:()=>withVectors,queryEmbedding:q,limit:20,minScore:0,actionableOnly:true,embed:()=>{throw Error('Unexpected provider call')}});
 rows['existing-65'].push({...c,rankMs:performance.now()-t,hits:existing.map(({id,verb,score})=>({id,verb,score}))});
 t=performance.now();
 const lex=lexRank(c.intent),lm=new Map(lex.map(h=>[h.id,h]));
 const lexicalMs=performance.now()-t;
 t=performance.now();
 const dense=verbs.map((v,j)=>({id:v.id,verb:v.verb,score:Math.max(0,vectors[j].reduce((s,x,k)=>s+x*q[k],0)/(norms[j]*qn))}));
 const denseMs=performance.now()-t;
 for(const variant of names.slice(1)){
   t=performance.now();
   const hits=dense.map(h=>{
    const l=lm.get(h.id),w=variant==='hybrid-50-exact'?.5:Number(variant.slice(7))/100;
    const score=variant==='dense'?h.score:variant==='lexical'?(l?.score??0):variant==='hybrid-50-exact'&&l?.exact?2:w*h.score+(1-w)*(l?.score??0);
    return {...h,score};
   }).sort(order).slice(0,20);
   rows[variant].push({...c,rankMs:performance.now()-t+(variant==='dense'?denseMs:variant==='lexical'?lexicalMs:denseMs+lexicalMs),hits});
 }
}
const percentile=(a,p)=>[...a].sort((x,y)=>x-y)[Math.max(0,Math.ceil(a.length*p)-1)]??null;
const rankOf=r=>r.hits.findIndex(h=>r.labels.includes(h.verb))+1;
const rate=(n,d)=>d?n/d:null;
function evaluate(rr,threshold=0,margin=0,guard=false){
 const pos=rr.filter(r=>r.labels.length),neg=rr.filter(r=>!r.labels.length);
 const accepts=r=>r.hits.length>0&&(!guard||!negated(r.intent))&&r.hits[0].score>=threshold&&r.hits[0].score-(r.hits[1]?.score??0)>=margin;
 const accepted=rr.filter(accepts);
 const correct=pos.filter(r=>accepts(r)&&rankOf(r)===1).length;
 return {n:rr.length,positive:pos.length,negative:neg.length,top1:rate(pos.filter(r=>rankOf(r)===1).length,pos.length),top5:rate(pos.filter(r=>rankOf(r)>0&&rankOf(r)<=5).length,pos.length),top10:rate(pos.filter(r=>rankOf(r)>0&&rankOf(r)<=10).length,pos.length),top20:rate(pos.filter(r=>rankOf(r)>0).length,pos.length),mrr20:rate(pos.reduce((s,r)=>s+(rankOf(r)?1/rankOf(r):0),0),pos.length),correctAccept:rate(correct,pos.length),acceptedPrecision:rate(correct,accepted.length),falseAccept:rate(neg.filter(accepts).length,neg.length),acceptCount:accepted.length,p95RankMs:percentile(rr.map(r=>r.rankMs),.95)};
}
const results={};
for(const [name,rr] of Object.entries(rows)){
 const dev=rr.filter(r=>r.split==='development'),test=rr.filter(r=>r.split==='fresh');
 const options=[];
 for(let i=0;i<=40;i++)for(const margin of [0,.01,.02,.03,.05,.075,.1,.15]){
  const threshold=i/40,summary=evaluate(dev,threshold,margin,true);
  options.push({threshold,margin,...summary});
 }
 // Tune only on the old 96 cases; favor low unsupported acceptance over coverage.
 const chosen=options.sort((a,b)=>(b.correctAccept-2*b.falseAccept)-(a.correctAccept-2*a.falseAccept)||a.falseAccept-b.falseAccept||b.acceptedPrecision-a.acceptedPrecision||b.threshold-a.threshold)[0];
 const adapt=r=>r.hits[0]?.score-r.hits[1]?.score>=chosen.margin+0.02?5:15;
 const positive=test.filter(r=>r.labels.length);
 const adaptive={recall:rate(positive.filter(r=>rankOf(r)>0&&rankOf(r)<=adapt(r)).length,positive.length),meanK:rate(positive.reduce((s,r)=>s+adapt(r),0),positive.length)};
 results[name]={development:evaluate(dev),fresh:evaluate(test),gate:{threshold:chosen.threshold,margin:chosen.margin,development:chosen,fresh:evaluate(test,chosen.threshold,chosen.margin,true)},adaptive};
}
const selected=Object.keys(results).sort((a,b)=>results[b].development.mrr20-results[a].development.mrr20)[0];
const report={schemaVersion:1,recordedAt:new Date().toISOString(),model,catalogCount:verbs.length,catalogHash:sha(verbs.map(v=>[v.id,v.hash])),corpusHash:sha(cases),missing,selected,coldIndexMs,queryBatchMs,results,rows};
fs.writeFileSync(outputPath,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
console.log(JSON.stringify({model,catalogCount:verbs.length,catalogHash:report.catalogHash,missing,selected,coldIndexMs,queryBatchMs,results},null,2));
