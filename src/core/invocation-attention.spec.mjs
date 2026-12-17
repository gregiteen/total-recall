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
  it('delivers evidence even if advisory bookkeeping fails',async()=>{
    const {args,deps}=fixture();
    deps.record.mockImplementation(()=>{throw Error('read-only filesystem');});
    expect(await invocationAttention(args,deps)).toContain('Fixture observation');
  });
});
