import {describe,it,expect,vi,beforeEach,afterEach} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
vi.mock('./brain-updates.mjs',()=>({updateAllBrains:vi.fn()}));
vi.mock('./cli-maintenance.mjs',()=>({maintainCliSurfaces:vi.fn()}));
vi.mock('./package-auto-update.mjs',()=>({isPackageAutoUpdateEnabled:()=>true,listUpdateRoots:()=>[{root:'/registered/app'}]}));
vi.mock('./plugin-updates.mjs',()=>({updateInstalledPlugins:vi.fn().mockResolvedValue({updated:0,failed:0,results:[]})}));
vi.mock('./global-brain-updates.mjs',()=>({updateGlobalBrainPackages:vi.fn().mockResolvedValue({failed:0,results:[]})}));
vi.mock('./source-brain-updates.mjs',()=>({updateSourceBrainPackages:vi.fn().mockResolvedValue({failed:0,results:[]})}));
vi.mock('./portable-skills-maintenance.mjs',()=>({maintainPortableSkills:vi.fn().mockResolvedValue({skipped:true,failed:0,results:[]})}));
vi.mock('./release-defaults-handoff.mjs',()=>({handOffDefaultsToRelease:vi.fn().mockResolvedValue({status:'current'})}));
vi.mock('./running-server.mjs', async importOriginal => ({
  ...await importOriginal(),
  runningServerStatus: vi.fn().mockResolvedValue({ status: 'none' }),
}));
import {runAutomaticBrainUpdates,automaticUpdateStatus,startAutomaticBrainUpdates} from './automatic-brain-updates.mjs';

