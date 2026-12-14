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
  it('honors a more conservative local budget',()=>{
    const options=setup(18);options.storage=()=>({configured:true,npm:'/external/npm',diskBudget:{reserveGiB:16}});
    expect(updateDiskPressure('/repo',{...options,operation:'npm-stage'})).toMatchObject({minimumFreeBytes:20*G});
  });
});
