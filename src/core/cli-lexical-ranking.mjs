/**
 * Pure CLI retrieval experiments. No commands, provider calls, or authorization.
 * All candidates come from the same caller-supplied catalog.
 */
const STOP = new Set('a an and are as at be by can could did do does for from had has have how i if in into is it its just let me my of on or our please should so than that the their them then there these they this to us was we were what when where which who will with would you your total recall'.split(' '));
const GROUPS = [
  ['find','search','lookup','locate','discover','browse'],
  ['show','list','display','view','read','see'],
  ['check','inspect','verify','status','audit','health'],
  ['make','create','add','generate','new'],
  ['run','execute','start','launch'],
  ['change','edit','update','modify','set'],
  ['remove','delete','prune','erase'],
  ['text','sms','message'],
  ['price','pricing','cost','spend','balance','credit'],
  ['space','disk','storage','capacity','filesystem'],
  ['computer','machine','host','node','device'],
  ['wireless','wifi','wi-fi','network'],
  ['schedule','agenda','calendar','appointment'],
  ['backup','snapshot','restore','recovery'],
  ['progress','project','tracker','milestone'],
  ['documentation','docs','wiki'],
  ['password','credential','secret'],
  ['song','music','track','audio'],
];
const HUMAN_GROUPS = [
  ...GROUPS.filter(g=>!g.includes('restore')),
  ['backup','snapshot'], ['restore','recover','recovery'],
  ['health','healthy','working','status'], ['full','quota','capacity','remaining','limit'],
  ['arrive','deliver','delivery','received','receive'], ['memory','remembered','recall','notes','facts'],
];
const GENERIC = new Set('find search lookup locate discover browse show list display view read see check inspect verify status audit health make create add generate new run execute start launch change edit update modify set remove delete prune erase tell handle help thing stuff do doing want need last next today tomorrow now recent latest current currently yesterday afternoon morning please'.split(' ').map(x=>x));
const HUMAN_STOP = new Set(['handle','thing','stuff','doing','want','need']);
const isObservational = q => /^(?:what|which|who|where|when|is|are|did|does|was|were|has|have|how (?:much|many|long|full|do|can)|show|list|read|find|look up|check|inspect|tell me about|locate|preview)\b/i.test(q.replace(/^please\s+/,''));
const ALIASES = new Map();
for (const group of GROUPS) for (const term of group) ALIASES.set(term, group);
const stem = word => {
  if(word.length>5 && word.endsWith('ies')) return word.slice(0,-3)+'y';
  if(word.length>5 && word.endsWith('ing')) return word.slice(0,-3).replace(/(.)\1$/,'$1');
  if(word.length>4 && word.endsWith('ed')) return word.slice(0,-2).replace(/(.)\1$/,'$1');
  if(word.length>3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0,-1);
  return word;
};
const normalize = s => String(s??'').normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ');
const tokens = (s, stemming=false, human=false) => (normalize(s).match(/[\p{L}\p{N}]+/gu)||[])
  .filter(t=>t.length>1&&(!STOP.has(t)||(human&&t==='recall'))&&(!human||!HUMAN_STOP.has(t))).map(t=>stemming?stem(t):t);
const uniq = xs => [...new Set(xs)];
const strings = v => typeof v==='string'?[v]:Array.isArray(v)?v.filter(x=>typeof x==='string'):[];
const examples = v => {
  const d=v.declaration||{};
  return [...strings(d.intent_examples),...strings(d.intentExamples),...strings(d.aliases),...strings(d.examples),...strings(v.intentExamples)];
};
const exact = (query,v) => {
  const verb=normalize(v.verb);
  return query===verb || 'total-recall '+query===verb;
};
const fieldText = v => [
  String(v.verb||'').replace(/^total-recall\s+/i,''),
  v.description||'',
  examples(v).join(' '),
  Array.isArray(v.args)?v.args.map(a=>[a.name,a.label,a.description].filter(Boolean).join(' ')).join(' '):'',
];
const count = (words) => {const m=new Map();for(const w of words)m.set(w,(m.get(w)||0)+1);return m;};
const trigrams = s => {
  const out=new Set();
  for(const w of tokens(s)) {const t='^'+w+'$'; for(let i=0;i+2<t.length;i++)out.add(t.slice(i,i+3));}
  return out;
};
const dice = (a,b) => {let common=0; for(const t of a)if(b.has(t))common++;return a.size+b.size?2*common/(a.size+b.size):0;};
const order = (a,b) => b.score-a.score || String(a.id).localeCompare(String(b.id));

