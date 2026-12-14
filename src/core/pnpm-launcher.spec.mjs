// @vitest-environment node
import {it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pnpmLaunchSpec,packageManagerSpawnSync} from './pnpm-launcher.mjs';
it('recognizes only the installed pnpm 12 shim, preserves argv, and leaves native/other commands unchanged',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'tr-pnpm-launch-'));
  try{
    const pkg=path.join(tmp,'pkg'), bin=path.join(tmp,'bin');fs.mkdirSync(pkg);fs.mkdirSync(bin);
    const shim=path.join(pkg,'pnpm'),entry=path.join(bin,'pnpm');
    fs.writeFileSync(shim,"# pnpm's native binary replaces this file during installation\nprintf '%s\\n' \"$1\"\n",{mode:0o700});
    fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({name:'pnpm',version:'12.29.0',bin:{pnpm:'pnpm'}}));
    fs.symlinkSync(shim,entry);
    const options={env:{...process.env,PATH:bin},cwd:tmp,encoding:'utf8'};
    const args=['x; echo unsafe'];
    expect(pnpmLaunchSpec('pnpm',args,options)).toEqual({command:'/bin/sh',args:[entry,...args]});
    expect(packageManagerSpawnSync('pnpm',args,options)).toMatchObject({status:0,stdout:args[0]+'\n'});
    fs.writeFileSync(shim,'#!/bin/sh\nexit 0\n');
    expect(pnpmLaunchSpec('pnpm',args,options)).toEqual({command:'pnpm',args});
    expect(pnpmLaunchSpec('npm',args,options)).toEqual({command:'npm',args});
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
