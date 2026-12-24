import { describe, it, expect } from 'vitest';
import { commandLibraryRows, renderCommandLibrary } from './cli-library.mjs';
import { harvestAllCliVerbs } from './cli-semantic-index.mjs';

const catalog = {
 fingerprint:'fixture',
 plugins:[{id:'example',name:'Example',valid:true,callable:true,namespace:'example',description:'Example tools',activation:{enabled:true,state:'active'},declaration:{cli:{alias:'eg'}}}],
 commands:[{plugin:'example',namespace:'example',name:'list',command:'total-recall example list',description:'Read examples',effect:'read',callable:true,args:[]}],
 composedCommands:[{name:'my-start',command:'total-recall my-start',scope:'project',description:'Show my priorities',risk:'read'}],
 capabilities:[{id:'composed:my-start',kind:'composed',name:'my-start',command:'total-recall my-start',usage:'total-recall my-start',scope:'project',description:'Show my priorities',effect:'read',callable:true,activation:{enabled:true,state:'active'}}],
};
describe('regular unified CLI library',()=>{
 it('lists core, plugin namespaces, plugin operations and scoped composed commands together',()=>{
  const rows=commandLibraryRows(catalog);
  for(const command of ['total-recall cli','total-recall recall','total-recall example','total-recall example list','total-recall my-start']) expect(rows.some(row=>row.command===command),command).toBe(true);
  expect(new Set(rows.map(row=>row.command)).size).toBe(rows.length);
  const text=renderCommandLibrary(rows);
  expect(text).toContain('total-recall my-start'); expect(text).toContain('Show my priorities');
  expect(text).toContain('total-recall example list');
 });
 it('keeps plugin filtering, inactive commands and scope metadata explicit',()=>{
  const inactive=structuredClone(catalog); inactive.capabilities[0].callable=false; inactive.capabilities[0].activation.enabled=false;
  expect(commandLibraryRows(inactive).find(row=>row.command==='total-recall my-start')).toMatchObject({callable:false,scope:'project'});
  expect(renderCommandLibrary(commandLibraryRows(inactive))).toContain('inactive');
  expect(commandLibraryRows(catalog,{pluginId:'example'}).every(row=>row.plugin==='example')).toBe(true);
 });
 it('does not drop commands from semantic harvesting when they appear only in the displayed operation list',()=>{
  const verbs=harvestAllCliVerbs({catalog});
  for(const command of ['total-recall example list','total-recall my-start']) expect(verbs.some(row=>row.verb===command),command).toBe(true);
 });
});
