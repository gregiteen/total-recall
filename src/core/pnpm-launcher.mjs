// pnpm 12 can ship an intentionally shebang-less npm bin shim. macOS
// execve returns ENOEXEC for that shim; shell execution must use argv, not
// concatenate arguments into shell code. Native binaries stay native.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function pnpmLaunchSpec(command,args,{env=process.env,cwd=process.cwd()}={}) {
  if(command!=='pnpm'||process.platform==='win32')return {command,args};
  for(const directory of (env.PATH||'').split(path.delimiter)) {
    const entry=path.resolve(cwd,directory,'pnpm');
    try {
      if(!fs.statSync(entry).isFile())continue;
      fs.accessSync(entry,fs.constants.X_OK);
    }catch{continue;}
    try {
      const real=fs.realpathSync(entry);
      const fd=fs.openSync(real,'r');
      let prefix;
      try{const buffer=Buffer.alloc(160);const size=fs.readSync(fd,buffer,0,buffer.length,0);prefix=buffer.subarray(0,size).toString('utf8');}
      finally{fs.closeSync(fd);}
      if(!prefix.startsWith("# pnpm's native binary replaces this file during installation"))return {command,args};
      const manifest=JSON.parse(fs.readFileSync(path.join(path.dirname(real),'package.json'),'utf8'));
      if(manifest.name!=='pnpm'||!/^12\.\d+\.\d+$/.test(manifest.version)||manifest.bin?.pnpm!=='pnpm')return {command,args};
      return {command:'/bin/sh',args:[entry,...args]};
    }catch{return {command,args};}
  }
  return {command,args};
}
export function packageManagerSpawnSync(command,args,options={}) {
  const spec=pnpmLaunchSpec(command,args,options);
  return spawnSync(spec.command,spec.args,options);
}
