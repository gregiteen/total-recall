// @vitest-environment node
import {describe,it,expect} from 'vitest';
import {progressDeadline} from './pnpm-diagnostic-progress.mjs';

describe('native diagnostic progress deadline',()=>{
  it('does not extend on repeated events or non-growing allocation',()=>{
    const d=progressDeadline({started:0,hardMs:100,idleMs:20});
    d.observe(5,{event:'fetch',usedBytes:10});
    d.observe(15,{event:'fetch',usedBytes:10});
    d.observe(19,{usedBytes:9});
    expect(d.reason(24)).toBe(null);
    expect(d.reason(25)).toBe('idle-timeout');
  });
  it('extends inactivity only for distinct progress but never hard deadline',()=>{
    const d=progressDeadline({started:0,hardMs:100,idleMs:20});
    for(let t=10;t<100;t+=10)d.observe(t,{usedBytes:t});
    expect(d.reason(99)).toBe(null);
    expect(d.reason(100)).toBe('hard-timeout');
  });
  it('cannot revive an expired idle deadline with late progress',()=>{
    const d=progressDeadline({started:0,hardMs:100,idleMs:20});
    d.observe(21,{event:'late',usedBytes:100});
    expect(d.reason(21)).toBe('idle-timeout');
  });
  it('rejects invalid deadline budgets',()=>{
    expect(()=>progressDeadline({started:0,hardMs:10,idleMs:20})).toThrow();
  });
});
