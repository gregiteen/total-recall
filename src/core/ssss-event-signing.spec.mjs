import { describe, it, expect, vi } from 'vitest';
import crypto from 'node:crypto';
import { ssssEventSigningPolicy, ssssNativeDocumentSigningPolicy, resolveSsssEventSigning, isAuthResolvedSsssSigning } from './ssss-event-signing.mjs';
const keys = crypto.generateKeyPairSync('ml-dsa-87');
const pin = 'sha256:' + crypto.createHash('sha256').update(keys.publicKey.export({format:'der',type:'spki'})).digest('hex');
const config = { TR_SSSS_PQ_MODE:'required', TR_SSSS_PQ_KEY_REF:'fixture', TR_SSSS_PQ_PUBLIC_KEY_SHA256:pin };
const policy = ssssEventSigningPolicy(config);
function mockAuth(key=keys.privateKey, found=true) {
  const getSecret = vi.fn(async()=>({found,value:key.export({type:'pkcs8',format:'pem'})}));
  const load = vi.fn(async (_id,name)=>name==='host-secrets-store'?{hostSecretsBrainDir:()=>'/fixture'}:{getSecret});
  return {load,getSecret};
}
describe('SSSS Auth-owned PQ signing',()=>{
  it('leaves unconfigured legacy hosts alone; partial and invalid config fail closed',async()=>{
    expect(ssssEventSigningPolicy({})).toBeNull();
    const {load}=mockAuth();
    expect(await resolveSsssEventSigning(null,{load})).toBeUndefined();
    expect(load).not.toHaveBeenCalled();
    expect(()=>ssssEventSigningPolicy({TR_SSSS_PQ_MODE:'required'})).toThrow();
    expect(()=>ssssEventSigningPolicy({...config,TR_SSSS_PQ_MODE:'off'})).toThrow();
  });
  it('loads a pinned ML-DSA-87 key only via audited Auth custody',async()=>{
    const {load,getSecret}=mockAuth();
    const signing=await resolveSsssEventSigning(policy,{load,pqSupported:true});
    expect(signing.keyId).toBe(pin);
    expect(signing.privateKey.asymmetricKeyType).toBe('ml-dsa-87');
    expect(isAuthResolvedSsssSigning(signing,policy)).toBe(true);
    expect(isAuthResolvedSsssSigning({...signing},policy)).toBe(false);
    expect(isAuthResolvedSsssSigning(signing,{...policy,ref:'other'})).toBe(false);
    expect(getSecret).toHaveBeenCalledWith('/fixture','fixture',{requireReady:true,action:'ssss-event-sign',actor:'ssss-kernel-bridge'});
    expect(load).toHaveBeenCalledWith('auth','host-secrets-store',{activeRequired:true});
  });
  it('refuses unsupported runtime, absent key, wrong key, classical key and leaking errors',async()=>{
    const {load}=mockAuth();
    await expect(resolveSsssEventSigning(policy,{load})).rejects.toThrow('does not support');
    expect(load).not.toHaveBeenCalled();
    for(const auth of [mockAuth(keys.privateKey,false),mockAuth(crypto.generateKeyPairSync('ml-dsa-87').privateKey),mockAuth(crypto.generateKeyPairSync('ed25519').privateKey)]) {
      await expect(resolveSsssEventSigning(policy,{load:auth.load,pqSupported:true})).rejects.toThrow('unavailable or does not match');
    }
    await expect(resolveSsssEventSigning(policy,{load:async()=>{throw new Error('secret-test-sentinel')},pqSupported:true})).rejects.toThrow(/^SSSS post-quantum signing key unavailable or does not match trusted pin$/);
  });
});

describe('native owner document signing policy',()=>{
  const envFor = entries => ({TR_SSSS_NATIVE_DOCUMENT_PQ_POLICIES:JSON.stringify(entries)});
  it('requires the configured owner key without blocking unrelated Auth metadata',()=>{
    const env=envFor({'media-player':policy});
    expect(ssssNativeDocumentSigningPolicy('media-player',env)).toEqual(policy);
    expect(ssssNativeDocumentSigningPolicy('auth',env)).toBeNull();
    expect(ssssEventSigningPolicy(env)).toBeNull();
  });
  it('never weakens a global required policy',()=>{
    expect(ssssNativeDocumentSigningPolicy('auth',config)).toEqual(policy);
    expect(ssssNativeDocumentSigningPolicy('auth',{...config,...envFor({'media-player':policy})})).toEqual(policy);
    expect(()=>ssssNativeDocumentSigningPolicy('media-player',{...config,...envFor({'media-player':{...policy,ref:'other'}})})).toThrow(/conflicts/);
  });
  it('rejects malformed scope declarations before any owner writes',()=>{
    for(const env of [{TR_SSSS_NATIVE_DOCUMENT_PQ_POLICIES:'{'},envFor([]),envFor({}),envFor({'media-player':{...policy,mode:'off'}}),envFor({'media-player':{ref:'bad ref',pin}}),envFor({'media-player':{ref:'valid',pin:'bad'}})]) {
      expect(()=>ssssNativeDocumentSigningPolicy('auth',env)).toThrow(/Invalid native document PQ policy/);
    }
    expect(()=>ssssNativeDocumentSigningPolicy('../escape',{})).toThrow(/Invalid native document owner/);
  });
});
