// Bounded native installer diagnostics; never used to authorize promotion.
import {spawn} from 'node:child_process';
import {pnpmLaunchSpec} from './pnpm-launcher.mjs';

export function progressDeadline({started,hardMs,idleMs}) {
  if(!Number.isFinite(started)||!Number.isInteger(hardMs)||!Number.isInteger(idleMs)||idleMs<=0||hardMs<idleMs)throw new Error('Invalid diagnostic deadline');
  let last=started,highWater=0;
  const events=new Set();
  return {
    observe(now,{event,usedBytes}={}){
      if(now-started>=hardMs||now-last>=idleMs)return;
      let advanced=false;
      if(typeof event==='string'&&event&&!events.has(event)){events.add(event);advanced=true;}
      if(Number.isSafeInteger(usedBytes)&&usedBytes>highWater){highWater=usedBytes;advanced=true;}
      if(advanced)last=Math.max(last,now);
    },
    reason(now){
      if(now-started>=hardMs)return 'hard-timeout';
      if(now-last>=idleMs)return 'idle-timeout';
      return null;
    }
  };
}

export async function runPnpmDiagnostic(args,{cwd,env,sample,hardMs=240000,idleMs=90000,pollMs=1000}){
  const started=Date.now(),deadline=progressDeadline({started,hardMs,idleMs});
  const spec=pnpmLaunchSpec('pnpm',args,{cwd,env});
  const names=new Set(),errors=new Set();
  let reason=null,outputBytes=0,spawnError=null,lastOutput=null;
  const initial=sample();
  if(!initial.safe)throw new Error('Diagnostic storage reserve unavailable');
  deadline.observe(started,{usedBytes:initial.usedBytes});
  return new Promise(resolve=>{
    const child=spawn(spec.command,spec.args,{cwd,env,detached:true,stdio:['ignore','pipe','pipe']});
    const kill=why=>{
      if(reason)return;
      reason=why;
      try{process.kill(-child.pid,'SIGKILL');}
      catch(error){if(error.code!=='ESRCH')spawnError=error.code??'kill-error';}
    };
    function consume(stream){
      let pending='';
      stream.on('data',chunk=>{
        outputBytes+=chunk.length;lastOutput=Date.now();
        pending+=chunk.toString();
        const lines=pending.split('\n');pending=lines.pop().slice(-65536);
        for(const line of lines){
          try{
            const e=JSON.parse(line);
            if(typeof e.name!=='string'||!/^pnpm:[a-z0-9:_-]+$/i.test(e.name))continue;
            names.add(e.name);
            if(typeof e.code==='string'&&/^ERR_PNPM_[A-Z0-9_]+$/.test(e.code))errors.add(e.code);
            // Distinct native milestones, not repeated progress log noise.
            if(e.name==='pnpm:stage'&&typeof e.stage==='string'&&/^[a-z0-9:_-]{1,80}$/i.test(e.stage))
              deadline.observe(Date.now(),{event:e.name+':'+e.stage});
            else if(['pnpm:fetching-progress','pnpm:package-import-method','pnpm:progress'].includes(e.name))
              deadline.observe(Date.now(),{event:e.name});
          }catch{/* diagnostic captures metadata only */}
        }
      });
    }
    consume(child.stdout);consume(child.stderr);
    child.on('error',e=>{spawnError=e.code??'spawn-error';});
    const timer=setInterval(()=>{
      try{
        const current=sample();
        if(!current.safe){kill('storage-reserve');return;}
        const now=Date.now();
        // A late poll must not extend an expired deadline.
        const expired=deadline.reason(now);
        if(expired){kill(expired);return;}
        deadline.observe(now,{usedBytes:current.usedBytes});
      }catch{kill('storage-unverified');}
    },pollMs);
    child.on('close',(code,signal)=>{
      clearInterval(timer);
      const ended=Date.now();
      resolve({code,signal,reason,spawnError,elapsedMs:ended-started,outputBytes,lastOutputAgeMs:lastOutput===null?null:ended-lastOutput,eventNames:[...names],errorCodes:[...errors]});
    });
  });
}
