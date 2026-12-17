/** Live benchmark for verified canonical CLI index reuse across process restart.
 * Isolated fixture only; never opens or modifies the live brain's index.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {buildCliSemanticIndex,harvestAllCliVerbs,loadCliSemanticIndex} from '../src/core/cli-semantic-index.mjs';
import {createLocalCliDenseRanker} from '../src/core/cli-language-embeddings.mjs';
const script=fileURLToPath(import.meta.url),root=path.dirname(path.dirname(script));
const query='show available disk capacity and free space';
if(process.argv[2]==='--worker'){
 const dir=process.argv[3],mode=process.argv[4],verbs=JSON.parse(fs.readFileSync(path.join(dir,'catalog.json'),'utf8'));
 const t=performance.now();
 const result=await createLocalCliDenseRanker()(query,verbs,{index:mode==='prepared'?loadCliSemanticIndex(dir):null});
 console.log(JSON.stringify({mode,ms:performance.now()-t,model:result.model,revision:result.revision,indexHits:result.indexHits,cacheMisses:result.cacheMisses,top:[...result.scores].sort((a,b)=>b[1]-a[1]).slice(0,10)}));
}else{
 const output=process.argv[2];
 if(!output||fs.existsSync(output))throw Error('Supply a new report path');
 const verbs=harvestAllCliVerbs({projectRoot:root}).filter(v=>['core','cli','composed'].includes(v.kind)&&v.callable===true).map(({id,verb,description,usage,hash})=>({id,verb,description,usage,hash}));
 const dir=fs.mkdtempSync(path.join(path.dirname(output),'.cli-index-benchmark-'));
 try{
  fs.writeFileSync(path.join(dir,'catalog.json'),JSON.stringify(verbs),{mode:0o600,flag:'wx'});
  const worker=mode=>{
   const start=performance.now();
   const raw=execFileSync(process.execPath,[script,'--worker',dir,mode],{cwd:root,encoding:'utf8',maxBuffer:1024*1024,timeout:120000});
   const result=JSON.parse(raw.trim().split('\n').at(-1));
   return {...result,processMs:performance.now()-start};
  };
  const cold=worker('cold');
  let start=performance.now();
  const initial=await buildCliSemanticIndex({derivedDir:dir,harvest:()=>verbs,localOnly:true});
  const prepareMs=performance.now()-start;
  const prepared=worker('prepared');
  const next=verbs.map((v,i)=>i===0?{...v,description:(v.description||'')+' Fixture-only description adjustment.'}:v);
  start=performance.now();
  const delta=await buildCliSemanticIndex({derivedDir:dir,harvest:()=>next,localOnly:true});
  const deltaMs=performance.now()-start;
  const report={catalogCount:verbs.length,cold,prepared,prepareMs,initial,delta,deltaMs,indexBytes:fs.statSync(path.join(dir,'cli-semantic-index.json')).size,rankAgreement:cold.top.every((v,i)=>v[0]===prepared.top[i]?.[0]&&Math.abs(v[1]-prepared.top[i][1])<1e-5)};
  if(prepared.indexHits!==verbs.length||prepared.cacheMisses!==0||delta.built!==1||!report.rankAgreement)throw Error('Index reuse failed: '+JSON.stringify(report));
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n',{mode:0o600,flag:'wx'});
  console.log(JSON.stringify(report,null,2));
 }finally{
  // Only the unique fixture directory created by this benchmark.
  fs.rmSync(dir,{recursive:true,force:true});
 }
}
