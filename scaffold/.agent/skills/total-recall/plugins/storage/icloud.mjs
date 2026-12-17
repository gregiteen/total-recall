import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);
export function parseICloudQuota(stdout){
  const m=String(stdout).trim().match(/^(\d+) bytes of quota remaining in personal account$/);
  return m?m[1]:null;
}
async function nativeQuota(){
  const {stdout}=await exec('/usr/bin/brctl',['quota'],{timeout:10000,maxBuffer:65536});
  return parseICloudQuota(stdout);
}
export async function probeICloud({platform=process.platform,home=homedir(),stat=lstat,open=opendir,maxEntries=1000,quotaProbe=platform===process.platform&&stat===lstat?nativeQuota:async()=>null}={}) {
  const base={provider:'icloud-drive',observedAt:new Date().toISOString(),quotaBytes:null,usedBytes:null,hydration:'unknown',coverage:'local-metadata-only'};
  if(platform!=='darwin')return {...base,state:'unsupported-local-platform'};
  const root=join(home,'Library','Mobile Documents','com~apple~CloudDocs');
  try {
    const info=await stat(root);
    if(!info.isDirectory()||info.isSymbolicLink())return {...base,state:'unexpected-root'};
    const dir=await open(root);
    const counts={files:0,directories:0,symlinks:0,other:0,placeholderNames:0};
    let scanned=0,truncated=false;
    try{
      for(;;){
        const entry=await dir.read();
        if(!entry)break;
        if(scanned>=maxEntries){truncated=true;break;}
        scanned++;
        if(entry.isSymbolicLink())counts.symlinks++;
        else if(entry.isDirectory())counts.directories++;
        else if(entry.isFile())counts.files++;
        else counts.other++;
        if(entry.name.endsWith('.icloud'))counts.placeholderNames++;
      }
    }finally{await dir.close();}
    let availableBytes=null;
    try{availableBytes=await quotaProbe();}catch{}
    if(typeof availableBytes!=='string'||!/^\d+$/.test(availableBytes))availableBytes=null;
    return {...base,state:'local-root-observed',root,topLevel:{scanned,truncated,...counts},availableBytes,quotaState:availableBytes===null?'unverified':'remaining-observed',cloudConnection:'unverified'};
  }catch(error){
    return {...base,state:error.code==='ENOENT'?'root-absent':['EACCES','EPERM'].includes(error.code)?'access-denied':'unread'};
  }
}
