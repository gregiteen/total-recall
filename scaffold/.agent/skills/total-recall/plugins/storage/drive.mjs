import {owner} from './inventory.mjs';
const validId = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(s);
const validToken = s => typeof s === 'string' && s.length>0 && s.length<=8192 && !/[\x00-\x1f\x7f]/.test(s) && !s.startsWith('-');
const bytes = s => typeof s==='string' && /^\d+$/.test(s) && BigInt(s)<=9223372036854775807n;
export function validate({account,limit,pageToken},max){
  if(typeof account!=='string'||account.length>254||! /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account)||account.startsWith('-'))throw Error('Explicit account email required');
  if(!Number.isInteger(limit)||limit<1||limit>max)throw Error('Invalid limit');
  if(pageToken!==null&&!validToken(pageToken))throw Error('Invalid continuation token');
}
function pagination(result,pageToken,search){
  const modern=Object.hasOwn(result,'nextPageToken')&&(!search||typeof result.incompleteSearch==='boolean');
  if(!modern)return {coverage:'bounded-partial',complete:false,pagination:'owner-not-exposed',nextPageToken:null,incompleteSearch:null};
  const next=result.nextPageToken;
  if(next!==null&&!validToken(next))throw Error('Invalid owner continuation');
  if(next!==null&&next===pageToken)throw Error('Repeated continuation');
  const incomplete=search?result.incompleteSearch:false;
  const complete=pageToken===null&&next===null&&!incomplete;
  return {coverage:complete?'scope-complete':incomplete?'incomplete-search':next?'page-partial':'final-page',complete,pagination:'owner-token',nextPageToken:next,incompleteSearch:incomplete};
}
export async function driveBrowse({account,folderId=null,driveId=null,pageToken=null,limit=50},call=owner) {
  validate({account,limit,pageToken},50);
  if(folderId!==null&&!validId(folderId))throw Error('Invalid folder ID');
  if(driveId!==null&&!validId(driveId))throw Error('Invalid shared drive ID');
  const args=['google-accounts','drive-list','--account',account,'--max',String(limit),'--json'];
  if(folderId===null)args.push('--view','my-drive');else args.push('--folder-id',folderId);
  if(driveId!==null)args.push('--drive-id',driveId);
  if(pageToken!==null)args.push('--page-token',pageToken);
  const result=await call(args);
  if(result?.ok!==true||result.account!==account||result.folderId!==folderId||(result.driveId??null)!==driveId||!Array.isArray(result.files)||result.files.length>limit)throw Error('Drive owner returned invalid scope or response');
  const seen=new Set();
  const files=result.files.map(f=>{
    if(!validId(f?.id)||seen.has(f.id)||typeof f.name!=='string'||typeof f.mimeType!=='string')throw Error('Invalid Drive item');
    seen.add(f.id);
    const raw=Object.hasOwn(f,'sizeBytes')?f.sizeBytes:f.size;
    const size=bytes(raw)?raw:Number.isSafeInteger(raw)&&raw>=0?String(raw):null;
    return {id:f.id,name:f.name,mimeType:f.mimeType,isFolder:f.mimeType==='application/vnd.google-apps.folder',modifiedAt:Number.isFinite(Date.parse(f.modifiedTime))?f.modifiedTime:null,sizeBytes:size};
  });
  return {provider:'google-drive',account,folderId,driveId,observedAt:new Date().toISOString(),...pagination(result,pageToken,true),limit,count:files.length,files};
}
export async function sharedDrives({account,pageToken=null,limit=50},call=owner){
  validate({account,limit,pageToken},100);
  const args=['google-accounts','shared-drives','--account',account,'--max',String(limit),'--json'];
  if(pageToken!==null)args.push('--page-token',pageToken);
  const r=await call(args);
  if(r?.ok!==true||r.account!==account||!Array.isArray(r.drives)||r.drives.length>limit)throw Error('Invalid shared drive response');
  const seen=new Set();
  const drives=r.drives.map(d=>{
    if(!validId(d?.id)||seen.has(d.id)||typeof d.name!=='string')throw Error('Invalid shared drive');
    seen.add(d.id);return {id:d.id,name:d.name};
  });
  return {provider:'google-drive',account,scope:'member-accessible-shared-drives',observedAt:new Date().toISOString(),...pagination(r,pageToken,false),limit,count:drives.length,drives};
}
