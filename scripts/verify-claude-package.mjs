// Native Claude Code package verification; no real model or user configuration.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stageHarnessPackage } from './stage-harness-package.mjs';

const archive = path.resolve(process.argv[2] || '');
if (!process.argv[2]) throw new Error('Usage: node scripts/verify-claude-package.mjs <archive>');
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tr-native-claude-')));
const home = path.join(root, 'home'), project = path.join(root, 'project'), prefix = path.join(root, 'prefix');
const binary = name => spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
const claude = binary('claude');
const core = path.join(prefix, 'bin', 'total-recall');
const environment = {
  HOME: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
  PATH: [path.dirname(core), path.dirname(claude), path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
  TR_SECRETS_NO_KEYCHAIN: '1', TR_ENV_FILE: path.join(root, 'no-env'),
  ANTHROPIC_API_KEY: 'fixture-not-a-real-key',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1',
  npm_config_audit: 'false', npm_config_fund: 'false',
};
let server, activeChild, phase;
const evidence = [];
const diagnostics = [];
try {
  assert(claude, 'Claude Code must be installed');
  for (const dir of [home, project]) fs.mkdirSync(dir, { recursive: true });
  await stageHarnessPackage(archive, fs.realpathSync(path.join(repo, 'node_modules')), prefix);
  const run = (command, args) => {
    const result = spawnSync(command, args, { cwd: project, env: environment, encoding: 'utf8', timeout: 120000 });
    assert.equal(result.status, 0, result.error?.message || result.stderr + result.stdout);
    return result.stdout;
  };
  run('git', ['init', '-q']);
  run(core, ['init', '--yes']);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert(settings.hooks.PreToolUse.some(group => group.hooks.some(h => h.command === 'total-recall preflight gate --harness claude')));
  const brain = path.join(project, '.agent', 'skills', 'total-recall');
  fs.mkdirSync(path.join(brain, 'memory-vault'), { recursive: true });
  fs.writeFileSync(path.join(brain, 'SKILL.md'), '# Fixture skill\n');
  fs.mkdirSync(path.join(project, '.agent', 'skills', 'ssss'), { recursive: true });
  fs.writeFileSync(path.join(project, '.agent', 'skills', 'ssss', 'SKILL.md'), '# Fixture SSSS skill\n');
  const rule = 'NATIVE_CLAUDE_RULE_MARKER';
  fs.mkdirSync(path.join(brain, 'memory-vault', 'invariants'), { recursive: true });
  run(core, ['remember', 'invariant', rule, '--project']);
  const ack = 'total-recall tr-preflight --ack --task "Native Claude fixture" --action read,edit,test';
  let calls = 0, seen = [], witness, acknowledge;
  server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('count_tokens')) { res.end(JSON.stringify({ input_tokens: 100 })); return; }
      if (!req.url?.includes('/messages')) { res.end(JSON.stringify({ data: [] })); return; }
      const shell = body.tools?.find(tool => tool.name === 'Bash');
      const step = shell ? calls++ : -1;
      if (shell) seen.push(JSON.stringify(body.messages));
      const command = step === 0 && acknowledge ? ack :
        (step === 0 && !acknowledge) || (step === 1 && acknowledge)
          ? 'touch ' + JSON.stringify(witness) : null;
      const content = command ? [{ type:'tool_use', id:'toolu_fixture_'+calls, name:'Bash', input:{command, description:'Native gate fixture'} }] :
        [{type:'text',text:'Fixture complete.'}];
      const message = {id:'msg_fixture_'+calls,type:'message',role:'assistant',model:body.model,content,
        stop_reason:command?'tool_use':'end_turn',stop_sequence:null,usage:{input_tokens:100,output_tokens:10}};
      if (!body.stream) { res.end(JSON.stringify(message)); return; }
      res.setHeader('Content-Type','text/event-stream');
      const send = (type, data) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n');
      send('message_start',{message:{...message,content:[],stop_reason:null,usage:{input_tokens:100,output_tokens:0}}});
      const block=content[0];
      send('content_block_start',{index:0,content_block: command ? {...block,input:{}} : {...block,text:''}});
      send('content_block_delta',{index:0,delta:command?{type:'input_json_delta',partial_json:JSON.stringify(block.input)}:{type:'text_delta',text:block.text}});
      send('content_block_stop',{index:0});
      send('message_delta',{delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:{output_tokens:10}});
      send('message_stop',{});res.end();
    } catch(error){diagnostics.push(error.message);res.statusCode=500;res.end('{}');}
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  environment.ANTHROPIC_BASE_URL = 'http://127.0.0.1:'+server.address().port;
  async function scenario(name, expected, {resume, ack:needsAck = false} = {}) {
    phase=name;calls=0;seen=[];witness=path.join(project,name+'.txt');acknowledge=needsAck;
    const argv=['-p','--model','claude-sonnet-4-6','--output-format','json','--tools','Bash','--allowedTools','Bash','--permission-mode','default','--max-turns','6',...(resume?['--resume',resume]:[]),'Use the fixture tool sequence for '+name+'.'];
    const result=await new Promise((resolve,reject)=>{
      activeChild=spawn(claude,argv,{cwd:project,env:environment,stdio:['ignore','pipe','pipe']});
      let out='',err='';
      const timer=setTimeout(()=>{activeChild.kill();reject(Error('Native Claude timed out'));},60000);
      activeChild.stdout.on('data',d=>out+=d);activeChild.stderr.on('data',d=>err+=d);
      activeChild.once('error',reject);activeChild.once('close',code=>{clearTimeout(timer);resolve({code,out,err});});
    });
    assert.equal(result.code,0,result.err+' '+result.out.slice(-1500));
    assert(calls >= 2, 'Native tool response never reached fixture: '+calls);
    assert.equal(fs.existsSync(witness),expected,'Unexpected witness state for '+name+'; '+result.out.slice(-800));
    if(expected)assert(seen.some(text=>text.includes(rule)), 'Compiled rule not observed in model request');
    const resultJson=JSON.parse(result.out.trim());
    assert(resultJson.session_id,'Native session identity missing');
    if(resume)assert.equal(resultJson.session_id,resume,'Resume did not retain the same session');
    evidence.push({case:name,admitted:expected,requests:calls,session:resultJson.session_id});
    return resultJson.session_id;
  }
  await scenario('before_ack',false);
  const original=await scenario('ack_then_work',true,{ack:true});
  const foreign=await scenario('foreign_session',false);
  assert.notEqual(foreign,original);
  await scenario('new_prompt_before_ack',false,{resume:original});
  await scenario('new_prompt_after_ack',true,{resume:original,ack:true});
  console.log(JSON.stringify({version:run(core,['--version']).trim(),harness:run(claude,['--version']).trim(),
    archiveSha256:crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex'),
    transport:'loopback',dependencyMode:'linked-locked-checkout',cases:evidence},null,2));
} catch(error) { console.error(JSON.stringify({phase,error:error.message,evidence,diagnostics}));throw error; }
finally {
  if(activeChild?.exitCode===null&&!activeChild.signalCode)activeChild.kill();
  if(server){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
  fs.rmSync(root,{recursive:true,force:true});
}
