import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

vi.mock('./embeddings.mjs', async importOriginal => ({
  ...await importOriginal(),
  getEmbedding: vi.fn(async text => {
    const vector = new Array(768).fill(0);
    const isRemember = text.startsWith('total-recall remember:') || text === 'remember facts in vault';
    vector[isRemember ? 0 : 1] = 1;
    return vector;
  }),
}));

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  harvestAllCliVerbs,
  hashVerb,
  buildCliSemanticIndex,
  loadCliSemanticIndex,
  queryCliSemanticIndex
} from './cli-semantic-index.mjs';

let tempDir;

describe('CLI Semantic Index', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-cli-index-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('harvests built-in core commands and discovered plugins', () => {
    const verbs = harvestAllCliVerbs({ projectRoot: process.cwd() });
    expect(verbs.length).toBeGreaterThan(100);

    const rememberVerb = verbs.find(v => v.id === 'core:remember');
    expect(rememberVerb).toBeDefined();
    expect(rememberVerb.verb).toBe('total-recall remember');
    expect(rememberVerb.category).toBe('core');
    expect(rememberVerb.hash).toBeDefined();
  });

  it('computes deterministic hash for verbs', () => {
    const v1 = { id: 'test', verb: 'total-recall test', description: 'Desc', usage: 'Usage' };
    const v2 = { id: 'test', verb: 'total-recall test', description: 'Desc', usage: 'Usage' };
    expect(hashVerb(v1)).toBe(hashVerb(v2));
  });

  it('builds the semantic index and skips unchanged verbs', async () => {
    // Both builds read one snapshot: the live inventory changes whenever another
    // session edits a plugin manifest, and that must not fail this test.
    const snapshot = harvestAllCliVerbs({ projectRoot: process.cwd() });
    const harvest = () => snapshot;
    const firstBuild = await buildCliSemanticIndex({
      derivedDir: tempDir,
      projectRoot: process.cwd(),
      force: true,
      harvest
    });
    expect(firstBuild.total).toBeGreaterThan(100);
    expect(firstBuild.built).toBeGreaterThan(0);

    const index = loadCliSemanticIndex(tempDir);
    expect(index).toBeDefined();
    expect(index.verbs.length).toBe(firstBuild.total);

    // Second build without force should skip all unchanged
    const secondBuild = await buildCliSemanticIndex({
      derivedDir: tempDir,
      projectRoot: process.cwd(),
      force: false,
      harvest
    });
    expect(secondBuild.skipped).toBe(firstBuild.total);
    expect(secondBuild.built).toBe(0);
  });

  it('rebuilds only the verb whose content changed', async () => {
    const snapshot = harvestAllCliVerbs({ projectRoot: process.cwd() });
    await buildCliSemanticIndex({ derivedDir: tempDir, force: true, harvest: () => snapshot });
    const changed = snapshot.map((verb, i) => (i === 0 ? { ...verb, hash: 'changed' } : verb));
    const rebuilt = await buildCliSemanticIndex({ derivedDir: tempDir, force: false, harvest: () => changed });
    expect(rebuilt.built).toBe(1);
    expect(rebuilt.skipped).toBe(snapshot.length - 1);
  });

  it('prepares the canonical local index and reuses only matching revisions and texts',async()=>{
    const {createLocalCliDenseRanker}=await import('./cli-language-embeddings.mjs');
    const vec=Array.from({length:768},(_,i)=>i===0?1:0);
    const first={id:'core:a',verb:'total-recall a',description:'First',usage:'a'};
    const second={id:'core:b',verb:'total-recall b',description:'Second',usage:'b'};
    const sample=[first,second].map(v=>({...v,hash:hashVerb(v)}));
    let revision='r1';
    const provider={resolve:async()=>({name:'fixture',revision}),embedBatch:vi.fn(async texts=>texts.map(()=>vec))};
    const args={derivedDir:tempDir,localOnly:true,localProvider:provider,harvest:()=>sample};
    await buildCliSemanticIndex({derivedDir:tempDir,harvest:()=>sample}); // legacy vectors have no revision
    expect(await buildCliSemanticIndex(args)).toMatchObject({built:2,skipped:0});
    const index=loadCliSemanticIndex(tempDir);
    expect(index.verbs[0].embeddingIdentity).toMatchObject({provider:'ollama',name:'fixture',revision:'r1'});
    const newProcess=createLocalCliDenseRanker(provider);
    const warm=await newProcess('query',sample,{index});
    expect(warm).toMatchObject({cacheMisses:0,indexHits:2});
    const changed=[sample[0],{...sample[1],description:'Changed text'}];
    expect(await buildCliSemanticIndex({...args,harvest:()=>changed})).toMatchObject({built:1,skipped:1});
    revision='r2';
    expect(await buildCliSemanticIndex(args)).toMatchObject({built:2,skipped:0});
    expect(loadCliSemanticIndex(tempDir).verbs.every(v=>v.embeddingIdentity.revision==='r2')).toBe(true);
    await buildCliSemanticIndex({derivedDir:tempDir,harvest:()=>sample,semantic:false,force:true});
    expect(loadCliSemanticIndex(tempDir).verbs.every(v=>v.embeddingIdentity.revision==='r2')).toBe(true);
  });

  it('never compares stamped CLI vectors against an unverified or different model',async()=>{
    const row={id:'core:a',verb:'total-recall a',description:'First',usage:'a',hash:'one'};
    const sample=[row],vec=Array.from({length:768},(_,i)=>i===0?1:0);
    const provider={resolve:async()=>({name:'fixture',revision:'r1'}),embedBatch:async texts=>texts.map(()=>vec)};
    await buildCliSemanticIndex({derivedDir:tempDir,localOnly:true,localProvider:provider,harvest:()=>sample});
    const args={derivedDir:tempDir,harvest:()=>sample,minScore:0,queryEmbedding:vec};
    expect((await queryCliSemanticIndex('first',args))[0].vectorScore).toBeNull();
    expect((await queryCliSemanticIndex('first',{...args,queryEmbeddingIdentity:{name:'fixture',revision:'r2'}}))[0].vectorScore).toBeNull();
    expect((await queryCliSemanticIndex('first',{...args,queryEmbeddingIdentity:{name:'fixture',revision:'r1'}}))[0].vectorScore).toBe(1);
    const hosted=vi.fn(async()=>vec);
    expect((await queryCliSemanticIndex('first',{...args,queryEmbedding:undefined,localQueryProvider:{resolve:async()=>{throw Error('offline')}},embed:hosted}))[0].vectorScore).toBeNull();
    expect(hosted).not.toHaveBeenCalled();
  });

  it('does not publish a partial index after a model revision changes',async()=>{
    const row={id:'core:a',verb:'total-recall a',description:'First',usage:'a',hash:'one'};
    const sample=[row];
    const vec=Array.from({length:768},(_,i)=>i===0?1:0);
    let revision='r1',switchOnEmbed=false;
    const provider={resolve:async()=>({name:'fixture',revision}),embedBatch:async texts=>{
      if(switchOnEmbed)revision='r2';
      return texts.map(()=>vec);
    }};
    const args={derivedDir:tempDir,localOnly:true,localProvider:provider,harvest:()=>sample};
    await buildCliSemanticIndex(args);
    const target=path.join(tempDir,'cli-semantic-index.json'),before=fs.readFileSync(target,'utf8');
    switchOnEmbed=true;
    await expect(buildCliSemanticIndex({...args,force:true})).rejects.toThrow('model changed');
    expect(fs.readFileSync(target,'utf8')).toBe(before);
  });

  it('queries the semantic index with hybrid search', async () => {
    await buildCliSemanticIndex({
      derivedDir: tempDir,
      projectRoot: process.cwd(),
      force: true
    });

    const results = await queryCliSemanticIndex('remember facts in vault', {
      derivedDir: tempDir,
      limit: 5
    });

    expect(results.length).toBeGreaterThan(0);
    const topResult = results[0];
    expect(topResult.verb).toBe('total-recall remember');
    expect(topResult.score).toBeGreaterThan(0.3);
  });

  it('gracefully falls back to keyword matching when the embedding provider is unavailable', async () => {
    // R-37: no environment kill switch exists. Provider outage is simulated by
    // injecting an `embed` that throws on the query, exactly how a failed
    // provider surfaces. Build a real index first so the query has vectors to
    // fall back from.
    const snapshot = harvestAllCliVerbs({ projectRoot: process.cwd() });
    await buildCliSemanticIndex({ derivedDir: tempDir, projectRoot: process.cwd(), force: true, harvest: () => snapshot });
    const failingEmbed = vi.fn(async () => { throw new Error('no embedding provider available'); });
    const results = await queryCliSemanticIndex('daemon worker status', {
      derivedDir: tempDir,
      limit: 5,
      embed: failingEmbed,
    });
    expect(failingEmbed).toHaveBeenCalled();
    expect(results.length).toBeGreaterThan(0);
    const daemonResult = results.find(r => r.name === 'daemon');
    expect(daemonResult).toBeDefined();
    // The fallback is labelled: lexical scoring, no vector score.
    expect(daemonResult.vectorScore).toBeNull();
  });

  it('uses current command metadata and skips query embedding for a lexical-only index', async () => {
    const verb = { id: 'core:status', name: 'status', verb: 'total-recall status', description: 'Old daemon status.' };
    const old = { ...verb, hash: hashVerb(verb) };
    const retired = { ...old, id: 'plugin:retired:status', verb: 'total-recall retired status' };
    await buildCliSemanticIndex({ derivedDir: tempDir, semantic: false, harvest: () => [old, retired] });
    const updated = { ...verb, description: 'Current daemon status.' };
    updated.hash = hashVerb(updated);
    const embed = vi.fn(async () => new Array(768).fill(.2));
    const results = await queryCliSemanticIndex('status', { derivedDir: tempDir, harvest: () => [updated], embed });
    expect(embed).not.toHaveBeenCalled();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ description: 'Current daemon status.', vectorScore: null });
  });

  it('preserves existing 768-dim embeddings when rebuilt with force:true and semantic:false', async () => {
    const verb = { id: 'core:status', name: 'status', verb: 'total-recall status', description: 'Status.' };
    const sample = [{ ...verb, hash: hashVerb(verb) }];
    await buildCliSemanticIndex({ derivedDir: tempDir, force: true, semantic: true, harvest: () => sample });
    const preserved = await buildCliSemanticIndex({ derivedDir: tempDir, force: true, semantic: false, harvest: () => sample });
    expect(preserved.skipped).toBe(sample.length);
    const loaded = loadCliSemanticIndex(tempDir);
    expect(loaded.verbs.every(v => Array.isArray(v.embedding) && v.embedding.length === 768)).toBe(true);
  });

  it('filters stop words and boosts matching namespace/subcommand segments for multi-word tasks', async () => {
    const sample = [
      { id: 'plugin:replit:deploy', name: 'deploy', namespace: 'replit', verb: 'total-recall replit deploy', description: 'Deploy a repl to cloud hosting.' },
      { id: 'plugin:release:publish', name: 'publish', namespace: 'release', verb: 'total-recall release publish', description: 'Publish packages to npm registry.' },
      { id: 'plugin:stripe:sync', name: 'sync', namespace: 'stripe', verb: 'total-recall stripe sync', description: 'Sync billing data with Stripe.' },
    ].map(v => ({ ...v, hash: hashVerb(v) }));
    const uniformVec = new Array(768).fill(0);
    uniformVec[1] = 1;
    await buildCliSemanticIndex({ derivedDir: tempDir, force: true, semantic: true, harvest: () => sample });
    const results = await queryCliSemanticIndex('we need to publish the release for our package to npm', {
      derivedDir: tempDir,
      limit: 3,
      harvest: () => sample,
      embed: async () => uniformVec,
    });
    expect(results).toHaveLength(3);
    expect(results[0].verb).toBe('total-recall release publish');
    expect(results[0].textScore).toBeGreaterThan(results[1].textScore);
  });
});

