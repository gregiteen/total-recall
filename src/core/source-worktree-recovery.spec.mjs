// @vitest-environment node
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {recoverAbandonedSourceWorktrees} from './source-worktree-recovery.mjs';
const mod=new URL('./source-worktree-recovery.mjs',import.meta.url).href;
const child=`import {spawnSync} from 'node:child_process';import fs from 'node:fs';
import path from 'node:path';
import {allocateSourceWorktree,markSourceWorktreeReady} from ${JSON.stringify(mod)};
const [root,commit,mode]=process.argv.slice(1);
const stage=allocateSourceWorktree(root,commit);
if(mode!=='incomplete'){
 const git=spawnSync('git',['worktree','add','--detach',stage.candidate,commit],{cwd:root,encoding:'utf8'});
 if(git.status!==0)throw new Error(git.stderr);
 markSourceWorktreeReady(root,stage);
 if(mode==='dirty')fs.writeFileSync(path.join(stage.candidate,'file.txt'),'local work');
 if(mode==='ignored')fs.writeFileSync(path.join(stage.candidate,'ignored.txt'),'private local work');
 if(mode==='locked'){const r=spawnSync('git',['worktree','lock',stage.candidate],{cwd:root});if(r.status!==0)throw new Error('lock failed');}
}
console.log(JSON.stringify(stage));`;
describe('verified source staging worktree recovery',()=>{
 let tmp,root,commit;
 const git=(...args)=>{const r=spawnSync('git',args,{cwd:root,encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'fixture',GIT_AUTHOR_EMAIL:'fixture@example.test',GIT_COMMITTER_NAME:'fixture',GIT_COMMITTER_EMAIL:'fixture@example.test'}});if(r.status!==0)throw new Error(r.stderr);return r.stdout.trim();};
 const make=mode=>{const r=spawnSync(process.execPath,['--input-type=module','-e',child,root,commit,mode],{encoding:'utf8'});expect(r.status,r.stderr).toBe(0);return JSON.parse(r.stdout);};
 beforeEach(()=>{tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-source-recover-')));root=path.join(tmp,'repo');fs.mkdirSync(root);git('init','-q','-b','main');fs.writeFileSync(path.join(root,'file.txt'),'initial');fs.writeFileSync(path.join(root,'.gitignore'),'ignored.txt\n');git('add','.');git('commit','-qm','fixture');commit=git('rev-parse','HEAD');});
 afterEach(()=>fs.rmSync(tmp,{recursive:true,force:true}));
 it('removes a completed abandoned clean staging checkout but never another worktree',()=>{
   const clean=make('clean'), unrelated=path.join(tmp,'unrelated');
   git('worktree','add','--detach',unrelated,commit);
   expect(recoverAbandonedSourceWorktrees(root)).toEqual({removed:[clean.container],retained:[]});
   expect(fs.existsSync(clean.container)).toBe(false);
   expect(git('worktree','list')).toContain(unrelated);
   expect(git('rev-parse','HEAD')).toBe(commit);
 });
 it('preserves modified, ignored-file, locked and incomplete worktrees',()=>{
   const dirty=make('dirty'),ignored=make('ignored'),locked=make('locked'),incomplete=make('incomplete');
   const result=recoverAbandonedSourceWorktrees(root);
   expect(result.removed).toEqual([]);
   expect(result.retained.map(x=>x.container).sort()).toEqual([dirty,ignored,locked,incomplete].map(x=>x.container).sort());
   expect(fs.readFileSync(path.join(dirty.candidate,'file.txt'),'utf8')).toBe('local work');
   expect(fs.readFileSync(path.join(ignored.candidate,'ignored.txt'),'utf8')).toBe('private local work');
   expect(git('worktree','list')).toContain(locked.candidate);
 });
});