const temporary=[];
beforeEach(()=>{vi.spyOn(fs,'statfsSync').mockReturnValue({bavail:40*1024*1024,bsize:1024});});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const root of temporary.splice(0))fs.rmSync(root,{recursive:true,force:true});});
const brain=()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tr-automatic-'));temporary.push(dir);return dir;};
describe('daemon automatic package maintenance',()=>{
  it.each(['disk-pressure','disk-space-unavailable'])('defers on %s even with force and leaves the last receipt alone',async(reason)=>{
    const brainDir=brain(), update=vi.fn(), globalUpdate=vi.fn(), pluginUpdate=vi.fn();
    if(reason==='disk-pressure')fs.statfsSync.mockReturnValue({bavail:39*1024*1024,bsize:1024});
    else fs.statfsSync.mockImplementation(()=>{throw new Error('unavailable');});
    expect(await runAutomaticBrainUpdates({brainDir,force:true,update,globalUpdate,pluginUpdate})).toMatchObject({
      skipped:true,reason,pressure:{minimumFreeBytes:40*1024**3},
    });
    expect([update,globalUpdate,pluginUpdate].every(fn=>fn.mock.calls.length===0)).toBe(true);
    expect(fs.existsSync(path.join(brainDir,'memory-derived'))).toBe(false);
  });
  it('rechecks the volume before beginning later installer stages',async()=>{
    const globalUpdate=vi.fn();
    const update=vi.fn(async()=>{
      fs.statfsSync.mockReturnValue({bavail:1,bsize:1024});
      return {results:[{status:'updated'}]};
    });
    expect(await runAutomaticBrainUpdates({brainDir:brain(),update,globalUpdate})).toMatchObject({
      skipped:true,reason:'disk-pressure',results:[{status:'updated'}],
    });
    expect(globalUpdate).not.toHaveBeenCalled();
  });
  it('defers when the installed package volume cannot admit an update',async()=>{
    const brainDir=brain(), update=vi.fn();
    const pressure={reason:'disk-space-unavailable',freeBytes:null};
    const diskPressure=vi.fn(directory=>directory===brainDir?null:pressure);
    expect(await runAutomaticBrainUpdates({brainDir,update,diskPressure})).toMatchObject({skipped:true,pressure});
    expect(diskPressure).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });
  it('advertises installed local-only maintenance independently of the last report',()=>{
    expect(automaticUpdateStatus(brain())).toMatchObject({
      capabilities:{automaticLocalUpdate:true},last:null,
    });
  });
  it('reports a server left on an old release without counting it a failure',async()=>{
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.2'},failed:0,results:[]});
    const serverCheck=vi.fn().mockResolvedValue({status:'stale',running:'3.43.0',latest:'3.43.2',reason:'old process'});
    const report=await runAutomaticBrainUpdates({brainDir:brain(),update,compile,serverCheck});
    expect(serverCheck).toHaveBeenCalledWith(expect.objectContaining({latest:'3.43.2'}));
    expect(report.server).toMatchObject({status:'stale',running:'3.43.0'});
    expect(report.local_failed).toBe(0);
    expect(report.failed).toBe(0);
  });
  it('asks to replace a stale server after everything that moves files, with what it needs',async()=>{
    const order=[];
    const compile=vi.fn(async()=>{order.push('compile');return {ok:true,results:[]};});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.3'},failed:0,results:[]});
    const globalUpdate=vi.fn(async()=>{order.push('global');return {failed:0,results:[],root:'/global'};});
    const stale={status:'stale',url:'http://127.0.0.1:3000',running:'3.43.2',latest:'3.43.3',reason:'old process'};
    const serverCheck=vi.fn(async()=>{order.push('check');return stale;});
    const replaceServer=vi.fn(async()=>{order.push('replace');return {status:'current',running:'3.43.3',latest:'3.43.3',replacement:{method:'restart',state:'replaced',from:'3.43.2'}};});
    const dir=brain();
    const report=await runAutomaticBrainUpdates({brainDir:dir,update,compile,globalUpdate,serverCheck,replaceServer});
    expect(order).toEqual(['global','compile','check','replace']);
    expect(replaceServer).toHaveBeenCalledWith(expect.objectContaining({brainDir:dir,server:stale,globalRoot:'/global'}));
    expect(report.server).toMatchObject({status:'current',replacement:{state:'replaced'}});
    expect(report.local_failed).toBe(0);
  });
  it('leaves a server that is not stale alone',async()=>{
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.3'},failed:0,results:[]});
    const replaceServer=vi.fn();
    const serverCheck=vi.fn().mockResolvedValue({status:'current',running:'3.43.3',latest:'3.43.3'});
    await runAutomaticBrainUpdates({brainDir:brain(),update,compile,serverCheck,replaceServer});
    expect(replaceServer).not.toHaveBeenCalled();
  });
  it.each(['held','failed'])('counts a %s replacement as this machine\'s failure, so peers dispatch it again',async(state)=>{
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.3'},failed:0,results:[]});
    const serverCheck=vi.fn().mockResolvedValue({status:'stale',running:'3.43.2',latest:'3.43.3',reason:'old process'});
    const replaceServer=vi.fn().mockResolvedValue({status:'stale',running:'3.43.2',latest:'3.43.3',reason:'old process',replacement:{method:'restart',state,reason:'why'}});
    const report=await runAutomaticBrainUpdates({brainDir:brain(),update,compile,serverCheck,replaceServer});
    expect(report.local_failed).toBe(1);
    expect(report.failed).toBe(1);
  });
  it('passes a hold on to the next run',async()=>{
    const dir=brain();
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.3'},failed:0,results:[]});
    const serverCheck=vi.fn().mockResolvedValue({status:'stale',running:'3.43.2',latest:'3.43.3'});
    const held={status:'stale',running:'3.43.2',latest:'3.43.3',replacement:{method:'restart',state:'held',held_since:500}};
    const replaceServer=vi.fn().mockResolvedValue(held);
    await runAutomaticBrainUpdates({brainDir:dir,update,compile,serverCheck,replaceServer,force:true});
    await runAutomaticBrainUpdates({brainDir:dir,update,compile,serverCheck,replaceServer,force:true});
    expect(replaceServer.mock.calls[1][0].previous).toEqual(held);
  });
  it('does not count a host that cannot replace its server as failed',async()=>{
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.43.3'},failed:0,results:[]});
    const serverCheck=vi.fn().mockResolvedValue({status:'stale',running:'3.43.2',latest:'3.43.3'});
    const replaceServer=vi.fn().mockResolvedValue({status:'stale',running:'3.43.2',latest:'3.43.3',replacement:{method:'deploy',reason:'production'}});
    const report=await runAutomaticBrainUpdates({brainDir:brain(),update,compile,serverCheck,replaceServer});
    expect(report.local_failed).toBe(0);
  });
  it('retries fast for its own failures, and at the normal interval for a peer with no way to update', async () => {
    const brainDir=brain();
    const start=10000000;
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:0,results:[]});
    const meshUpdate=vi.fn().mockResolvedValue({failed:3,results:[{status:'failed',error:'Mesh peer has no configured update transport'}]});
    const first=await runAutomaticBrainUpdates({brainDir,update,compile,meshUpdate,fleet:true,now:()=>start});
    expect(first.failed).toBe(3);
    expect(first.local_failed).toBe(0);
    const tenMinutes=start+10*60*1000;
    expect((await runAutomaticBrainUpdates({brainDir,update,compile,meshUpdate,fleet:true,inspectDefaults:()=>[],now:()=>tenMinutes})).reason).toBe('throttled');
    const local=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:1,results:[]});
    const later=start+2*60*60*1000;
    expect((await runAutomaticBrainUpdates({brainDir,update:local,compile,meshUpdate,fleet:true,now:()=>later})).local_failed).toBe(1);
    const retried=await runAutomaticBrainUpdates({brainDir,update,compile,meshUpdate,fleet:true,now:()=>later+6*60*1000});
    expect(retried.reason).toBeUndefined();
  });

  it('repairs observed default drift even while a successful receipt is still fresh', async () => {
    const brainDir=brain();
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:0,results:[]});
    await runAutomaticBrainUpdates({brainDir,update,compile,now:()=>10000000});
    const result=await runAutomaticBrainUpdates({brainDir,update,compile,now:()=>10000001,
      inspectDefaults:()=>[{id:'ai-models',status:'missing'}]});
    expect(result.failed).toBe(0);
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenLastCalledWith({brainDir,dryRun:false,ensureDefaults:true,automatic:true,diskPressure:expect.any(Function)});
  });

  it('updates the shared plugin folder and counts their failures',async()=>{
    const brainDir=path.join(brain(),'.agent','skills','total-recall');
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:0,results:[]});
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const pluginUpdate=vi.fn().mockResolvedValue({updated:1,failed:1,results:[{id:'maps',status:'updated'},{id:'gone',status:'failed',error:'source missing'}]});
    const report=await runAutomaticBrainUpdates({brainDir,update,compile,pluginUpdate,now:()=>10000000});
    expect(pluginUpdate).toHaveBeenCalledWith({roots:[path.resolve(brainDir,'../../..')],automatic:true});
    expect(report.plugins.updated).toBe(1);
    expect(report.failed).toBe(1);
  });
  it('updates both package consumers, ensures defaults and persists actual failures',async()=>{
    const brainDir=brain();
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2','@gregiteen/ssss-cli':'0.11.2'},failed:1,results:[{status:'failed'}]});
    const compile=vi.fn().mockResolvedValue({ok:false,results:[{status:'failed',error:'surface'}]});
    const report=await runAutomaticBrainUpdates({brainDir,update,compile,now:()=>10000000});
    expect(update).toHaveBeenCalledWith({brainDir,dryRun:false,ensureDefaults:true,automatic:true,diskPressure:expect.any(Function)});
    expect(compile).toHaveBeenCalledWith({brainDir,force:true});
    expect(report.failed).toBe(2);
    expect(automaticUpdateStatus(brainDir).last.failed).toBe(2);
    expect((await runAutomaticBrainUpdates({brainDir,update,compile,now:()=>10000001})).reason).toBe('throttled');
    expect(update).toHaveBeenCalledTimes(1);
  });
  it('hands the default refresh to the release it just installed, before plugin updates',async()=>{
    const order=[];
    const update=vi.fn(async()=>{order.push('update');return {versions:{'total-recall-brain':'3.47.2'},failed:0,results:[]};});
    const globalUpdate=vi.fn(async()=>{order.push('global');return {failed:0,results:[{package:'total-recall-brain',status:'updated'}],root:'/global'};});
    const sourceUpdate=vi.fn(async()=>{order.push('sources');return {failed:0,results:[]};});
    const defaultsHandoff=vi.fn(async()=>{order.push('defaults');return {status:'refreshed',version:'3.47.2',from:'3.47.1',results:[]};});
    const pluginUpdate=vi.fn(async()=>{order.push('plugins');return {updated:0,failed:0,results:[]};});
    const compile=vi.fn(async()=>{order.push('compile');return {ok:true,results:[]};});
    const report=await runAutomaticBrainUpdates({brainDir:brain(),update,globalUpdate,sourceUpdate,defaultsHandoff,pluginUpdate,compile,now:()=>10000000});
    expect(order).toEqual(['update','global','sources','defaults','plugins','compile']);
    expect(defaultsHandoff).toHaveBeenCalledWith({global:{failed:0,results:[{package:'total-recall-brain',status:'updated'}],root:'/global'},sources:{failed:0,results:[]}});
    expect(report.defaults).toMatchObject({status:'refreshed',version:'3.47.2'});
    expect(report.local_failed).toBe(0);
  });
  it('compiles surfaces after a refresh even when nothing else moved',async()=>{
    const brainDir=brain();
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.47.2'},failed:0,results:[]});
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    await runAutomaticBrainUpdates({brainDir,update,compile,defaultsHandoff:async()=>({status:'current'}),force:true});
    await runAutomaticBrainUpdates({brainDir,update,compile,defaultsHandoff:async()=>({status:'current'}),force:true});
    expect(compile).toHaveBeenLastCalledWith({brainDir,force:false});
    await runAutomaticBrainUpdates({brainDir,update,compile,defaultsHandoff:async()=>({status:'refreshed',version:'3.47.2'}),force:true});
    expect(compile).toHaveBeenLastCalledWith({brainDir,force:true});
  });
  it('counts a failed handoff as this machine\'s own failure',async()=>{
    const brainDir=brain();
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.47.2'},failed:0,results:[]});
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const defaultsHandoff=async()=>({status:'failed',version:'3.47.2',from:'3.47.1',error:'update --defaults stopped: timeout'});
    const report=await runAutomaticBrainUpdates({brainDir,update,compile,defaultsHandoff,now:()=>10000000});
    expect(report.local_failed).toBe(1);
    expect(report.failed).toBe(1);
    expect(automaticUpdateStatus(brainDir).last.defaults.error).toBe('update --defaults stopped: timeout');
  });
  it('keeps peer dispatch out of the node\'s own failure count',async()=>{
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:0,results:[]});
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const meshUpdate=vi.fn().mockResolvedValue({failed:2,results:[{status:'dispatched'},{status:'dispatched'}]});
    const report=await runAutomaticBrainUpdates({brainDir:brain(),fleet:true,update,compile,meshUpdate,now:()=>10000000});
    expect(report.local_failed).toBe(0);
    expect(report.failed).toBe(2);
  });
  it('checks on boot and by elapsed time with no tasks, never overlaps and stops',async()=>{
    vi.useFakeTimers();
    let release;
    const run=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;})).mockResolvedValue({code:0});
    const maintenance=startAutomaticBrainUpdates({brainDir:brain(),intervalMs:1000,run});
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(1);
    release({code:0});await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][1]).toContain('--automatic');
    maintenance.stop();await vi.advanceTimersByTimeAsync(2000);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('reports a failed maintenance child instead of silently accepting its exit',async()=>{
    const onError=vi.fn();
    const maintenance=startAutomaticBrainUpdates({brainDir:brain(),run:async()=>({code:1,output:'npm failed'}),onError});
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith('npm failed');
    maintenance.stop();
  });
  it('counts portable skill verification failures in local maintenance',async()=>{
    const update=vi.fn().mockResolvedValue({versions:{'total-recall-brain':'3.40.2'},failed:0,results:[]});
    const compile=vi.fn().mockResolvedValue({ok:true,results:[]});
    const skillMaintenance=vi.fn().mockResolvedValue({apply:true,failed:2,results:[{status:'missing'}]});
    const brainDir=brain();
    const report=await runAutomaticBrainUpdates({brainDir,update,compile,skillMaintenance,now:()=>10000000});
    expect(skillMaintenance).toHaveBeenCalledWith({brainDir});
    expect(report.local_failed).toBe(2);
    expect(automaticUpdateStatus(brainDir).last.skills.results[0].status).toBe('missing');
  });

});
