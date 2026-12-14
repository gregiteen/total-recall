/** Private, owner-created text input for synchronous application inference. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const prefix = 'application-inference-mh-';
const name = 'application-request.json';
const maxBytes = 2 * 1024 * 1024;
export function stageApplicationInputs(messages) {
  const bytes = Buffer.from(JSON.stringify({messages}));
  if (!bytes.length || bytes.length > maxBytes) throw new Error('Application inference evidence exceeds the private input limit');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),prefix));
  try { fs.writeFileSync(path.join(dir,name),bytes,{flag:'wx',mode:0o600}); return fs.realpathSync(dir); }
  catch(error) { fs.rmSync(dir,{recursive:true,force:true}); throw error; }
}
export function applicationInputs(cwd,destination) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('Invalid application inference workspace');
  const real = fs.realpathSync(cwd), st=fs.lstatSync(cwd);
  if (real!==cwd || !st.isDirectory() || st.isSymbolicLink() || (st.mode&0o077)!==0 || (process.getuid && st.uid!==process.getuid()) || path.dirname(real)!==fs.realpathSync(os.tmpdir()) || !path.basename(real).startsWith(prefix)) throw new Error('Application inference requires an owner-created private workspace');
  if (fs.readdirSync(real).join(',')!==name) throw new Error('Unexpected application inference input');
  const fd=fs.openSync(path.join(real,name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink!==1 || stat.size<1 || stat.size>maxBytes ||
        (stat.mode&0o077)!==0 || (process.getuid && stat.uid!==process.getuid())) {
      throw new Error('Invalid application inference evidence');
    }
    if(destination) {
      // Bound the allocation and read even if a concurrent writer grows the file.
      const bytes=Buffer.alloc(stat.size);
      let offset=0;
      while(offset<bytes.length) {
        const read=fs.readSync(fd,bytes,offset,bytes.length-offset,null);
        if(!read) break;
        offset+=read;
      }
      const after=fs.fstatSync(fd);
      if(offset!==stat.size || after.size!==stat.size || after.mtimeMs!==stat.mtimeMs ||
          after.ctimeMs!==stat.ctimeMs || after.nlink!==1 || (after.mode&0o077)!==0) {
        throw new Error('Application inference evidence changed');
      }
      fs.writeFileSync(path.join(destination,name),bytes,{flag:'wx',mode:0o600});
    }
  } finally {fs.closeSync(fd);}
  return real;
}
export function releaseApplicationInputs(cwd) {
  try {fs.rmSync(applicationInputs(cwd),{recursive:true,force:true});}
  catch(error) {if(error.code!=='ENOENT')throw error;}
}
