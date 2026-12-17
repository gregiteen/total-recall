import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { installPlugin } from './plugin-store.mjs';
import { globalPluginsDir } from './plugin-loader.mjs';
import { readPluginRecord } from './plugin-store.mjs';
import { checkPlugin } from './plugin-updates.mjs';
import { writeFixturePlugin } from './testing/plugin-fixture.mjs';

describe('exact Git plugin install', () => {
  let root, repo, oldAgent, first, latest;
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  const options = () => ({ projectRoot: root, recompile: false, installDependencies: async () => ({ installed:false, reason:'fixture' }) });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-pin-'));
    oldAgent = process.env._TR_TEST_AGENT_DIR;
    process.env._TR_TEST_AGENT_DIR = path.join(root,'agent');
    repo = path.join(root,'fixture.git');
    fs.mkdirSync(repo);
    git('init','--initial-branch=main');
    git('config','user.name','Fixture'); git('config','user.email','fixture@example.invalid');
    const commit = version => {
      writeFixturePlugin(repo, { id:'pin-fixture', name:'Pinned fixture', description:'Exact Git commit fixture', version });
      git('add','.'); git('commit','-m',version);
      return git('rev-parse','HEAD');
    };
    first=commit('1.0.0'); latest=commit('2.0.0');
  });
  afterEach(() => {
    if(oldAgent===undefined) delete process.env._TR_TEST_AGENT_DIR; else process.env._TR_TEST_AGENT_DIR=oldAgent;
    fs.rmSync(root,{recursive:true,force:true});
  });
  it('installs the reviewed commit, not the advanced HEAD, and keeps the recorded pin',async()=>{
    const result=await installPlugin(repo,{...options(),commit:first});
    expect(result.plugin.version).toBe('1.0.0');
    expect(result.source).toMatchObject({kind:'git',ref:repo,commit:first,pinned:true});
    const record=readPluginRecord({id:'pin-fixture',scope:'global',pluginsDir:globalPluginsDir()});
    expect(record.frontmatter.source).toMatchObject({commit:first,pinned:true});
    expect(await checkPlugin({id:'pin-fixture',source:result.source})).toMatchObject({status:'pinned',commit:first});
  });
  it('rejects unavailable or malformed pins before replacing a working install',async()=>{
    const initial=await installPlugin(repo,options());
    expect(initial.source.commit).toBe(latest);
    for(const commit of ['main','0'.repeat(40)]){
      await expect(installPlugin(repo,{...options(),replace:true,commit})).rejects.toThrow(/commit|fetch/i);
      const data=JSON.parse(fs.readFileSync(path.join(globalPluginsDir(),'pin-fixture','plugin.json'),'utf8'));
      expect(data.version).toBe('2.0.0');
    }
  });
  it('replaces only the exact reviewed modified Git installation and retains its prior bytes', async () => {
    await installPlugin(repo, {...options(), commit:first});
    const dir=path.join(globalPluginsDir(),'pin-fixture');
    const manifest=path.join(dir,'plugin.json');
    fs.appendFileSync(manifest,'\n');
    const reviewed=fs.readFileSync(manifest);
    const { hashPluginDir }=await import('./plugin-bundle.mjs');
    const sha=hashPluginDir(dir).sha256;
    await expect(installPlugin(repo,{...options(),replace:true,commit:latest})).rejects.toThrow(/local changes/);
    await expect(installPlugin(repo,{...options(),replace:true,commit:latest,reviewedInstalledSha256:'0'.repeat(64)})).rejects.toThrow(/reviewed/i);
    expect(fs.readFileSync(manifest)).toEqual(reviewed);
    const result=await installPlugin(repo,{...options(),replace:true,commit:latest,reviewedInstalledSha256:sha});
    expect(result.source).toMatchObject({commit:latest,pinned:true});
    expect(result.plugin.version).toBe('2.0.0');
    expect(fs.readFileSync(path.join(result.previousDirectory,'plugin.json'))).toEqual(reviewed);
  });
  it('refuses reviewed replacement when the current bytes change during staging', async () => {
    await installPlugin(repo,{...options(),commit:first});
    const dir=path.join(globalPluginsDir(),'pin-fixture');
    const manifest=path.join(dir,'plugin.json');
    fs.appendFileSync(manifest,'\n');
    const { hashPluginDir }=await import('./plugin-bundle.mjs');
    const sha=hashPluginDir(dir).sha256;
    await expect(installPlugin(repo,{...options(),replace:true,commit:latest,reviewedInstalledSha256:sha,
      installDependencies:async()=>{fs.appendFileSync(manifest,' ');return {installed:false,reason:'fixture'};}})).rejects.toThrow(/reviewed/i);
    expect(JSON.parse(fs.readFileSync(manifest,'utf8')).version).toBe('1.0.0');
  });
  it('requires an explicit pinned manual same-origin replacement', async () => {
    await installPlugin(repo,{...options(),commit:first});
    const dir=path.join(globalPluginsDir(),'pin-fixture');
    const {hashPluginDir}=await import('./plugin-bundle.mjs');
    const reviewedInstalledSha256=hashPluginDir(dir).sha256;
    for(const overrides of [{replace:false},{commit:undefined},{automatic:true}]){
      await expect(installPlugin(repo,{...options(),commit:latest,replace:true,reviewedInstalledSha256,...overrides})).rejects.toThrow(/Reviewed replacement/);
    }
    expect(JSON.parse(fs.readFileSync(path.join(dir,'plugin.json'),'utf8')).version).toBe('1.0.0');
  });
  it('rejects a pin on a non-Git source',async()=>{
    await expect(installPlugin('git',{...options(),commit:first})).rejects.toThrow(/Git source/i);
    expect(fs.existsSync(path.join(globalPluginsDir(),'git'))).toBe(false);
  });
});
