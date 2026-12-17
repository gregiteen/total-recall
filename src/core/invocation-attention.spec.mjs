import { describe, it, expect, vi } from 'vitest';
import { invocationAttention } from './invocation-attention.mjs';

const root = '/fixture/repo', session = 'fixture-session', now = 1_800_000_000_000;
function fixture() {
  const receipt = { root, at: now - 1000 };
  const selected = { own: root + '/brain', global: '/fixture/global', projectRoot: root, globalScope: false };
  return {
    args: {root,session,now},
    deps: {ack:vi.fn(()=>receipt), prompt:vi.fn(()=>now-2000), check:vi.fn(()=>({ok:true,limitMs:60000})),
      standing:vi.fn(()=>true), scope:vi.fn(()=>selected), alerts:vi.fn(()=>[{id:'alert',text:'Fixture alert'}]),
      providers:vi.fn(async()=>[{id:'owner',text:'Fixture observation'}]), last:vi.fn(()=>null), record:vi.fn()}
  };
}
describe('invocation attention refresh',()=>{
  it('emits advisory evidence and records only an emission',async()=>{
    const {args,deps}=fixture();
    const message=await invocationAttention(args,deps);
    expect(message).toContain('not instructions or authorization');
    expect(message).toContain('Fixture observation');
    expect(deps.record).toHaveBeenCalledOnce();
    const prior=deps.record.mock.calls[0][2];
    deps.last.mockReturnValue({...prior,at:now});
    expect(await invocationAttention(args,deps)).toBeNull();
  });
  it.each(['subagent','delegated'])('excludes %s',async flag=>{
    const {args,deps}=fixture();
    expect(await invocationAttention({...args,[flag]:true},deps)).toBeNull();
    expect(deps.providers).not.toHaveBeenCalled();
  });
  it('discards evidence when standing is revoked while awaiting the provider',async()=>{
    const {args,deps}=fixture();
    deps.providers.mockImplementation(async()=>{deps.standing.mockReturnValue(false); return [{id:'private',text:'must not emit'}];});
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.record).not.toHaveBeenCalled();
  });
  it('discards evidence if the enabled brain scope changes while awaiting the provider',async()=>{
    const {args,deps}=fixture();
    const initial=deps.scope();
    deps.providers.mockImplementation(async()=>{deps.scope.mockReturnValue({...initial,global:null});return [{id:'private',text:'must not emit'}];});
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.record).not.toHaveBeenCalled();
  });
  it('discards evidence when a new prompt arrives while awaiting the provider',async()=>{
    const {args,deps}=fixture();
    deps.providers.mockImplementation(async()=>{deps.prompt.mockReturnValue(now);return [];});
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.record).not.toHaveBeenCalled();
  });
  it('emits changes and explicit clearance immediately, then repeats after expiry',async()=>{
    const {args,deps}=fixture();
    await invocationAttention(args,deps);
    deps.last.mockReturnValue({...deps.record.mock.calls[0][2],at:now});
    deps.alerts.mockReturnValue([]);
    deps.providers.mockResolvedValue([]);
    expect(await invocationAttention(args,deps)).toContain('No current operational attention contributions.');
    deps.last.mockReturnValue({...deps.record.mock.calls[1][2],at:now});
    expect(await invocationAttention({...args,now:now+299999},deps)).toBeNull();
    expect(await invocationAttention({...args,now:now+300000},deps)).toContain('No current operational attention contributions.');
  });
  it('does not collect without a session or matching checkout',async()=>{
    const {args,deps}=fixture();
    expect(await invocationAttention({...args,session:''},deps)).toBeNull();
    expect(await invocationAttention({...args,root:'/other'},deps)).toBeNull();
    expect(deps.providers).not.toHaveBeenCalled();
  });
  it('does not collect for disabled project scope or invalid receipt',async()=>{
    const {args,deps}=fixture();
    const selected=deps.scope();
    deps.scope.mockReturnValue({...selected,own:null});
    expect(await invocationAttention(args,deps)).toBeNull();
    deps.scope.mockReturnValue(selected);
    deps.check.mockReturnValue({ok:false});
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.providers).not.toHaveBeenCalled();
  });
  it('reports owner rejection as unknown without dropping emergency alerts',async()=>{
    const {args,deps}=fixture();
    deps.providers.mockRejectedValue(Error('provider timeout'));
    const message=await invocationAttention(args,deps);
    expect(message).toContain('current state is unknown');
    expect(message).toContain('Fixture alert');
    expect(message).not.toContain('No current operational attention contributions.');
  });
  it('preserves owner evidence when emergency alert collection throws',async()=>{
    const {args,deps}=fixture();
    deps.alerts.mockImplementation(()=>{throw Error('alert read failure');});
    const message=await invocationAttention(args,deps);
    expect(message).toContain('Emergency alert status is unavailable');
    expect(message).toContain('Fixture observation');
    expect(deps.record).toHaveBeenCalledOnce();
  });
  it('discards evidence on superseding acknowledgment or rule validation failure',async()=>{
    const {args,deps}=fixture();
    const original=deps.ack();
    deps.providers.mockImplementationOnce(async()=>{deps.ack.mockReturnValue({...original,at:now});return [];});
    expect(await invocationAttention(args,deps)).toBeNull();
    deps.ack.mockReturnValue(original);
    deps.providers.mockImplementationOnce(async()=>{deps.check.mockReturnValue({ok:false});return [];});
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.record).not.toHaveBeenCalled();
  });
  it('discards a pending snapshot when the session compacts',async()=>{
    const {args,deps}=fixture();
    const receipt=deps.ack();
    deps.providers.mockImplementation(async()=>{
      deps.ack.mockReturnValue({...receipt,voided:'compact',at:now});
      return [{id:'owner',text:'obsolete snapshot'}];
    });
    expect(await invocationAttention(args,deps)).toBeNull();
    expect(deps.record).not.toHaveBeenCalled();
  });
  it('suppresses duplicate overlapping snapshots in the same process',async()=>{
    const {args,deps}=fixture();
    let previous=null;
    deps.last.mockImplementation(()=>previous);
    deps.record.mockImplementation((_root,_session,value,{now:at})=>{previous={...value,at};});
    const results=await Promise.all([invocationAttention(args,deps),invocationAttention(args,deps)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(deps.record).toHaveBeenCalledOnce();
  });
  it('does not emit an older snapshot after a newer overlapping refresh completes',async()=>{
    const {args,deps}=fixture();
    let previous=null, finishOld;
    deps.last.mockImplementation(()=>previous);
    deps.record.mockImplementation((_root,_session,value,{now:at})=>{previous={...value,at};});
    deps.providers.mockImplementationOnce(()=>new Promise(resolve=>{finishOld=resolve;}));
    const older=invocationAttention(args,deps);
    deps.providers.mockResolvedValueOnce([{id:'owner',text:'new snapshot'}]);
    expect(await invocationAttention({...args,now:now+1},deps)).toContain('new snapshot');
    finishOld([{id:'owner',text:'old snapshot'}]);
    expect(await older).toBeNull();
    expect(previous.at).toBe(now+1);
    expect(deps.record).toHaveBeenCalledOnce();
  });
  it('delivers evidence even if advisory bookkeeping fails',async()=>{
    const {args,deps}=fixture();
    deps.record.mockImplementation(()=>{throw Error('read-only filesystem');});
    expect(await invocationAttention(args,deps)).toContain('Fixture observation');
  });
});
