/**
 * CLI language benchmark: frozen real catalog, hand-authored gold labels,
 * independent development and holdout splits, bounded parallel workers.
 * Run with Node. Discovery only; no command execution or provider requests.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createCliLexicalRanker } from '../src/core/cli-lexical-ranking.mjs';

const variants=['whole-token','bm25','bm25-stem','expanded','char-fusion','rrf','owner-examples','intent-fusion','intent-guarded'];
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const cases=[
  // Development labels authored independently of candidate rankings.
  ['dev','how much room is left on my drives','storage inventory','system-monitor capacity'],
  ['dev','look up old notes about our launch','recall','search'],
  ['dev','make a note that the meeting moved','remember'],
  ['dev','what is my machine using for RAM','system-monitor processes','system-monitor status'],
  ['dev','which computers on the network are reachable','mesh nodes','system-monitor nodes'],
  ['dev','find an email from the airline','google-accounts gmail-search'],
  ['dev','find a file in my online drive','google-accounts drive-list'],
  ['dev','find songs in my music collection','music-generator library'],
  ['dev','make a new song from my lyrics','music-generator generate'],
  ['dev','show me how much my AI providers cost','ai-models models','ai-models usage','ai-models analytics'],
  ['dev','how many speech credits are left','ai-models elevenlabs-quota'],
  ['dev','what project work is still blocked','project-manager plan','project-manager status'],
  ['dev','did the latest software quality checks pass','code-quality report','code-quality gate-status'],
  ['dev','search the wiki for deployment evidence','openwiki search','openwiki context'],
  ['dev','preview a way to free up space safely','storage cleanup-plan'],
  ['dev','what wireless networks are nearby','wifi scan'],
  ['dev','find a coffee shop','maps places'],
  ['dev','how long would the drive take between two places','maps route'],
  ['dev','show me past text conversations','text threads','text history','phone message'],
  ['dev','send a text to a friend','text send','phone message'],
  ['dev','read a list of scheduled automations','automations list'],
  ['dev','show changes in this repository','git diff'],
  ['dev','list the commands I have composed','composable-cli list'],
  ['dev','turn the porch lights blue'],
  ['dev','what am I doing tomorrow'],
  ['dev','play music in the living room'],
  ['dev','teleport a bicycle to Mars'],
  ['dev','do the thing'],
  // Holdout: different phrasings/capabilities; never used to select or tune.
  ['holdout','how much available disk space is there across the fleet','storage inventory','system-monitor capacity','system-monitor fleet'],
  ['holdout','is my last backup healthy','storage backup-health'],
  ['holdout','which applications are eating memory','system-monitor processes'],
  ['holdout','show CPU and memory measurements for every connected host','system-monitor fleet','system-monitor capacity'],
  ['holdout','tell me about remembered project facts','recall','search'],
  ['holdout','delete that saved memory','forget'],
  ['holdout','rebuild the brain instruction files','compile','rebuild'],
  ['holdout','list my saved playlists','music-generator playlists'],
  ['holdout','separate a song into instrument tracks','music-generator stems','music-generator import'],
  ['holdout','what is my remaining FAL balance','ai-models fal-balance','ai-models usage'],
  ['holdout','find the original documentation about the architecture','openwiki search','openwiki context'],
  ['holdout','read this document from Google Drive','google-accounts drive-read'],
  ['holdout','how full is my Google Drive','google-accounts drive-quota'],
  ['holdout','open the latest git patch','git diff'],
  ['holdout','which project is ready for the next step','project-manager plan','project-manager status'],
  ['holdout','validate the structure of an SSSS document','ssss validate','lint'],
  ['holdout','what WiFi network am I connected to','wifi status'],
  ['holdout','locate a street address on a map','maps geocode'],
  ['holdout','what is the street address at these coordinates','maps reverse'],
  ['holdout','did that SMS arrive','text get'],
  ['holdout','place a phone call','phone call'],
  ['holdout','check my posted trial balance','accounting trial-balance'],
  ['holdout','preview a balanced accounting entry','accounting journal-preview'],
  ['holdout','show which plugins are installed','plugin','plugins','composable-cli library'],
  ['holdout','change the temperature in my bedroom'],
  ['holdout','book a haircut for tomorrow afternoon'],
  ['holdout','play the next track on the kitchen speaker'],
  ['holdout','tell the dishwasher to start'],
  ['holdout','just handle it'],
  ['holdout','make my car fly'],
  // Round two: new independent confirmation cases, not used for tuning.
  ['confirmation','which external drives are mounted right now','storage mounts','storage inventory'],
  ['confirmation','are the file backup jobs succeeding','storage backup-health'],
  ['confirmation','what program is chewing up all the RAM','system-monitor processes'],
  ['confirmation','protect this checkout from dependency cleanup','system-monitor keep'],
  ['confirmation','how much space is left on the hard disk','storage inventory','system-monitor capacity','system-monitor status'],
  ['confirmation','what branch is this checkout on','git audit'],
  ['confirmation','which files did I modify before committing','git diff','git audit'],
  ['confirmation','show the most recent test gate result','code-quality report','code-quality gate-status'],
  ['confirmation','which registered repositories have no gates','code-quality coverage'],
  ['confirmation','show all devices on my private mesh','mesh nodes','mesh status','system-monitor nodes'],
  ['confirmation','check if my website has security headers','security site-audit','security probe'],
  ['confirmation','how much have I spent on artificial intelligence','ai-models usage','ai-models analytics'],
  ['confirmation','list prices for available inference models','ai-models models'],
  ['confirmation','what tracks have I made in my Suno library','music-generator library'],
  ['confirmation','turn these lyrics into a finished song','music-generator generate'],
  ['confirmation','can you see any nearby wifi access points','wifi scan'],
  ['confirmation','wifi statuz','wifi status'],
  ['confirmation','find unread Gmail messages','google-accounts gmail-search'],
  ['confirmation','forward this email to another address','google-accounts gmail-forward'],
  ['confirmation','has my message been delivered','text get'],
  ['confirmation','cancel a scheduled SMS','text cancel','phone message'],
  ['confirmation','take these coordinates and find the address','maps reverse'],
  ['confirmation','find the wiki evidence for an engineering task','openwiki context','openwiki search'],
  ['confirmation','find a business near a location','maps places'],
  ['confirmation','preview a journal entry without posting','accounting journal-preview'],
  ['confirmation','check the status of the auth system','auth status'],
  ['confirmation','what automations have been running','automations activity','automations list','automations status'],
  ['confirmation','recall the notes I saved earlier','recall','search'],
  ['confirmation','total-recall storage inventory','storage inventory'],
  ['confirmation','total-recall forget','forget'],
  ['confirmation','increase the volume on the kitchen speaker'],
  ['confirmation','turn off the bedroom light'],
  ['confirmation','what meetings do I have this weekend'],
  ['confirmation','make a restaurant reservation for two'],
  ['confirmation','put the groceries away'],
  ['confirmation','I want you to just do it'],
  ['confirmation','do not send that text'],
  ['confirmation','launch my spaceship'],
].map(([split,intent,...labels],i)=>({id:'q'+(i+1),split,intent,labels:labels.map(x=>'total-recall '+x)}));

const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
function result(c,hits,ms){return {...c,ms,hits:hits.slice(0,10).map(h=>({id:h.id,verb:h.verb,score:h.score}))};}
function evaluate(verbs,variant,tests){
 const rank=createCliLexicalRanker(verbs,variant);
 return tests.map(c=>{const start=performance.now();const hits=rank(c.intent);return result(c,hits,performance.now()-start);});
}
if(!isMainThread){parentPort.postMessage(evaluate(workerData.verbs,workerData.variant,workerData.cases));}
else {
 const {harvestAllCliVerbs,queryCliSemanticIndex}=await import('../src/core/cli-semantic-index.mjs');
 const catalog=harvestAllCliVerbs({projectRoot:root}).filter(v=>['core','cli','composed'].includes(v.kind)&&v.callable!==false);
 if(catalog.length<100)throw new Error('Actual CLI catalog unavailable');
 const universe=new Set(catalog.map(v=>v.verb));
 const missing=cases.filter(c=>c.labels.length&&!c.labels.some(v=>universe.has(v)));
 const valid=cases.filter(c=>!missing.includes(c));
 const snapshot=catalog.map(v=>({id:v.id,name:v.name,verb:v.verb,description:v.description,effect:v.effect,args:Array.isArray(v.args)?v.args.map(a=>({name:a.name,label:a.label,description:a.description})):null,declaration:{intent_examples:v.declaration?.intent_examples,intentExamples:v.declaration?.intentExamples,aliases:v.declaration?.aliases,examples:v.declaration?.examples},intentExamples:v.intentExamples}));
 const runWorker=variant=>new Promise((resolve,reject)=>{
   const w=new Worker(new URL(import.meta.url),{workerData:{variant,verbs:snapshot,cases:valid}});
   w.once('message',rows=>resolve([variant,rows]));w.once('error',reject);w.once('exit',code=>{if(code)reject(Error('worker exited '+code));});
 });
 const all={baseline:[]};
 for(const c of valid){
   const start=performance.now();
   const hits=await queryCliSemanticIndex(c.intent,{projectRoot:root,harvest:()=>catalog,queryEmbedding:null,limit:10,minScore:0,actionableOnly:true});
   all.baseline.push(result(c,hits.filter(x=>x.score>0),performance.now()-start));
 }
 for(let i=0;i<variants.length;i+=3)for(const [name,rows] of await Promise.all(variants.slice(i,i+3).map(runWorker)))all[name]=rows;
 const ratio=(a,b)=>b?a/b:null;
 const rankOf=r=>r.hits.findIndex(h=>r.labels.includes(h.verb))+1;
 const p95=xs=>[...xs].sort((a,b)=>a-b)[Math.ceil(xs.length*.95)-1]||0;
 const summary=(rows,threshold)=>{
   const pos=rows.filter(r=>r.labels.length),neg=rows.filter(r=>!r.labels.length);
   const accept=r=>(r.hits[0]?.score??0)>=threshold;
   return {n:rows.length,positive:pos.length,unavailable:neg.length,
    recall1:ratio(pos.filter(r=>rankOf(r)===1).length,pos.length),
    recall5:ratio(pos.filter(r=>rankOf(r)>0&&rankOf(r)<=5).length,pos.length),
    mrr:ratio(pos.reduce((s,r)=>s+(rankOf(r)?1/rankOf(r):0),0),pos.length),
    correctAccepted:ratio(pos.filter(r=>accept(r)&&rankOf(r)===1).length,pos.length),
    falseAccept:ratio(neg.filter(accept).length,neg.length),
    p95Ms:p95(rows.map(r=>r.ms)),threshold};
 };
 const tune=rows=>{
   const dev=rows.filter(r=>r.split!=='confirmation');
   const scores=Array.from({length:41},(_,i)=>.025*i).slice(1).map(t=>summary(dev,t));
   return scores.sort((a,b)=>((b.correctAccepted+(1-b.falseAccept))-(a.correctAccepted+(1-a.falseAccept)))||b.threshold-a.threshold)[0].threshold;
 };
 const scores=Object.fromEntries(Object.entries(all).map(([name,rows])=>{const threshold=tune(rows);return [name,{dev:summary(rows.filter(r=>r.split==='dev'),threshold),holdout:summary(rows.filter(r=>r.split==='holdout'),threshold),development2:summary(rows.filter(r=>r.split!=='confirmation'),threshold),confirmation:summary(rows.filter(r=>r.split==='confirmation'),threshold)}];}));
 // Select on development only. Holdout is a one-time confirmation.
 const objective=s=>s.development2.mrr-.25*s.development2.falseAccept;
 const selected=Object.keys(scores).sort((a,b)=>objective(scores[b])-objective(scores[a])||scores[b].development2.recall5-scores[a].development2.recall5||a.localeCompare(b))[0];
 const report={schemaVersion:1,recordedAt:new Date().toISOString(),catalogCount:catalog.length,catalogHash:sha(snapshot),corpusHash:sha(cases),rankingHash:sha(fs.readFileSync(path.join(root,'src/core/cli-lexical-ranking.mjs'),'utf8')),baselineHash:sha(fs.readFileSync(path.join(root,'src/core/cli-semantic-index.mjs'),'utf8')),mode:'lexical; frozen callable CLI declarations; no embedding or provider calls; candidate workers max 3',missing:missing.map(c=>({id:c.id,intent:c.intent,labels:c.labels})),selected,scores,rows:all};
 const outputAt=process.argv.indexOf('--out');
 if(outputAt>=0){const out=process.argv[outputAt+1];if(!out)throw Error('--out requires path');fs.writeFileSync(out,JSON.stringify(report,null,2)+'\n',{mode:0o600});}
 console.log(JSON.stringify({catalogCount:report.catalogCount,catalogHash:report.catalogHash,corpusHash:report.corpusHash,missing:report.missing,selected,scores,selectedMisses:all[selected].filter(r=>r.split==='confirmation'&&r.labels.length&&rankOf(r)!==1).map(r=>({intent:r.intent,expected:r.labels,actual:r.hits.slice(0,3)})),selectedUnavailable:all[selected].filter(r=>r.split==='confirmation'&&!r.labels.length).map(r=>({intent:r.intent,top:r.hits[0]??null}))},null,2));
}
