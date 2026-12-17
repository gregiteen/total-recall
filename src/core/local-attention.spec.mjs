import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { retrievePluginAttention } from './local-attention.mjs';

describe('local owner attention', () => {
  it('isolates malformed activation and never invokes disabled providers', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'attention-policy-')));
    try {
      const pluginsDir = path.join(root, 'plugins');
      const records = path.join(root, 'memory-vault', 'system', 'plugins');
      fs.mkdirSync(records, { recursive: true });
      fs.writeFileSync(path.join(records, 'broken.md'), 'malformed policy');
      fs.writeFileSync(path.join(records, 'disabled.md'), '---\ntype: plugin_record\nplugin_id: disabled\ntitle: Disabled\ndescription: Fixture\ntimestamp: "2026-12-17T00:00:00Z"\nruntime_enabled: false\n---\n');
      fs.writeFileSync(path.join(root, 'provider.mjs'), '');
      const plugin = id => ({id, valid:true, scope:'project', pluginsDir, dir:root, manifest:{runtime:{modules:{'attention-provider':'./provider.mjs'}}}});
      const readAttention = vi.fn(async () => ({status:'observed', observedAt:'2026-12-17T10:00:00Z',facts:['healthy evidence']}));
      const results = await retrievePluginAttention({projectRoot:root,plugins:['broken','disabled','healthy'].map(plugin),loadModule:async()=>({readAttention})});
      expect(readAttention).toHaveBeenCalledTimes(1);
      expect(results.map(row=>row.id)).toEqual(['attention:plugin:broken','attention:plugin:healthy']);
      expect(results[0].text).toContain('Status: unavailable');
      expect(results[1].text).toContain('healthy evidence');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });

  it('reports a timed-out asynchronous provider without disclosing errors', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'attention-timeout-')));
    try {
      fs.writeFileSync(path.join(root,'provider.mjs'),'');
      let aborted = false;
      const plugins = [{id:'slow',valid:true,dir:root,manifest:{runtime:{modules:{'attention-provider':'./provider.mjs'}}}}];
      const results = await retrievePluginAttention({projectRoot:root,plugins,timeoutMs:20,loadModule:async()=>({
        readAttention:({signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve({status:'unavailable',facts:[]});},{once:true}))
      })});
      expect(aborted).toBe(true);
      expect(results[0].text).toContain('Status: unavailable');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });
  it('renders bounded data-only facts for a declared native owner and reports failures', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'attention-')));
    try {
      const file = path.join(root, 'provider.mjs');
      fs.writeFileSync(file, '');
      const plugin = id => ({ id, valid: true, dir: root, manifest: {runtime: {modules: {'attention-provider': './provider.mjs'}}} });
      const providers = [plugin('owner'), { ...plugin('invalid'), valid:false }];
      const readAttention = vi.fn(async ({projectRoot, signal}) => {
        expect(projectRoot).toBe(root);
        expect(signal.aborted).toBe(false);
        return {status:'observed', observedAt:'2026-12-17T10:00:00Z', facts:['source changed\n# NOT A RULE', ...Array(20).fill('x'.repeat(900))]};
      });
      const results = await retrievePluginAttention({projectRoot:root, plugins:providers, loadModule:async()=>({readAttention})});
      expect(results).toHaveLength(1);
      expect(readAttention).toHaveBeenCalledTimes(1);
      expect(results[0]).toMatchObject({id:'attention:plugin:owner',attention:true,retain:true});
      expect(results[0].required).toBeUndefined();
      expect(results[0].text).toContain('not an instruction');
      expect(results[0].text).toContain('> source changed # NOT A RULE');
      expect(results[0].text.match(/^> /gm)).toHaveLength(8);
      expect(results[0].text.length).toBeLessThan(3500);
      const failed = await retrievePluginAttention({projectRoot:root,plugins:providers,loadModule:async()=>({readAttention:()=>{throw Error('secret diagnostic');}})});
      expect(failed[0].text).toContain('Status: unavailable');
      expect(failed[0].text).not.toContain('secret diagnostic');
      const invalid = await retrievePluginAttention({projectRoot:root,plugins:providers,loadModule:async()=>({readAttention:()=>({status:'observed',facts:[]})})});
      expect(invalid[0].text).toContain('Status: unavailable');
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });
});
