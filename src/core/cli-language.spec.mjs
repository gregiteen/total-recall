import {describe,it,expect} from 'vitest';
import {queryCliLanguage} from './cli-language.mjs';
const verbs=[
{id:'p:storage',verb:'total-recall storage inventory',kind:'cli',callable:true,effect:'read',description:'List disk storage capacity and free space',usage:'total-recall storage inventory',sourceIdentity:'storage'},
{id:'p:send',verb:'total-recall text send',kind:'cli',callable:true,effect:'send',description:'Send SMS text message',args:[{name:'recipient',required:true}],sourceIdentity:'text'},
{id:'p:disabled',verb:'total-recall lights blue',kind:'cli',callable:false,effect:'write',description:'Turn porch lights blue'},
{id:'p:other',verb:'total-recall not-a-command',kind:'resource',callable:true,description:'Make everything happen'}
];
const search=q=>queryCliLanguage(q,{harvest:()=>verbs});
describe('CLI language discovery',()=>{
 it('keeps canonical commands and source metadata',async()=>{
 const r=await search('storage inventory');expect(r.matches[0]).toMatchObject({id:'p:storage',exact:true,sourceIdentity:'storage',executionAllowed:false});expect(r.executionAllowed).toBe(false);
 });
 it('returns conversational storage candidate',async()=>expect((await search('how much room is left on the disk')).matches[0].id).toBe('p:storage'));
 it('never treats a prohibition as positive action',async()=>expect(await search('do not send that text')).toMatchObject({status:'clarification-required',reason:'negative-intent',matches:[],executionAllowed:false}));
 it('never returns disabled or noncommand capabilities',async()=>expect((await search('turn the porch lights blue')).matches.every(x=>!['p:disabled','p:other'].includes(x.id))).toBe(true));
 it('does not turn a sending suggestion into authorization',async()=>{const r=await search('send an SMS text message');expect(r.matches[0]).toMatchObject({id:'p:send',effect:'send',args:[{name:'recipient',required:true}],executionAllowed:false});expect(r.executionAllowed).toBe(false);});
 it('uses the development-selected hybrid and preserves provenance',async()=>{
 const r=await queryCliLanguage('available disk space',{harvest:()=>verbs,semantic:true,denseRank:async()=>({model:'test',scores:new Map([['p:storage',.9],['p:send',.1]])})});
 expect(r).toMatchObject({ranking:'intent-fusion-hybrid-50',embeddingModel:'test',executionAllowed:false});expect(r.matches[0].id).toBe('p:storage');
 });
 it('labels local provider failure and falls back without dispatch',async()=>{
 const r=await queryCliLanguage('available disk space',{harvest:()=>verbs,semantic:true,denseRank:async()=>{throw Error('offline')}});
 expect(r).toMatchObject({ranking:'intent-fusion-lexical',semanticUnavailable:true,executionAllowed:false});
 });
 it('keeps duplicate exact identities ambiguous even with limit one',async()=>{
 const duplicate={...verbs[0],id:'p:duplicate'};
 const r=await queryCliLanguage('storage inventory',{harvest:()=>[verbs[0],duplicate],limit:1});
 expect(r).toMatchObject({status:'clarification-required',reason:'duplicate-exact-identity',shortlistSize:1,executionAllowed:false});
 });
 it('widens the adaptive shortlist on tied rankings, while respecting the caller ceiling',async()=>{
 const fixtures=Array.from({length:18},(_,i)=>({...verbs[0],id:'p:fixture'+i,verb:'total-recall fixture '+i}));
 const r=await queryCliLanguage('disk storage capacity',{harvest:()=>fixtures,adaptive:true});
 expect(r).toMatchObject({status:'clarification-required',shortlistSize:15,executionAllowed:false});
 expect((await queryCliLanguage('disk storage capacity',{harvest:()=>fixtures,adaptive:true,limit:3})).shortlistSize).toBe(3);
 });
 it('asks for clarification on empty input',async()=>expect(await search(' ')).toMatchObject({status:'clarification-required',matches:[]}));
});
