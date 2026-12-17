/** Auth-backed private empty repository provisioning; never pushes code. */
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { trJson } from './_support.mjs';
import { registeredRepositories } from './_registry.mjs';
import { emit } from '../lib/runtime.mjs';

const fail = message => { throw new Error(message); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const accountPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
function gitRead(ctx,args) {
  const result=ctx.git(args,{timeout:30000,stdio:['ignore','pipe','pipe'],env:{...ctx.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}});
  if(result.status!==0||result.error||result.signal)fail('Git '+args[0]+' failed; no origin changed');
  return String(result.stdout||'').trim();
}
async function githubApi(ctx,method,endpoint,body) {
  const secret=trJson(ctx,['auth','secret','get','github_token','--json']);
  if(!secret.found||typeof secret.value!=='string'||!secret.value||/[\r\n\0]/.test(secret.value))fail('GitHub credential unavailable from Auth');
  let response;
  try {
    response=await fetch('https://api.github.com'+endpoint,{
      method,headers:{Authorization:'Bearer '+secret.value,Accept:'application/vnd.github+json','User-Agent':'Total-Recall-Git','X-GitHub-Api-Version':'2022-11-28',...(body?{'Content-Type':'application/json'}:{})},
      redirect:'error',signal:AbortSignal.timeout(15000),...(body?{body:JSON.stringify(body)}:{})
    });
  }catch{fail('GitHub API unavailable; no origin changed');}
  if(response.status===404&&method==='GET'&&endpoint.startsWith('/repos/'))return null;
  if(!response.ok)fail('GitHub '+method+' returned HTTP '+response.status+'; no origin changed');
  try{return await response.json();}catch{fail('GitHub response invalid; no origin changed');}
}
function verifyRepo(repo,owner,name) {
  const full=owner+'/'+name;
  if(!repo||repo.private!==true||repo.visibility!=='private'||repo.full_name?.toLowerCase()!==full.toLowerCase()||repo.owner?.login?.toLowerCase()!==owner.toLowerCase()||repo.fork===true||repo.archived===true||repo.disabled===true||!Number.isSafeInteger(repo.id)||repo.id<=0)fail('Remote is not the exact active private repository');
  return {id:repo.id,remote:'https://github.com/'+full+'.git'};
}
/** Preview only canonical registered checkout, no caller-controlled URL or namespace. */
export async function provisionPrivate(ctx,{name,revision},{api=githubApi,registered=registeredRepositories}={}) {
  if(typeof name!=='string'||!namePattern.test(name)||name.endsWith('.git'))fail('Supply the repository name matching the checkout basename');
  const root=realpathSync(ctx.cwd);
  if(path.basename(root)!==name||realpathSync(gitRead(ctx,['rev-parse','--show-toplevel']))!==root)fail('Run in the exact checkout root matching the repository name');
  const registry=registered(ctx);
  if(!registry.directories.some(p=>{try{return realpathSync(p)===root;}catch{return false;}}))fail('Checkout is not registered');
  const remotes=gitRead(ctx,['remote']).split('\n').filter(Boolean);
  if(remotes.some(r=>r!=='origin'))fail('Additional remotes exist; provisioning is not unambiguous');
  const origin=remotes.includes('origin')?gitRead(ctx,['remote','get-url','--all','origin']):null;
  const owner=(await api(ctx,'GET','/user'))?.login;
  if(typeof owner!=='string'||!accountPattern.test(owner))fail('GitHub account identity unavailable');
  const endpoint='/repos/'+encodeURIComponent(owner)+'/'+encodeURIComponent(name);
  const existing=await api(ctx,'GET',endpoint);
  const remote='https://github.com/'+owner+'/'+name+'.git';
  if(origin!==null&&origin!==remote)fail('Existing origin does not match the authenticated account; no replacement');
  if(origin!==null&&gitRead(ctx,['remote','get-url','--push','--all','origin'])!==remote)fail('Existing push URL does not match the authenticated account');
  const verified=existing?verifyRepo(existing,owner,name):null;
  if(origin&&!verified)fail('Existing origin cannot be verified');
  if(verified&&!origin&&gitRead(ctx,['ls-remote','--',remote]))fail('Existing remote contains refs; refusing to attach');
  const plan={checkout:root,owner,name,remote,repositoryId:verified?.id??null,origin,action:origin?'already-bound':verified?'attach-empty':'create-private'};
  const expected=digest(plan);
  if(revision===undefined)return {ok:true,...plan,revision:expected,applied:false};
  if(revision!==expected)fail('Provisioning plan changed; preview again');
  let final=verified;
  if(!final) {
    const created=await api(ctx,'POST','/user/repos',{name,private:true,auto_init:false});
    final=verifyRepo(created,owner,name);
  }
  const confirmed=verifyRepo(await api(ctx,'GET',endpoint),owner,name);
  if(confirmed.id!==final.id)fail('Remote identity changed; no origin changed');
  if(!origin){
    if(gitRead(ctx,['ls-remote','--',remote]))fail('Remote contains refs; no origin changed');
    if(gitRead(ctx,['remote']))fail('Local remotes changed; no origin changed');
    gitRead(ctx,['remote','add','origin',remote]);
  }
  if(gitRead(ctx,['remote','get-url','--all','origin'])!==remote||gitRead(ctx,['remote','get-url','--push','--all','origin'])!==remote)fail('Origin binding could not be verified');
  return {ok:true,...plan,repositoryId:confirmed.id,revision:expected,applied:true,private:true,pushed:false};
}
export const operations={
  'provision-private':{
    summary:'Preview or bind a private GitHub repository using shared Auth without pushing code',
    usage:'provision-private <checkout-name> [--apply <reviewed revision>] [--json]',
    async run(args,ctx){
      try{
        if(!([1,3].includes(args.length))||(args.length===3&&(args[1]!=='--apply'||!/^[a-f0-9]{64}$/.test(args[2]))))fail('Use provision-private <checkout-name> [--apply <reviewed revision>]');
        const result=await provisionPrivate(ctx,{name:args[0],revision:args[2]});
        emit(ctx,result,result.action+': '+result.remote+' (revision '+result.revision+')');
        return 0;
      }catch(error){emit(ctx,{ok:false,error:error.message},'Provisioning failed: '+error.message);return 1;}
    }
  }
};
