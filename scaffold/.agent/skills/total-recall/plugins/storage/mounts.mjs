import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export async function native(args) {
  const {stdout}=await exec(args[0],args.slice(1),{timeout:15000,maxBuffer:4*1024*1024,env:{...process.env,LC_ALL:'C'}});
  return stdout;
}
// Temporary test volumes can be real filesystems with independent pools.
export const temporaryMount = p => typeof p==='string' && ['/tmp','/private/tmp','/var/tmp','/private/var/tmp','/var/folders','/private/var/folders'].some(r=>p===r||p.startsWith(r+'/'));
// macOS user paths are firmlinked onto Data. Do not treat other protected mount paths as eligible sources.
export const sourceMountAllowed = (mount,sourcePath) => mount?.kind==='filesystem' && (mount.protection==='unclassified' || (mount.path==='/System/Volumes/Data' && mount.protection==='system-protected' && sourcePath.startsWith('/Users/')));
/**
 * Volume protection classes are configuration, not code. The map is keyed by mount
 * path and gives the protection class ('music-only', 'backup-protected', ...).
 * The deployment's own volumes live in the operator's Storage settings (see
 * volumeProtectionConfig); no operator volume name is a literal in this module.
 */
export const DEFAULT_VOLUME_PROTECTION = Object.freeze({});
export function parseMounts(raw, options = {}) {
  const volumeProtection = { ...DEFAULT_VOLUME_PROTECTION, ...(options.volumeProtection || {}) };
  const mounts=[]; let skipped=0;
  for(const line of raw.trimEnd().split('\n').slice(1)){
    const m=line.match(/^(.*?)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+\d+%\s+(\/.*)$/);
    if(!m){skipped++;continue;}
    const [,source,total,used,available,path]=m;
    const numbers=[total,used,available].map(v=>Number(v)*1024);
    if(!numbers.every(Number.isSafeInteger)){skipped++;continue;}
    const kind=/^(tmpfs|devfs|devtmpfs|map |proc|sysfs)/.test(source)?'transient':source==='overlay'?'alias':'filesystem';
    const configured = volumeProtection[path];
    const protection=temporaryMount(path)?'temporary-protected':configured||(path.startsWith('/System/')?'system-protected':'unclassified');
    mounts.push({source,path,totalBytes:numbers[0],usedBytes:numbers[1],availableBytes:numbers[2],kind,protection,capacityPoolId:null,additive:false});
  }
  return {mounts,skipped};
}
export function normalizeAPFS(data,mounts){
  const pools=[];
  for(const c of data?.Containers??[]){
    const id=c.APFSContainerUUID, total=c.CapacityCeiling, free=c.CapacityFree;
    if(typeof id!=='string'||!Number.isSafeInteger(total)||!Number.isSafeInteger(free)||free<0||free>total)continue;
    const volumes=(c.Volumes??[]).map(v=>({id:v.APFSVolumeUUID,device:v.DeviceIdentifier,name:v.Name,roles:v.Roles??[],usedBytes:v.CapacityInUse??null,encrypted:v.Encryption??null}));
    for(const m of mounts){
      const v=volumes.find(v=>m.source==='/dev/'+v.device || (v.roles.includes('System')&&m.path==='/'&&m.source.startsWith('/dev/'+v.device+'s')));
      if(v){m.capacityPoolId=id;m.volumeId=v.id;if(v.roles.includes('Backup'))m.protection='backup-protected';}
    }
    pools.push({id,kind:'apfs-container',totalBytes:total,availableBytes:free,usedBytes:total-free,volumes});
  }
  return pools;
}
export async function localMounts(run=native,platform=process.platform){
  const {readSettings} = await import('./settings.mjs');
  const result=parseMounts(await run(['df','-kP']), {volumeProtection: readSettings().volumeProtection});
  const observedAt=new Date().toISOString();
  let pools=[],poolState='not-applicable';
  if(platform==='darwin'){
    try{
      const xml=await run(['diskutil','apfs','list','-plist']);
      const p=spawnSync('plutil',['-convert','json','-o','-','-'],{input:xml,encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024});
      if(p.status!==0)throw Error('plist conversion failed');
      pools=normalizeAPFS(JSON.parse(p.stdout),result.mounts);
      poolState=pools.length?'observed':'unread';
    }catch{poolState='unread';}
  }
  return {...result,pools,poolState,observedAt};
}
export async function collectMounts(owner,local=localMounts){
  const {readSettings} = await import('./settings.mjs');
  const volumeProtection = readSettings().volumeProtection;
  let roster;
  try{roster=await owner(['mesh','nodes','--json']);}catch{return {coverage:'partial',nodes:[],rosterState:'unread'};}
  const nodes=[];
  for(const node of roster.nodes??[]){
    const row={nodeId:node.id,hostname:node.hostname,observedAt:null,mounts:[],pools:[]};
    if(node.vault_only||node.id==null){nodes.push({...row,state:'roster-only'});continue;}
    if(!node.online&&!node.self){nodes.push({...row,state:'offline'});continue;}
    try{
      let result;
      if(node.self)result=await local();
      else{
        if(node.access_state!=='configured'||!/^[a-z0-9][a-z0-9.-]*$/i.test(node.hostname))throw Error('unconfigured');
        const r=await owner(['mesh','exec',node.hostname,'--timeout','15','--json','df','-kP']);
        if(!r?.success||r.exitCode!==0)throw Error('remote failure');
        result={...parseMounts(r.stdout,{volumeProtection}),pools:[],poolState:'not-probed'};
      }
      nodes.push({...row,...result,state:result.mounts.length?(result.skipped?'partial':'observed'):'unread',observedAt:new Date().toISOString()});
    }catch{nodes.push({...row,state:'unread'});}
  }
  return {coverage:'partial',aggregation:'never sum mount rows; shared pools are separate',nodes};
}
