/** Auth-owned signing compartment, not a generic credential source.
 * The ordinary store's password carrier and rekey transaction protect it.
 * Only the trusted host may enroll or use it. Root/host admins remain trusted.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {encryptSecrets,decryptSecrets} from './crypto.mjs';
import {resolveSecretsPath,secretsPassword,loadSecrets} from './secrets-gateway.mjs';
import {hostSecretsBrainDir} from './host-secrets-store.mjs';
import {withStoreCommitLocks} from './secrets-commit-lock.mjs';
const identifier=x=>typeof x==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(x);
export const witnessCustodyPath=main=>path.join(path.dirname(main),'checkpoint-witness.enc');
const pinOf=key=>'sha256:'+crypto.createHash('sha256').update(key.export({format:'der',type:'spki'})).digest('hex');
function privateFile(file){
 const stat=fs.lstatSync(file,{throwIfNoEntry:false});
 if(stat&&(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||stat.uid!==process.getuid?.()))throw Error('Unsafe witness custody file');
 return !!stat;
}
function locations(brain){
 const main=resolveSecretsPath(brain),file=witnessCustodyPath(main),parent=path.dirname(main);
 const st=fs.lstatSync(parent);
 if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o022)!==0||st.uid!==process.getuid?.())throw Error('Unsafe witness custody directory');
 if(!privateFile(main))throw Error('Auth store unavailable');
 return {main,file};
}
async function read(file,password){
 if(!privateFile(file))return {version:1,keys:{}};
 const p=await decryptSecrets(fs.readFileSync(file),password);
 if(p?.version!==1||!p.keys||typeof p.keys!=='object'||Array.isArray(p.keys))throw Error('Invalid witness custody');
 return p;
}
function publicInfo(privateKey){
 const publicKey=crypto.createPublicKey(privateKey);
 if(privateKey.asymmetricKeyType!=='ml-dsa-87')throw Error('Wrong witness algorithm');
 return {publicKey,pin:pinOf(publicKey)};
}
function validate(keyRef,workspaceId,authorizeCustody){
 if(!identifier(keyRef)||!identifier(workspaceId)||typeof authorizeCustody!=='function')throw Error('Invalid witness custody policy');
}
export async function provisionCheckpointWitnessKey({keyRef,workspaceId,authorizeCustody}={}){
 validate(keyRef,workspaceId,authorizeCustody);
 const brain=hostSecretsBrainDir(),{main,file}=locations(brain);
 const context=Object.freeze({keyRef,workspaceId,purpose:'ssss-checkpoint-witness-v1',operation:'provision'});
 return withStoreCommitLocks([main,file],async()=>{
  if(await authorizeCustody(context)!==true)throw Error('Witness enrollment denied');
  await loadSecrets(brain,{requireReady:true});
  const password=secretsPassword();if(!password)throw Error('Auth locked');
  const data=await read(file,password);
  if(Object.hasOwn(data.keys,keyRef))throw Error('Witness key already exists; no implicit rotation');
  const pair=crypto.generateKeyPairSync('ml-dsa-87'),info=publicInfo(pair.privateKey);
  Object.defineProperty(data.keys,keyRef,{value:{workspaceId,key:pair.privateKey.export({type:'pkcs8',format:'pem'})},enumerable:true});
  const ciphertext=await encryptSecrets(data,password);
  if(await authorizeCustody(context)!==true)throw Error('Witness enrollment denied');
  const temp=file+'.'+crypto.randomUUID()+'.tmp';
  try{
   const fd=fs.openSync(temp,'wx',0o600);
   try{fs.writeFileSync(fd,ciphertext);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
   fs.renameSync(temp,file);
   const directory=fs.openSync(path.dirname(file),'r');
   try{fs.fsyncSync(directory);}finally{fs.closeSync(directory);}
  }finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
  const saved=await read(file,password);
  const verified=publicInfo(crypto.createPrivateKey(saved.keys[keyRef].key));
  if(saved.keys[keyRef].workspaceId!==workspaceId||verified.pin!==info.pin)throw Error('Witness enrollment readback failed');
  return Object.freeze({keyRef,workspaceId,pin:info.pin,publicKey:info.publicKey.export({type:'spki',format:'pem'})});
 });
}
/** Internal operation; never export this through a host runtime module. */
export async function withCheckpointWitnessKey({keyRef,workspaceId,pin,authorizeCustody},callback){
 validate(keyRef,workspaceId,authorizeCustody);
 const brain=hostSecretsBrainDir(),{main,file}=locations(brain);
 return withStoreCommitLocks([main,file],async()=>{
  const context=Object.freeze({keyRef,workspaceId,pin,purpose:'ssss-checkpoint-witness-v1'});
  if(await authorizeCustody(context)!==true)throw Error('Checkpoint witness custody denied');
  await loadSecrets(brain,{requireReady:true});
  const password=secretsPassword();if(!password)throw Error('Auth locked');
  const data=await read(file,password);
  const record=Object.hasOwn(data.keys,keyRef)?data.keys[keyRef]:null;
  if(!record||record.workspaceId!==workspaceId)throw Error('Witness key unavailable');
  const privateKey=crypto.createPrivateKey(record.key),info=publicInfo(privateKey);
  if(info.pin!==pin)throw Error('Witness key pin mismatch');
  return callback(privateKey,info.publicKey);
 });
}
