import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { requireReleaseReceipt } from './release-receipt-gate.mjs';
const dirs=[];
afterEach(()=>{for(const dir of dirs.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
function root(config){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tr-receipt-gate-'));dirs.push(dir);
  const p=path.join(dir,'.agent/skills/code-quality');fs.mkdirSync(p,{recursive:true});
  fs.writeFileSync(path.join(p,'config.json'),JSON.stringify(config));return dir;
}
const id='cq-11111111-2222-3333-4444-555555555555';
const env={TR_CODE_QUALITY_RELEASE_RECEIPT:id};
const binding={schema:1,ok:true,recorded:true,releaseQualified:true,provenance:'local-cloudroom-receipt',
  receiptId:id,revision:'a'.repeat(40),tree:'b'.repeat(40),receiptSha256:'c'.repeat(64)};
describe('release receipt gate',()=>{
  it('keeps legacy gates when no receipt policy or explicit selection exists',()=>{
    expect(requireReleaseReceipt(root({}),{env:{},run:()=>{throw Error('unexpected call')}})).toBeNull();
  });
  it('requires a named receipt for configured Cloudroom policy',()=>{
    expect(()=>requireReleaseReceipt(root({cloudroom:{}}),{env:{}})).toThrow(/required/);
    expect(()=>requireReleaseReceipt(root({}),{env:{TR_CODE_QUALITY_RELEASE_RECEIPT:'../invalid'}})).toThrow(/required/);
  });
  it('delegates to the exact checkout owner and accepts only its recorded response',()=>{
    const dir=root({cloudroom:{}});
    expect(requireReleaseReceipt(dir,{env,run:(_exe,args,opts)=>{
      expect(opts.cwd).toBe(dir);expect(args.slice(1)).toEqual(['code-quality','report','--release-receipt',id,'--json']);
      return {status:0,stdout:JSON.stringify(binding)};
    }})).toEqual(binding);
  });
  it('fails closed for stale, unrecorded, wrong, malformed or failed responses',()=>{
    const dir=root({});
    for(const payload of [{...binding,recorded:false},{...binding,receiptId:'wrong'},{...binding,releaseQualified:false},null])
      expect(()=>requireReleaseReceipt(dir,{env,run:()=>({status:0,stdout:JSON.stringify(payload)})})).toThrow();
    for(const response of [{status:1,stdout:JSON.stringify(binding)},{status:0,stdout:'invalid'},{status:null,error:new Error('timeout')}])
      expect(()=>requireReleaseReceipt(dir,{env,run:()=>response})).toThrow();
  });
});
