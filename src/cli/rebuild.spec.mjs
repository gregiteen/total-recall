import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import cli, { runRebuild, compileRegisteredProjects, prepareLocalCliIndex } from './rebuild.mjs';

describe('rebuild.mjs', () => {
  it('exports default', () => {
    expect(cli).toBeDefined();
  });
  it('exports runRebuild', () => {
    expect(runRebuild).toBeDefined();
  });
});

describe('local CLI index preparation',()=>{
 it('targets only the selected derived directory and does not rebuild the vault',async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'tr-cli-prepare-'));
  const derived=path.join(root,'skills','total-recall','memory-derived');
  fs.mkdirSync(derived,{recursive:true});
  vi.stubEnv('AGENT_DIR',root);
  try{
   const build=vi.fn(async()=>({total:2,built:2,skipped:0,failed:0}));
   expect(await prepareLocalCliIndex({layer:'project',force:true,build})).toMatchObject({built:2});
   expect(build).toHaveBeenCalledWith({derivedDir:derived,projectRoot:root,localOnly:true,semantic:true,force:true});
   expect(fs.readdirSync(path.join(root,'skills','total-recall'))).toEqual(['memory-derived']);
  }finally{vi.unstubAllEnvs();fs.rmSync(root,{recursive:true,force:true});}
 });
});

describe('compileRegisteredProjects', () => {
  const brain = (name, kind = 'project', exists = true) => ({ name, kind, exists, brainDir: `/repos/${name}/.agent/skills/total-recall` });

  it('compiles every existing project brain and skips the global one', async () => {
    const calls = [];
    const failed = await compileRegisteredProjects({
      brains: [brain('global', 'global'), brain('app-one'), brain('gone', 'project', false), brain('app-two')],
      compile: async (opts) => { calls.push(opts); return { skipped: false, skillsInjected: 2 }; },
    });
    expect(failed).toBe(0);
    expect(calls.map((c) => c.vaultDir)).toEqual([
      '/repos/app-one/.agent/skills/total-recall/memory-vault',
      '/repos/app-two/.agent/skills/total-recall/memory-vault',
    ]);
    expect(calls[0].skillsDir).toBe('/repos/app-one/.agent/skills');
    // The surface belongs at the PROJECT ROOT, not in `.agent/`. This assertion
    // previously expected '/repos/app-one/.agent/INSTRUCTIONS.md', which encoded
    // the bug: a surface written there is never read by any harness, so the real
    // `<root>/INSTRUCTIONS.md` stayed frozen while the rebuild reported
    // "0 drift". `skillsDir` above stays under `.agent/` -- only the surface moves.
    expect(calls[0].instructionsFile).toBe('/repos/app-one/INSTRUCTIONS.md');
  });

  it('keeps going after one project fails and reports the count', async () => {
    const failed = await compileRegisteredProjects({
      brains: [brain('bad'), brain('good')],
      compile: async ({ vaultDir }) => {
        if (vaultDir.includes('/bad/')) throw new Error('boom');
        return { skipped: true };
      },
    });
    expect(failed).toBe(1);
  });
});
