import { describe, it, expect } from 'vitest';
import { profileDevice, initialProfiles, publicProfiles, changeProfiles, profileStateIssue } from './ui-layout-profiles.mjs';

const local={type:'dashboard_session',profile_principal:'local:dashboard'};
const google={type:'dashboard_session',profile_principal:'google:'+'a'.repeat(64)};
const layout={device_class:'desktop',items:[{chunk:'network',size:'wide',hidden:true}],settings:{jobView:'failures',showSchedules:false}};
const plugin='vibebrain-remote', revision='sha256:'+'a'.repeat(64);

describe('verified Home profiles',()=>{
 it('binds paired devices to the verified profile and refuses unverified identities',()=>{
   expect(profileDevice({...local,type:'pat',id:'device-key',device_id:'device'})).toBe(profileDevice(local));
   expect(profileDevice(google)).not.toBe(profileDevice(local));
   expect(profileDevice(local)).toHaveLength(64);
   for(const auth of [{type:'dashboard_session',local:true}, {...local,local:true},{type:'pat',id:'plain-pat',profile_principal:local.profile_principal},null]) expect(()=>profileDevice(auth)).toThrow(/verified/);
 });
 it('creates and switches independent profiles and persists only explicit saves',()=>{
   const initial=initialProfiles();
   const saved=changeProfiles(initial,{action:'save',profileId:'default',layout,version:null},plugin,null);
   expect(publicProfiles(initial,null).layout).toBeNull();
   expect(publicProfiles(saved,revision).layout).toEqual(layout);
   const next=changeProfiles(saved,{action:'create',label:'Evening',version:revision},plugin,revision);
   expect(publicProfiles(next,revision).layout).toBeNull();
   expect(next.activeProfile).not.toBe('default');
   const selected=changeProfiles(next,{action:'select',profileId:'default',version:revision},plugin,revision);
   expect(publicProfiles(selected,revision).layout).toEqual(layout);
   expect(profileStateIssue(selected,plugin)).toBeUndefined();
 });
 it('rejects stale revisions, unrecognized fields, other profile IDs and invalid layouts',()=>{
   const state=initialProfiles();
   expect(()=>changeProfiles(state,{action:'create',label:'Evening',version:null},plugin,revision)).toThrow(/changed/);
   expect(()=>changeProfiles(state,{action:'create',label:'Evening',version:null,principal:'foreign'},plugin,null)).toThrow(/Invalid/);
   expect(()=>changeProfiles(state,{action:'select',profileId:'p-'+'a'.repeat(32),version:null},plugin,null)).toThrow(/not found/);
   expect(()=>changeProfiles(state,{action:'save',profileId:'default',layout:{...layout,items:[{chunk:'network',size:'nope',hidden:false}]},version:null},plugin,null)).toThrow(/size/);
 });
});
