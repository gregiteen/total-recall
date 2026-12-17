import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createKernel} from '@gregiteen/ssss-cli/kernel';
import {FileSystemVfs} from '@gregiteen/ssss-cli/vfs';
import {JsonlEventStore} from '@gregiteen/ssss-cli/events';
import {composeRegistries} from '@gregiteen/ssss-cli/registry';
import {createValidator} from '@gregiteen/ssss-cli/validator';
import {createRequire} from 'node:module';
import {validateCheckpoint} from './drive-scan.mjs';
const require=createRequire(import.meta.url);
const extension=JSON.parse(readFileSync(new URL('./storage.registry.json',import.meta.url),'utf8'));
const core=require('@gregiteen/ssss-cli/registry/core.json');
const type='storage:p_cfe33d8f71fa403033b3';
const digest=s=>createHash('sha256').update(s).digest('hex');
export const storageRegistry=composeRegistries({core,extensions:[{source:'storage.registry.json',registry:extension}]});
export function capacityEnvelope({workspaceId,sourceRef,observedAt,availableBytes,coverage}){
  if(typeof workspaceId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId)||typeof sourceRef!=='string'||!sourceRef||sourceRef.length>256||!Number.isFinite(Date.parse(observedAt))||typeof availableBytes!=='string'||!/^(0|[1-9][0-9]{0,19})$/.test(availableBytes)||!['primary-filesystem','quota-only','remaining-quota-only'].includes(coverage))throw Error('Invalid capacity observation');
  const timestamp=new Date(observedAt).toISOString();
  const fields={type,title:'Capacity observation',description:'Observed available storage capacity',timestamp,x_portability:'tenant_private',field_92d25a006f3b:timestamp,field_5291e3ebef5f:sourceRef,field_bdd3ebb04370:availableBytes,field_43fdb3126687:coverage};
  const id=digest(JSON.stringify([workspaceId,sourceRef,timestamp,coverage]));
  const content='---\n'+Object.entries(fields).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\nCapacity observation; not proof of backup health.\n';
  return {type:'operation',workspace_id:workspaceId,idempotency_key:'storage-capacity-'+id,path:'storage/capacity/'+id+'.md',content,primitive_type:type,expected_before_hash:null};
}
const checkpointType='storage:p_45e651f8ae73d1e12dd6';
export function checkpointEnvelope({workspaceId,state}){
  if(typeof workspaceId!=='string'||!/^[a-zA-Z0-9_-]{1,128}$/.test(workspaceId))throw Error('Invalid workspace');
  validateCheckpoint(state,state);
  const body=JSON.stringify(state), stateDigest=digest(body);
  const fields={type:checkpointType,title:'Drive inventory checkpoint',description:'Private resumable inventory state',timestamp:state.checkpointedAt,x_portability:'tenant_private',field_a6554dad675c:state.scanId,field_b26092a89887:String(state.sequence),field_d27e92a0ecee:stateDigest};
  const id=digest(JSON.stringify([workspaceId,state.scanId,state.sequence]));
  const content='---\n'+Object.entries(fields).map(([k,v])=>k+': '+JSON.stringify(v)).join('\n')+'\n---\n'+body+'\n';
  return {type:'operation',workspace_id:workspaceId,idempotency_key:'storage-checkpoint-'+id,path:'storage/checkpoints/'+id+'.md',content,primitive_type:checkpointType,expected_before_hash:null};
}
// Host must verify the signed chain and authorize this read before decoding the content.
export function decodeVerifiedCheckpoint(content,scope){
  const parts=typeof content==='string'?content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)\n$/):null;
  if(!parts)throw Error('Invalid checkpoint document');
  const fields=Object.fromEntries(parts[1].split('\n').map(line=>{const i=line.indexOf(': ');if(i<1)throw Error('Invalid checkpoint header');return [line.slice(0,i),JSON.parse(line.slice(i+2))];}));
  if(fields.type!==checkpointType||fields.x_portability!=='tenant_private'||fields.field_d27e92a0ecee!==digest(parts[2]))throw Error('Invalid checkpoint digest or type');
  const state=validateCheckpoint(JSON.parse(parts[2]),scope);
  if(fields.field_a6554dad675c!==state.scanId||fields.field_b26092a89887!==String(state.sequence)||fields.timestamp!==state.checkpointedAt)throw Error('Invalid checkpoint identity');
  return state;
}
// The host supplies its trusted principal and signing policy; no credential or identity enrollment here.
export function createStorageKernel({vaultRoot,eventRoot,signing}){
  return createKernel({vfs:new FileSystemVfs(vaultRoot),eventStore:new JsonlEventStore(eventRoot,{signing,requirePostQuantum:true}),validator:createValidator({registrySet:storageRegistry})});
}
