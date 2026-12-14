import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
const unavailable=error=>({ok:false,authenticated:false,paymentGrant:'unknown',state:'unavailable',source:'link-cli',purchaseAuthorized:false,error});
function one(raw){
 let rows;try{rows=JSON.parse(raw);}catch{return null;}
 return Array.isArray(rows)&&rows.length===1&&rows[0]&&typeof rows[0]==='object'?rows[0]:null;
}
export function parseLinkStatus(raw){
 const row=one(raw);
 if(!row||typeof row.authenticated!=='boolean')return unavailable('invalid_response');
 if(!row.authenticated)return {ok:true,authenticated:false,paymentGrant:'unknown',state:row.pending===true?'awaiting_approval':'not_connected',source:'link-cli',purchaseAuthorized:false};
 const scopes=typeof row.scope==='string'?row.scope.split(/[\s,]+/).filter(Boolean):Array.isArray(row.scope)&&row.scope.every(x=>typeof x==='string')?row.scope:null;
 const paymentGrant=scopes===null?'unknown':scopes.includes('payment_methods.agentic')?'verified':'missing';
 return {ok:true,authenticated:true,paymentGrant,state:paymentGrant==='verified'?'connected':'grant_unverified',source:'link-cli',purchaseAuthorized:false};
}
async function invoke(args,{runner=exec,env=process.env}={}){
 if(Object.hasOwn(env,'LINK_ACCESS_TOKEN'))throw Object.assign(Error(),{code:'ambient_token_not_allowed'});
 try{return (await runner('link-cli',[...args,'--format','json'],{env,encoding:'utf8',timeout:15000,maxBuffer:65536})).stdout;}
 catch(e){throw Object.assign(Error(),{code:e?.code==='ENOENT'?'cli_not_installed':'native_operation_failed'});}
}
export async function linkStatus(options={}){
 try{return parseLinkStatus(await invoke(['auth','status'],options));}
 catch(e){return unavailable(e.code);}
}
export async function linkConnect(options={}){
 const current=await linkStatus(options);
 if(!current.ok||current.authenticated||current.state==='awaiting_approval')return {...current,enrollmentStarted:false};
 try{
  const row=one(await invoke(['auth','login','--client-name','Total Recall Payments','--no-financial-insights'],options));
  const phrase=row?.phrase;
  let url;try{url=new URL(row?.verification_url);}catch{}
  if(typeof phrase!=='string'||!/^[a-z]+(?:-[a-z]+){3}$/.test(phrase)||url?.origin!=='https://app.link.com'||url.pathname!=='/device/setup'||url.searchParams.get('code')!==phrase||url.username||url.password)return unavailable('invalid_enrollment_response');
  return {ok:true,authenticated:false,paymentGrant:'unknown',state:'awaiting_approval',source:'link-cli',purchaseAuthorized:false,enrollmentStarted:true,verificationUrl:url.href,phrase};
 }catch(e){return unavailable(e.code);}
}
export async function linkDisconnect(options={}){
 const prior=await linkStatus(options);
 if(!prior.ok)return prior;
 if(prior.authenticated||prior.state==='awaiting_approval'){
  try{await invoke(['auth','logout'],options);}catch(e){return unavailable(e.code);}
 }
 const after=await linkStatus(options);
 if(!after.ok||after.authenticated||after.state!=='not_connected')return unavailable('disconnect_unverified');
 return {...after,localSessionCleared:true,remoteRevocationVerified:false,manageConnectionUrl:'https://app.link.com/connections'};
}