/** Deterministic whole-token, field-weighted BM25, expansion, and typo candidates. */
export function createCliLexicalRanker(verbs, variant='bm25-stem') {
  if(!['whole-token','bm25','bm25-stem','expanded','char-fusion','rrf','owner-examples','intent-fusion','intent-guarded'].includes(variant))throw new Error('Unknown lexical ranking variant');
  const human=variant==='intent-fusion'||variant==='intent-guarded';
  const useStem=variant!=='whole-token'&&variant!=='bm25';
  const genericStems=new Set([...GENERIC].map(stem));
  const rows=verbs.map(v=>{
    const fields=fieldText(v);
    const terms=fields.map(s=>tokens(s,useStem,human));
    return {v,terms,counts:terms.map(count),all:new Set(terms.flat()),tri:trigrams(fields.slice(0,3).join(' '))};
  });
  const n=rows.length;
  const df=new Map();
  for(const row of rows)for(const t of row.all)df.set(t,(df.get(t)||0)+1);
  const avg=[0,1,2,3].map(i=>rows.reduce((s,r)=>s+r.terms[i].length,0)/Math.max(1,n)||1);
  const idf=t=>Math.log(1+(n-(df.get(t)||0)+.5)/((df.get(t)||0)+.5));
  return query=>{
    const q=normalize(query), terms=uniq(tokens(q,useStem,human)), tri=trigrams(q);
    if(!terms.length && (!q||human&&!verbs.some(v=>exact(q,v))))return [];
    const totalWeight=terms.reduce((s,t)=>s+idf(t),0)||1;
    const topicTerms=terms.filter(t=>!genericStems.has(t));
    const topicWeight=topicTerms.reduce((s,t)=>s+idf(t),0)||1;
    const observational=human&&isObservational(q);
    const out=rows.map(row=>{
      const {v}=row;
      const isExact=exact(q,v);
      const weights=variant==='owner-examples'?[3,1,3.5,.15]:[3,1,1.5,.15];
      let raw=0, covered=0, names=0, topicCovered=0;
      for(const t of terms){
        const alternatives=[{t,w:1}];
        if(human||['expanded','rrf','char-fusion'].includes(variant)){
          const group=human?uniq(HUMAN_GROUPS.filter(g=>g.map(stem).includes(t)).flat()):ALIASES.get(t)||GROUPS.find(g=>g.map(stem).includes(t))||[];
          for(const a of group.map(x=>useStem?stem(x):x))if(a!==t)alternatives.push({t:a,w:.48});
        }
        let best=0, matchWeight=0;
        for(const a of alternatives){
          let tf=0;
          for(let i=0;i<weights.length;i++){
            const freq=row.counts[i].get(a.t)||0;
            tf+=weights[i]*freq/(.35+.65*row.terms[i].length/avg[i]);
          }
          if(tf>0){best=Math.max(best,a.w*(2.2*tf/(1.2+tf)));matchWeight=Math.max(matchWeight,a.w);}
        }
        if(row.counts[0].has(t))names+=idf(t);
        raw+=idf(t)*best; covered+=idf(t)*matchWeight;
        if(topicTerms.includes(t))topicCovered+=idf(t)*matchWeight;
      }
      const coverage=covered/totalWeight;
      const nameCoverage=names/totalWeight;
      const fieldScore=Math.min(1,raw/(totalWeight*2.2));
      const lexical=variant==='whole-token'?.72*coverage+.28*nameCoverage:.72*fieldScore+.22*coverage+.06*nameCoverage;
      const char=dice(tri,row.tri);
      // Exact canonical commands always win; generic roots/activation are weak
      // suggestions, not actions, unless the request names them explicitly.
      const penalty=v.name==='root'?.84:['on','off'].includes(v.name)&&!isExact?.72:1;
      let score=lexical*penalty;
      if(variant==='char-fusion'||human)score=(.86*lexical+.14*char)*penalty;
      const topicCoverage=topicCovered/topicWeight;
      if(human&&!isExact){
        // Effects are only relevance hints. They are never authority to execute.
        if(observational)score*=v.effect==='read'?1.08:v.effect==='write'||v.effect==='send'||v.effect==='destructive'?.67:.85;
        if(variant==='intent-guarded')score=topicTerms.length&&topicCoverage>0?score*(.68+.32*topicCoverage):0;
      }
      if(isExact)score=1;
      return {id:v.id,verb:v.verb,score:Math.min(1,score),coverage,nameCoverage,char,topicCoverage,exact:isExact};
    });
    if(variant==='rrf'){
      const lex=[...out].sort(order), chars=[...out].sort((a,b)=>b.char-a.char||String(a.id).localeCompare(String(b.id)));
      const cr=new Map(chars.slice(0,40).map((r,i)=>[r.id,i+1]));
      const lr=new Map(lex.slice(0,40).map((r,i)=>[r.id,i+1]));
      for(const row of out){
        const a=lr.get(row.id),b=cr.get(row.id);
        row.score=row.exact?1:row.score*(.75+.25*((a?1/(10+a):0)+(b?1/(10+b):0))/(2/11));
      }
    }
    return out.filter(x=>x.score>0).sort(order);
  };
}
