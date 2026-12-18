// @vitest-environment node
import {describe,it,expect} from 'vitest';
import {updateDiskPressure} from './update-disk-pressure.mjs';
const G=1024**3;
const setup=(local=16,external=100,size=1)=>({
  storage:()=>({configured:true,npm:'/external/npm'}),free:p=>(p==='/external/npm'?external:local)*G,measure:()=>size*G
});
describe('operation-specific dependency storage admission',()=>{
  it('preserves bulk maintenance reserve and legacy unconfigured behavior',()=>{
    expect(updateDiskPressure('/repo',setup())).toMatchObject({minimumFreeBytes:40*G});
    expect(updateDiskPressure('/repo',{...setup(),operation:'npm-stage',storage:()=>({configured:false})})).toMatchObject({minimumFreeBytes:40*G});
  });
  it('allows a measured small staged tree without spending the emergency reserve',()=>{
    expect(updateDiskPressure('/repo',{...setup(),operation:'npm-stage'})).toBe(null);
    expect(updateDiskPressure('/repo',{...setup(13),operation:'npm-stage'})).toMatchObject({minimumFreeBytes:14*G});
    expect(updateDiskPressure('/repo',{...setup(15),operation:'source-stage'})).toMatchObject({minimumFreeBytes:16*G});
  });
  it('budgets larger trees and checks the external cache separately',()=>{
    expect(updateDiskPressure('/repo',{...setup(16,100,5),operation:'npm-stage'})).toMatchObject({minimumFreeBytes:20*G});
    expect(updateDiskPressure('/repo',{...setup(100,7),operation:'npm-stage'})).toMatchObject({directory:'/external/npm',minimumFreeBytes:8*G});
  });
  it('fails closed when storage is unavailable or measurement is unknown',()=>{
    expect(updateDiskPressure('/repo',{...setup(),operation:'npm-stage',storage:()=>{throw Error('missing')}})).toMatchObject({reason:'dependency-storage-unavailable'});
    expect(updateDiskPressure('/repo',{...setup(),operation:'npm-stage',measure:()=>null})).toMatchObject({minimumFreeBytes:40*G});
  });
  it('budgets all native workspace importers and the pnpm cache',()=>{
    const options={...setup(20,100),operation:'pnpm-stage',completeGraph:true,workspaceRoots:['/repo','/repo/apps/web','/repo/packages/lib'],storage:()=>({configured:true,pnpm:'/external/pnpm'}),free:p=>(p==='/external/pnpm'?100:20)*G,measure:p=>({'/repo':2,'/repo/apps/web':2,'/repo/packages/lib':1}[p])*G};
    expect(updateDiskPressure('/repo',options)).toBe(null);
    expect(updateDiskPressure('/repo',{...options,free:p=>(p==='/external/pnpm'?100:19)*G})).toMatchObject({directory:'/repo',minimumFreeBytes:20*G});
    expect(updateDiskPressure('/repo',{...options,free:p=>(p==='/external/pnpm'?7:100)*G})).toMatchObject({directory:'/external/pnpm',minimumFreeBytes:8*G});
  });
  it('retains the bulk floor for incomplete graphs, unknown measurements or invalid importer lists',()=>{
    const options={...setup(28,100),operation:'pnpm-stage',completeGraph:true,workspaceRoots:['/repo','/repo/apps/web'],storage:()=>({configured:true,pnpm:'/external/pnpm'}),free:p=>(p==='/external/pnpm'?100:28)*G};
    for (const invalid of [{completeGraph:false},{measure:()=>null},{workspaceRoots:['/repo/apps/web']},{workspaceRoots:['/repo','/repo','/repo/apps/web']},{workspaceRoots:['/repo','/other']},{workspaceRoots:['/repo','/repo/../outside']}]) {
      expect(updateDiskPressure('/repo',{...options,...invalid})).toMatchObject({minimumFreeBytes:40*G});
    }
  });
  it('protects internal capacity separately during explicit hot-cache hydration',()=>{
    const storage=()=>({configured:true,fastPnpm:'/local/cache',fastPnpmMode:'hydrate'});
    const free=bytes=>()=>bytes;
    expect(updateDiskPressure('/repo',{operation:'pnpm-hot-start',storage,free:free(18*G)})).toBeNull();
    expect(updateDiskPressure('/repo',{operation:'pnpm-hot-start',storage,free:free(17*G)})).toMatchObject({directory:'/local/cache',minimumFreeBytes:18*G});
    expect(updateDiskPressure('/repo',{operation:'pnpm-hot-running',storage,free:free(11*G)})).toMatchObject({minimumFreeBytes:12*G});
    expect(updateDiskPressure('/repo',{operation:'pnpm-hot-running',storage,free:()=>null})).toMatchObject({reason:'disk-space-unavailable'});
    expect(updateDiskPressure('/repo',{operation:'pnpm-hot-start',storage:()=>({configured:true,fastPnpm:'/local/cache',fastPnpmMode:'frozen'}),free:free(100*G)})).toMatchObject({reason:'dependency-storage-unavailable'});
  });
  it('honors a more conservative local budget',()=>{
    const options=setup(18);options.storage=()=>({configured:true,npm:'/external/npm',diskBudget:{reserveGiB:16}});
    expect(updateDiskPressure('/repo',{...options,operation:'npm-stage'})).toMatchObject({minimumFreeBytes:20*G});
  });
});

describe('external verified pnpm candidate admission',()=>{
  const options=(local=28,external=100)=>({
    storage:()=>({configured:true,root:'/external',pnpm:'/external/pnpm'}),
    free:p=>(p.startsWith('/external')?external:local)*G,
  });
  it('keeps the emergency reserve locally and the bulk floor on the external build volume',()=>{
    expect(updateDiskPressure('/repo',{...options(),operation:'pnpm-external-stage'})).toBe(null);
    expect(updateDiskPressure('/repo',{...options(9),operation:'pnpm-external-stage'})).toMatchObject({directory:'/repo',minimumFreeBytes:10*G});
    expect(updateDiskPressure('/repo',{...options(28,39),operation:'pnpm-external-stage'})).toMatchObject({directory:'/external',minimumFreeBytes:40*G});
  });
  it('admits a measured candidate only when the destination can retain the reserve',()=>{
    const mode={operation:'pnpm-copy-stage',completeGraph:true,candidateBytes:8*G};
    expect(updateDiskPressure('/repo',{...options(),...mode})).toBe(null);
    expect(updateDiskPressure('/repo',{...options(25),...mode})).toMatchObject({directory:'/repo',minimumFreeBytes:26*G});
    expect(updateDiskPressure('/repo',{...options(100,7),...mode})).toMatchObject({directory:'/external/pnpm',minimumFreeBytes:8*G});
    for(const invalid of [{completeGraph:false},{candidateBytes:undefined},{candidateBytes:0},{candidateBytes:Number.MAX_SAFE_INTEGER}]){
      expect(updateDiskPressure('/repo',{...options(),...mode,...invalid})).toMatchObject({reason:'candidate-size-unverified'});
    }
    expect(updateDiskPressure('/repo',{...options(),...mode,storage:()=>({configured:false})})).toMatchObject({reason:'dependency-storage-unavailable'});
  });
});
