/** Human-language discovery only. This surface does not dispatch, grant permissions or synthesize argv. */
import { createCliLexicalRanker } from './cli-lexical-ranking.mjs';
import path from 'node:path';
import { harvestAllCliVerbs,loadCliSemanticIndex } from './cli-semantic-index.mjs';
import { detectProjectBrain } from './brain-locate.mjs';
import { globalBrainDirFor } from './brain-registry.mjs';

export async function queryCliLanguage(query, { projectRoot=process.cwd(), limit, adaptive=false, harvest=harvestAllCliVerbs, semantic=false, denseRank, derivedDir }={}) {
  const input=String(query??'').normalize('NFKC').trim();
  let ranking='intent-fusion-lexical', embeddingModel=null, embeddingRevision=null, semanticUnavailable=false;
  let shortlistSize=0;
  const response=(status,reason,matches=[])=>({query:input,status,reason,retrievalOnly:true,executionAllowed:false,ranking,embeddingModel,embeddingRevision,semanticUnavailable,shortlistSize,matches});
  if(!input || input.length>4000) return response('clarification-required','empty-or-oversize-query');
  // A prohibition is not a positive execution intent. Do not guess cancellation.
  if(/^(?:please\s+)?(?:do not|don't|don’t|never|stop yourself from|must not)\b/i.test(input)) {
    return response('clarification-required','negative-intent');
  }
  const verbs=(await harvest({projectRoot})).filter(v=>['core','cli','composed'].includes(v.kind)&&v.callable===true);
  const byId=new Map(verbs.map(v=>[v.id,v]));
  let ranked=createCliLexicalRanker(verbs,'intent-fusion')(input);
  if(semantic && verbs.length && ranked.length && !ranked[0].exact){
    try{
      const dense=denseRank??(await import('./cli-language-embeddings.mjs')).localCliDenseScores;
      const scopeDir=derivedDir??path.join(detectProjectBrain(projectRoot)?.brainDir??globalBrainDirFor(),'memory-derived');
      const {scores,model,revision}=await dense(input,verbs,{index:loadCliSemanticIndex(scopeDir)});
      const lexical=new Map(ranked.map(x=>[x.id,x]));
      ranked=verbs.map(v=>({id:v.id,exact:false,score:.5*(lexical.get(v.id)?.score??0)+.5*(scores.get(v.id)??0)})).sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
      ranking='intent-fusion-hybrid-50';embeddingModel=model;embeddingRevision=revision??null;
    }catch{semanticUnavailable=true;}
  }
  const margin=(ranked[0]?.score??0)-(ranked[1]?.score??0);
  // Explicit limit is a ceiling. The optional adaptive policy expands uncertain
  // shortlists, not permission. Compute uncertainty before truncating results.
  const ceiling=Math.max(1,Math.min(20,Number.isFinite(Number(limit))&&limit!=null?Math.floor(Number(limit)):adaptive?15:5));
  shortlistSize=Math.min(ceiling,adaptive&&margin>=.02?5:ceiling,ranked.length);
  const matches=ranked.slice(0,shortlistSize).map(hit=>{
    const v=byId.get(hit.id);
    return {id:v.id,verb:v.verb,description:v.description,usage:v.usage,effect:v.effect??'unknown',args:v.args??null,sourceIdentity:v.sourceIdentity??null,provenance:v.provenance??null,activation:v.activation??null,score:hit.score,exact:hit.exact,executionAllowed:false};
  });
  if(!matches.length) return response('clarification-required','no-match');
  // Development-fit advisory thresholds, not calibrated probabilities or an
  // authorization signal. Preserve ambiguity rejection independently of limit.
  const threshold=ranking==='intent-fusion-hybrid-50'?.425:.275;
  if(ranked[0].exact&&ranked[1]?.exact)return response('clarification-required','duplicate-exact-identity',matches);
  if(!matches[0].exact && (matches[0].score<threshold || margin<.025)) {
    return response('clarification-required','weak-or-ambiguous-match',matches);
  }
  return response('candidates','review-intent-and-arguments',matches);
}
