import { createHash, randomUUID } from 'node:crypto';
import { isLayoutId, isLayoutObject, layoutIssue } from './ui-layout-contract.mjs';

export const profileDevicePrefix = 'owner-profile-';
export const isProfileDevice = value => typeof value === 'string' && value.startsWith(profileDevicePrefix);
const profileId = value => value === 'default' || typeof value === 'string' && /^p-[a-f0-9]{32}$/.test(value);
const labelIssue = value => typeof value !== 'string' || value.trim() !== value || !value.length || value.length > 60 || /[\x00-\x1f\x7f]/.test(value);
const failure = (status,message) => Object.assign(new Error(message),{status});
export function profileDevice(auth) {
  const principal = auth?.profile_principal;
  if (typeof principal !== 'string' || !/^(local:dashboard|google:[a-f0-9]{64})$/.test(principal) ||
      !(auth.type === 'dashboard_session' && auth.local !== true || auth.type === 'pat' && auth.device_id && auth.id)) {
    throw failure(403,'A verified personal dashboard or paired device identity is required.');
  }
  return profileDevicePrefix + createHash('sha256').update('ui-layout-profile:'+principal).digest('hex').slice(0,50);
}
export function initialProfiles() {
  return {activeProfile:'default',profiles:[{id:'default',label:'Default',layout:null}]};
}
function validateLayout(layout,plugin) {
  if (!isLayoutObject(layout) || Object.keys(layout).some(key=>!['device_class','items','settings'].includes(key))) return 'Invalid Home layout.';
  const issue=layoutIssue(layout,plugin);
  if(issue)return issue;
  if(JSON.stringify(layout).length>64000)return 'Home layout is too large.';
}
export function profileStateIssue(state,plugin) {
  if (!isLayoutObject(state) || !profileId(state.activeProfile) || !Array.isArray(state.profiles) || state.profiles.length<1 || state.profiles.length>32) return 'Invalid Home profiles.';
  const ids=new Set(),labels=new Set();
  for(const p of state.profiles) {
    if(!isLayoutObject(p)||!profileId(p.id)||labelIssue(p.label)||ids.has(p.id)||labels.has(p.label.toLowerCase())||
       (p.layout!==null && validateLayout(p.layout,plugin))) return 'Invalid Home profile.';
    ids.add(p.id); labels.add(p.label.toLowerCase());
  }
  if(!ids.has('default')||!ids.has(state.activeProfile)) return 'Invalid active Home profile.';
}
export function publicProfiles(state,version) {
  return {activeProfile:state.activeProfile,profiles:state.profiles.map(({id,label})=>({id,label})),
    layout:state.profiles.find(p=>p.id===state.activeProfile).layout,version};
}
export function changeProfiles(state,input,plugin,version) {
  if(!isLayoutId(plugin)||!isLayoutObject(input)||!Object.hasOwn(input,'version')||
      (input.version!==null && (typeof input.version!=='string'||!/^sha256:[a-f0-9]{64}$/.test(input.version))))throw failure(400,'A valid layout revision is required.');
  if(input.version!==version)throw failure(409,'The Home layout changed. Reload it before saving.');
  const fields={create:['action','version','label'],select:['action','version','profileId'],save:['action','version','profileId','layout']}[input.action];
  if(!Array.isArray(fields)||Object.keys(input).some(key=>!fields.includes(key)))throw failure(400,'Invalid Home profile operation.');
  const next=structuredClone(state);
  if(input.action==='create'){
    if(labelIssue(input.label))throw failure(400,'Choose a profile name of 1–60 characters.');
    if(next.profiles.some(p=>p.label.toLowerCase()===input.label.toLowerCase()))throw failure(409,'That profile name already exists.');
    if(next.profiles.length>=32)throw failure(400,'Too many Home profiles.');
    const id='p-'+randomUUID().replaceAll('-','');
    next.profiles.push({id,label:input.label,layout:null});next.activeProfile=id;
  }else{
    if(!profileId(input.profileId))throw failure(400,'Invalid profile ID.');
    const p=next.profiles.find(item=>item.id===input.profileId);
    if(!p)throw failure(404,'Home profile not found.');
    if(input.action==='save'){
      const issue=validateLayout(input.layout,plugin);
      if(issue)throw failure(400,issue);
      if(p.id!==next.activeProfile)throw failure(409,'Select this profile before saving.');
      p.layout=structuredClone(input.layout);
    }else next.activeProfile=p.id;
  }
  const issue=profileStateIssue(next,plugin);
  if(issue)throw failure(400,issue);
  return next;
}