describe('formatSubcommandArgs', () => {
  it('writes declared plugin arguments as usage text, never [object Object]', async () => {
    const { formatSubcommandArgs } = await import('./cli-semantic-index.mjs');
    const usage = formatSubcommandArgs([
      { name: 'commit', type: 'string', required: true, positional: true },
      { name: 'out', flag: '--out', type: 'string' },
      { name: 'force', flag: '--force', type: 'boolean' },
      { name: 'base', flag: '--base', type: 'string', required: true },
    ]);
    expect(usage).toBe(' <commit> [--out <out>] [--force] --base <base>');
    expect(formatSubcommandArgs('<path>')).toBe(' <path>');
    expect(formatSubcommandArgs(undefined)).toBe('');
  });
});

describe('CORE_METADATA coverage', () => {
  it('provides explicit non-fallback metadata for every built-in CLI_COMMANDS entry', async () => {
    const { CLI_COMMANDS } = await import('./cli-commands.mjs');
    const verbs = harvestAllCliVerbs({ catalog: { capabilities: [] } });
    const byName = new Map(verbs.filter(v => v.kind === 'core').map(v => [v.name, v]));
    const missing = Object.keys(CLI_COMMANDS).filter(name => {
      const entry = byName.get(name);
      return !entry || entry.description === `Built-in command ${name}.`;
    });
    expect(missing).toEqual([]);
  });
});
