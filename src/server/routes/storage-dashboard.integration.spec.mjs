// @vitest-environment node
// An isolated real Auth cookie/PAT and plugin HTTP bridge; no production credentials.
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { pluginFrameDocument, browserPluginOperations, pluginCommandTimeouts, allowedFrameCommand } from '../../../frontend/src/components/plugins/plugin-frame';
const sourceRoot = path.resolve(import.meta.dirname, '../../..');
const bundled = path.join(sourceRoot,'scaffold/.agent/skills/total-recall/plugins/storage');
const password = randomBytes(24).toString('hex');
describe('Storage authenticated native dashboard bridge', () => {
  let root, brain, server, origin, keys, browser, context, page;
  let readKey, narrowKey, writeKey;
  const command = '/api/plugins/storage/run';
  const ui = '/api/plugins/storage/ui/home?brain=global';
  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-storage-http-')));
    const agent = path.join(root,'.agent');
    brain = path.join(agent,'skills/total-recall');
    const installed = path.join(brain,'plugins/storage');
    fs.mkdirSync(installed,{recursive:true});
    fs.cpSync(bundled,installed,{recursive:true});
    vi.stubEnv('AGENT_DIR',agent);
    vi.stubEnv('TR_BRAIN',brain);
    vi.stubEnv('TR_SECRETS_BRAIN',brain);
    vi.stubEnv('TR_DASHBOARD_BRAIN_DIR',brain);
    vi.stubEnv('TR_RUNTIME_PLUGINS_DIR',path.dirname(installed));
    vi.stubEnv('TR_SECRETS_PASSWORD',randomBytes(32).toString('hex'));
    vi.stubEnv('TR_SECRETS_NO_KEYCHAIN','1');
    vi.stubEnv('TR_ENV_FILE',path.join(root,'nonexistent'));
    vi.resetModules();
    const config = await import('../../core/config.mjs');
    expect(config.brainDir).toBe(brain);
    expect(config.globalBrainDir).toBe(brain);
    const {loadPluginModule} = await import('../../core/plugin-runtime.mjs');
    const {createSessionCredentials}=await loadPluginModule('auth','session-credentials');
    await createSessionCredentials({brainDir:brain}).setDashboardPassword(password);
    keys=await import('../keys.mjs');
    readKey=keys.issueKey('fixture read',{scopes:['config:read','brain:global']});
    narrowKey=keys.issueKey('fixture narrow',{scopes:['memory:read']});
    writeKey=keys.issueKey('fixture config',{scopes:['config:read','config:write','brain:global']});
    const auth=await import('../auth.mjs');
    auth.enforceLogin();
    const {authRouter}=await import('./auth.mjs');
    const {default:pluginsRouter}=await import('./plugins.mjs');
    const app=express().use(express.json()).use(cookieParser()).use(authRouter).use(pluginsRouter);
    app.get('/fixture',(_req,res)=>res.type('html').send('<!doctype html><title>Storage test parent</title><iframe sandbox="allow-scripts" title="Storage" style="width:100%;height:800px;border:0"></iframe>'));
    server=await new Promise((resolve,reject)=>{
      const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));
      listener.once('error',reject);
    });
    origin='http://127.0.0.1:'+server.address().port;
  },60000);
  afterAll(async()=>{
    try { await context?.close(); await browser?.close(); }
    finally {
      if(server)await new Promise(resolve=>server.close(resolve));
      vi.unstubAllEnvs();
      if(root)fs.rmSync(root,{recursive:true,force:true});
    }
  });
  const request=(url,{token,body}={})=>fetch(origin+url,{
    method:body?'POST':'GET',
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})
  });
  const run=(subcommand,args=['--json'])=>({subcommand,args,brainId:'global'});
  it('requires real authorization and rejects terminal-only operations even for a write-scoped token',async()=>{
    expect((await request(ui)).status).toBe(401);
    expect((await request(command,{body:run('status')})).status).toBe(401);
    expect((await request(ui,{token:narrowKey.token})).status).toBe(403);
    expect((await request(command,{token:narrowKey.token,body:run('status')})).status).toBe(403);
    expect((await request(ui,{token:readKey.token})).status).toBe(200);
    const actual=await request(command,{token:readKey.token,body:run('status')});
    expect(actual.status).toBe(200);
    const result=await actual.json();
    expect(result.success).toBe(true);
    expect(JSON.parse(result.output)).toMatchObject({plugin:'storage',backup:false,cleanup:false,restore:false});
    const terminalOnly=['copy-drill','restore-drill','source-file-plan','directory-plan','cross-pool-drill'];
    for(const subcommand of terminalOnly){
      const flags=subcommand==='directory-plan'?['--directory',root,'--json']:subcommand==='cross-pool-drill'?['--destination',root,'--json']:subcommand==='source-file-plan'?['--file',path.join(bundled,'plugin.json'),'--json']:['--json'];
      for(const token of [readKey.token,writeKey.token]){
        expect((await request(command,{token,body:run(subcommand,flags)})).status).toBe(403);
        expect((await request(command,{token,body:run('',[subcommand,...flags])})).status).toBe(403);
      }
    }
  },60000);
  it('logs into the real Auth router, loads the installed UI via HTTP and renders a real placement result in Chromium',async()=>{
    browser=await chromium.launch({headless:true});
    context=await browser.newContext({viewport:{width:1280,height:900}});
    await context.route('**/*',route=>route.request().url().startsWith(origin+'/')?route.continue():route.abort());
    page=await context.newPage();
    await page.goto(origin+'/fixture');
    const login=await page.evaluate(async password=>{
      const r=await fetch('/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});
      return {status:r.status,body:await r.json()};
    },password);
    expect(login).toMatchObject({status:200,body:{success:true}});
    expect((await context.cookies()).find(c=>c.name==='session')?.httpOnly).toBe(true);
    const loaded=await page.evaluate(async url=>{
      const [module,details]=await Promise.all([fetch(url),fetch('/api/plugins/storage')]);
      return {status:module.status,source:await module.text(),detailsStatus:details.status,details:await details.json()};
    },ui);
    expect(loaded.status).toBe(200);
    expect(loaded.detailsStatus).toBe(200);
    expect(loaded.source).toBe(fs.readFileSync(path.join(bundled,'ui/home.js'),'utf8'));
    const manifest=JSON.parse(fs.readFileSync(path.join(bundled,'plugin.json'),'utf8'));
    const operations=browserPluginOperations({manifest,cli:manifest.cli}).map(x=>x.name);
    for(const op of ['copy-drill','restore-drill','source-file-plan','directory-plan','cross-pool-drill'])expect(operations).not.toContain(op);
    const channel=randomBytes(18).toString('hex'), permitted=new Set(operations);
    // Real browser messages, actual Core command validator, real authenticated HTTP.
    // Prevent automatic inventory/provider queries from reaching live external owners.
    await page.exposeFunction('validateStorageRequest',value=>allowedFrameCommand(value,permitted));
    await page.evaluate(({channel,html})=>{
      const iframe=document.querySelector('iframe');
      window.storageHttpEvidence=[];
      window.addEventListener('message',async e=>{
        if(e.source!==iframe.contentWindow||e.origin!=='null'||e.data?.channel!==channel||e.data.type!=='run')return;
        const data=e.data;
        const reply=(result,error)=>e.source.postMessage({channel,type:'result',requestId:data.requestId,result,error},'*');
        if(!await window.validateStorageRequest(data))return reply(undefined,'Operation unavailable');
        if(data.subcommand!=='placement-plan')return reply(undefined,'Owner unavailable in isolated fixture');
        try{
          const r=await fetch('/api/plugins/storage/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({subcommand:data.subcommand,args:data.args,brainId:'global'})});
          const payload=await r.json();
          window.storageHttpEvidence.push({status:r.status,success:payload.success,subcommand:data.subcommand});
          if(!r.ok||!payload.success)return reply(undefined,'Operation failed');
          reply(JSON.parse(payload.output));
        }catch{return reply(undefined,'Operation failed');}
      });
      iframe.srcdoc=html;
    },{channel,html:pluginFrameDocument(loaded.source,'tr-storage-home',channel,{},'storage',pluginCommandTimeouts(manifest),operations)});
    const frame=page.frameLocator('iframe');
    await frame.getByRole('button',{name:'Preview placement'}).click();
    await frame.getByText('No transfer or reclamation is authorized by this preview.',{exact:true}).waitFor({timeout:65000});
    const observed=await page.evaluate(()=>window.storageHttpEvidence);
    expect(observed).toEqual([{status:200,success:true,subcommand:'placement-plan'}]);
    expect(await page.evaluate(async()=>{await fetch('/auth/logout',{method:'POST'});return (await fetch('/api/plugins/storage/ui/home?brain=global')).status;})).toBe(401);
  },90000);
});
