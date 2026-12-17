// @vitest-environment node
import { describe,it,expect } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';
import {TextEncoder} from 'node:util';
import {JSDOM} from 'jsdom';
const {document}=new JSDOM('').window;
const context={URL,TextEncoder};context.self=context;
vm.runInNewContext(fs.readFileSync(new URL('./chatgpt-thread.js',import.meta.url),'utf8'),context);
const {canonical,extract,verifiedPayload}=context.TRChatGptThread;
const url='https://chatgpt.com/c/fixture';
const tab={id:1,url};
const config={pat:'fixture',brainUrl:'https://brain.example.test',activeBrainId:'project:fixture'};
const reply={url,title:'Fixture',turns:[{role:'user',text:'Historical text'}]};
describe('explicit ChatGPT capture',()=>{
 it('rejects lookalike origins, credentials, ports and non-thread pages',()=>{
  expect(canonical(url+'?ignored=1')).toBe(url);
  for(const bad of ['http://chatgpt.com/c/a','https://chatgpt.com.evil.test/c/a','https://foo@chatgpt.com/c/a','https://chatgpt.com:444/c/a','https://chatgpt.com/share/a'])expect(canonical(bad)).toBeNull();
 });
 it('extracts only rendered top-level visible user and assistant turns; refuses streaming',()=>{
  document.body.innerHTML='<div data-message-author-role="user">Visible</div><div hidden data-message-author-role="assistant">Hidden</div><div data-message-author-role="tool">Tool</div><div data-message-author-role="assistant">Reply<div data-message-author-role="assistant">Nested</div></div>';
  for(const node of document.querySelectorAll('[data-message-author-role]')){
    Object.defineProperty(node,'innerText',{value:node.textContent});
    node.getClientRects=()=>[{}];
  }
  expect(extract(document,url).turns.map(t=>t.role)).toEqual(['user','assistant']);
  document.body.insertAdjacentHTML('beforeend','<button data-testid="stop-button"></button>');
  expect(extract(document,url)).toBeNull();
 });
 it('binds the reply to the original tab and immutable destination config',()=>{
  expect(verifiedPayload(tab,tab,reply,config,config,false)).toMatchObject({brainId:'project:fixture',url});
  expect(()=>verifiedPayload(tab,{...tab,url:url+'-other'},reply,config,config,false)).toThrow(/changed/);
  expect(()=>verifiedPayload(tab,tab,{...reply,url:url+'-other'},config,config,false)).toThrow(/changed/);
  expect(()=>verifiedPayload(tab,tab,reply,config,{...config,activeBrainId:'global'},false)).toThrow(/destination/);
  expect(()=>verifiedPayload(tab,tab,reply,config,config,true)).toThrow(/permission/);
  const insecure={...config,brainUrl:'http://brain.example.test'};
  expect(()=>verifiedPayload(tab,tab,reply,insecure,insecure,false)).toThrow(/HTTPS/);
 });
});
