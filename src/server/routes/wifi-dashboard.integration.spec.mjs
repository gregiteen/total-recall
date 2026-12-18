// @vitest-environment node
// Exercise the real Auth and plugin HTTP boundary; no OS adapter is callable.
import { beforeAll, afterAll, it, expect, vi } from 'vitest';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const fixture = vi.hoisted(() => ({ calls: [], stale: false }));
vi.mock('../../core/plugin-runner.mjs', async importOriginal => ({
  ...await importOriginal(),
  runPluginCommand: async (plugin, options) => {
    if (plugin.id !== 'wifi') throw new Error('Unexpected fixture plugin');
    fixture.calls.push({ subcommand: options.subcommand, args: options.args, ...(options.stdinText !== undefined ? {fixtureStdin: options.stdinText === 'wifi-test-only-credential'} : {}) });
    if (options.subcommand === 'connect') return {ok:true, output:''};
    const output = options.subcommand === 'status'
      ? {ok:true, platform:'darwin', interface:'en1', power:'on', connected:true,
        observedAt:new Date(Date.now() - (fixture.stale ? 120000 : 0)).toISOString()}
      : {ok:true, power:'off', verification:'radio-readback'};
    return {ok:true, output:JSON.stringify(output)};
  },
}));
const bundled = path.resolve(import.meta.dirname,'../../../scaffold/.agent/skills/total-recall/plugins/wifi');
let root, server, origin, readKey, narrowKey, writeKey;
beforeAll(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'tr-wifi-auth-')));
  const agent = path.join(root,'.agent');
  const brain = path.join(agent,'skills/total-recall');
  const installed = path.join(brain,'plugins/wifi');
  fs.mkdirSync(installed,{recursive:true});
  fs.cpSync(bundled,installed,{recursive:true});
  // Defense in depth: even an unmocked child must not execute the real adapter.
  fs.writeFileSync(path.join(installed,'cli.mjs'), 'throw new Error("Fixture only");\n');
  for (const [key,value] of Object.entries({
    AGENT_DIR:agent, TR_BRAIN:brain, TR_SECRETS_BRAIN:brain,
    TR_DASHBOARD_BRAIN_DIR:brain, TR_RUNTIME_PLUGINS_DIR:path.dirname(installed),
    TR_SECRETS_PASSWORD:randomBytes(32).toString('hex'), TR_SECRETS_NO_KEYCHAIN:'1',
    TR_ENV_FILE:path.join(root,'nonexistent'),
  })) vi.stubEnv(key,value);
  vi.resetModules();
  const config=await import('../../core/config.mjs');
  expect(config.brainDir).toBe(brain);
  expect(config.globalBrainDir).toBe(brain);
  const {loadPluginModule}=await import('../../core/plugin-runtime.mjs');
  const {createSessionCredentials}=await loadPluginModule('auth','session-credentials');
  await createSessionCredentials({brainDir:brain}).setDashboardPassword(randomBytes(24).toString('hex'));
  const keys=await import('../keys.mjs');
  readKey=keys.issueKey('fixture read',{scopes:['config:read','brain:global']});
  narrowKey=keys.issueKey('fixture narrow',{scopes:['memory:read']});
  writeKey=keys.issueKey('fixture write',{scopes:['config:read','config:write','brain:global']});
  const auth=await import('../auth.mjs');
  auth.enforceLogin();
  const {default:pluginsRouter}=await import('./plugins.mjs');
  const app=express().use(express.json()).use(cookieParser()).use(pluginsRouter);
  server=await new Promise((resolve,reject)=>{
    const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));
    listener.once('error',reject);
  });
  origin='http://127.0.0.1:'+server.address().port;
},60000);
afterAll(async()=>{
  if(server) await new Promise(resolve=>server.close(resolve));
  vi.unstubAllEnvs();
  if(root) fs.rmSync(root,{recursive:true,force:true});
});
const run=(subcommand,args,token,stdin)=>fetch(origin+'/api/plugins/wifi/run',{
  method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
  body:JSON.stringify({subcommand,args,brainId:'global',...(stdin!==undefined?{stdin}:{})}),
});
it('denies unauthenticated and insufficiently scoped power commands before dispatch',async()=>{
  const args=['--state','off','--interface','en1','--json'];
  expect((await run('power',args)).status).toBe(401);
  expect((await run('power',args,narrowKey.token)).status).toBe(403);
  expect((await run('power',args,readKey.token)).status).toBe(403);
  expect(fixture.calls).toEqual([]);
  const status=await run('status',['--json'],readKey.token);
  expect(status.status).toBe(200);
  expect(JSON.parse((await status.json()).output)).toMatchObject({ok:true, power:'on'});
  const power=await run('power',args,writeKey.token);
  expect(power.status).toBe(200);
  expect(JSON.parse((await power.json()).output)).toMatchObject({ok:true,power:'off',verification:'radio-readback'});
  expect(fixture.calls).toEqual([{subcommand:'status',args:['--json']},{subcommand:'power',args}]);
},60000);

