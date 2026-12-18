import {describe,expect,it,afterEach} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseNpmPackInventory,releaseFiles} from './npm-pack-inventory.mjs';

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

describe('releaseFiles stages npm pack outside node_modules',()=>{
  let dirs=[];
  afterEach(()=>{for(const dir of dirs)fs.rmSync(dir,{recursive:true,force:true});dirs=[];});
  const plugin=()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tr-pack-release-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0',files:['cli.mjs']}));
    fs.writeFileSync(path.join(dir,'cli.mjs'),'export {}\n');
    return dir;
  };
  it('never exposes node_modules or hidden directories to npm pack',()=>{
    const dir=plugin();
    fs.mkdirSync(path.join(dir,'node_modules','dep'),{recursive:true});
    fs.writeFileSync(path.join(dir,'node_modules','dep','index.js'),'x');
    fs.mkdirSync(path.join(dir,'.agent','skills'),{recursive:true});
    fs.writeFileSync(path.join(dir,'.agent','skills','x.md'),'secret');
    let seen;
    const files=releaseFiles(dir,(command,args,options)=>{
      seen={cwd:options.cwd,args,options};
      return {status:0,stdout:JSON.stringify([{name:'fixture',files:[{path:'package.json'},{path:'cli.mjs'}]}])};
    });
    expect(files).toEqual(['cli.mjs','package.json']);
    expect(seen.cwd).not.toBe(dir);
    expect(fs.existsSync(path.join(seen.cwd,'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(seen.cwd,'.agent'))).toBe(false);
    expect(seen.args).toEqual(['pack','--dry-run','--json','--ignore-scripts']);
    expect(seen.options.timeout).toBeGreaterThan(0);
    expect(fs.existsSync(seen.cwd)).toBe(false); // staged tree removed after the run
  });
  it('fails loudly instead of hanging when npm pack times out',()=>{
    const dir=plugin();
    expect(()=>releaseFiles(dir,()=>({error:Object.assign(new Error('spawnSync timed out'),{code:'ETIMEDOUT'}),status:null,signal:'SIGTERM'})))
      .toThrow(/npm pack --dry-run failed.*timed out/);
  });
});
