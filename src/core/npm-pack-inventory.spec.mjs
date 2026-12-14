import {describe,expect,it} from 'vitest';
import {parseNpmPackInventory} from './npm-pack-inventory.mjs';

describe('npm packaging inventory compatibility',()=>{
  const entry={name:'fixture',version:'1.0.0',files:[{path:'package.json',mode:420}]};
  it('accepts npm array and npm name-keyed object output',()=>{
    expect(parseNpmPackInventory(JSON.stringify([entry]),'fixture')).toEqual(entry);
    expect(parseNpmPackInventory(JSON.stringify({fixture:entry}),'fixture')).toEqual(entry);
  });
  it('accepts a leading npm notice',()=>{
    expect(parseNpmPackInventory('npm notice\n'+JSON.stringify([entry]))).toEqual(entry);
  });
  it.each(['{}','[]','{"fixture":{"name":"fixture","files":[]}}','not json'])('rejects incomplete inventory %s',raw=>{
    expect(()=>parseNpmPackInventory(raw)).toThrow();
  });
  it('rejects wrong package and ambiguous inventory',()=>{
    expect(()=>parseNpmPackInventory(JSON.stringify({fixture:entry}),'other')).toThrow();
    expect(()=>parseNpmPackInventory(JSON.stringify([entry,entry]),'fixture')).toThrow();
  });
});