it('Chromium requires confirmation and invalidates it on a stale observation',async()=>{
  fixture.calls.length=0;
  const {chromium}=await import('playwright');
  const browser=await chromium.launch({headless:true,...(process.env.TR_WIFI_BROWSER?{executablePath:process.env.TR_WIFI_BROWSER}:{})});
  try {
    const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.route('**/*',route=>route.abort());
    await page.exposeFunction('fixtureRun',async(subcommand,args)=>{
      if(!['status','power'].includes(subcommand)) throw new Error('Fixture only');
      const response=await run(subcommand,args,writeKey.token);
      if(!response.ok) throw new Error('HTTP '+response.status);
      return JSON.parse((await response.json()).output);
    });
    await page.setContent('<!doctype html><title>Wi-Fi fixture</title>');
    await page.addScriptTag({content:fs.readFileSync(path.join(bundled,'ui/home.js'),'utf8')});
    await page.evaluate(()=>{
      const home=document.createElement('tr-wifi-home');
      home.host={run:(subcommand,args)=>window.fixtureRun(subcommand,args)};
      document.body.append(home);
    });
    const toggle=page.locator('#toggle-power');
    await page.getByRole('button',{name:'Turn Off Radio',exact:true}).click();
    expect(await toggle.textContent()).toBe('Confirm: turn off Radio');
    expect(fixture.calls.filter(c=>c.subcommand==='power')).toHaveLength(0);
    fixture.stale=true;
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await page.getByText('Stale · Connected',{exact:true}).waitFor();
    expect(await toggle.isDisabled()).toBe(true);
    expect(fixture.calls.filter(c=>c.subcommand==='power')).toHaveLength(0);
    fixture.stale=false;
    await page.getByRole('button',{name:'Refresh',exact:true}).click();
    await page.getByRole('button',{name:'Turn Off Radio',exact:true}).click();
    expect(fixture.calls.filter(c=>c.subcommand==='power')).toHaveLength(0);
    await page.getByRole('button',{name:'Confirm: turn off Radio',exact:true}).click();
    await page.getByText('Verified radio power: off.',{exact:true}).waitFor();
    expect(fixture.calls.filter(c=>c.subcommand==='power')).toEqual([
      {subcommand:'power',args:['--state','off','--interface','en1','--json']}
    ]);
  } finally { fixture.stale=false; await browser.close(); }
},120000);

it('WiFi connection requires write authority and admits only declared secret stdin',async()=>{
  fixture.calls.length=0;
  const args=['--ssid','Fixture','--interface','en1','--json'];
  const secret='wifi-test-only-credential';
  expect((await run('connect',args,undefined,secret)).status).toBe(401);
  expect((await run('connect',args,readKey.token,secret)).status).toBe(403);
  expect((await run('connect',args,narrowKey.token,secret)).status).toBe(403);
  expect((await run('status',['--json'],writeKey.token,secret)).status).toBe(400);
  expect(fixture.calls).toEqual([]);
  const response=await run('connect',args,writeKey.token,secret);
  expect(response.status).toBe(200);
  const body=await response.json();
  expect(body.success).toBe(true);
  expect(JSON.stringify(body)).not.toContain(secret);
  expect(fixture.calls).toEqual([{subcommand:'connect',args,fixtureStdin:true}]);
},60000);
