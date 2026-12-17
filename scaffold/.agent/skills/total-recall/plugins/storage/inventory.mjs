import { execFile } from 'node:child_process';
import { probeICloud } from './icloud.mjs';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
const execute = promisify(execFile);
export async function owner(args, timeout = 25000) {
  const hostBin = process.env.TOTAL_RECALL_BIN;
  if(hostBin && !isAbsolute(hostBin))throw Error('Invalid host CLI path');
  const { stdout } = await execute(hostBin ? process.execPath : 'total-recall', hostBin ? [hostBin,...args] : args, { timeout, maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}
export function diskObservation(node, sample, now = Date.now()) {
  const d = sample?.disk, t = Date.parse(sample?.timestamp);
  const valid = Number.isSafeInteger(d?.total) && d.total > 0 &&
    Number.isSafeInteger(d?.free) && d.free >= 0 && d.free <= d.total &&
    typeof d.path === 'string' && Number.isFinite(t);
  const fresh = valid && now-t <= 120000 && t-now <= 10000;
  return {nodeId: node.id, hostname: node.hostname, kind:'primary-filesystem',
    state: !valid ? 'unread' : fresh ? 'observed' : 'stale',
    observedAt: valid ? sample.timestamp : null, path: valid ? d.path : null,
    totalBytes: valid ? d.total : null, availableBytes: valid ? d.free : null,
    usedBytes: valid ? d.total-d.free : null};
}
const missing = (node, state) => ({...diskObservation(node,null),state});
export async function collectInventory(call = owner, icloudProbe = call === owner ? probeICloud : async () => ({provider:'icloud-drive',state:'not-probed',quotaBytes:null,usedBytes:null})) {
  const errors = [];
  const attempt = async (label,args) => {
    try {return await call(args);} catch {errors.push(label);return null;}
  };
  const [mesh, google] = await Promise.all([
    attempt('mesh-roster',['mesh','nodes','--json']),
    attempt('google-accounts',['google-accounts','status','--json'])
  ]);
  const nodes = Array.isArray(mesh?.nodes) ? mesh.nodes : [];
  const disks = [];
  for(let i=0;i<nodes.length;i+=3) {
    disks.push(...await Promise.all(nodes.slice(i,i+3).map(async node=>{
      if(node.vault_only || node.id == null) return missing(node,'roster-only');
      if(!node.online && !node.self) return missing(node,'offline');
      if(node.self) return diskObservation(node,await attempt('local-sample',['system-monitor','sample','--no-record','--json']));
      if(node.access_state !== 'configured') return missing(node,'access-unconfigured');
      if(typeof node.hostname !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/i.test(node.hostname)) return missing(node,'invalid-host');
      const result = await attempt('remote-sample:'+node.hostname,['mesh','exec',node.hostname,'--timeout','15','--json','total-recall','system-monitor','sample','--no-record','--json']);
      if(result?.success !== true || result.exitCode !== 0) return missing(node,'unread');
      try {return diskObservation(node,JSON.parse(result.stdout));} catch {return missing(node,'unread');}
    })));
  }
  const providers = (Array.isArray(google?.accounts) ? google.accounts : []).map(a=>({
    provider:'google-drive', account:a.email,
    state: a.last_error ? 'connection-error' : Array.isArray(a.scopes) && a.scopes.includes('https://www.googleapis.com/auth/drive') ? 'authorized-unverified' : 'scope-unverified',
    quotaBytes:null, usedBytes:null, coverage:'connection-metadata-only'
  }));
  for (const provider of providers) {
    if (provider.state !== 'authorized-unverified' || typeof provider.account !== 'string') continue;
    const q = await attempt('drive-quota', ['google-accounts','drive-quota','--account',provider.account,'--json']);
    const bytes = value => typeof value === 'string' && /^\d+$/.test(value);
    if (q?.ok !== true || q.account !== provider.account || !bytes(q.usageBytes) ||
        !bytes(q.driveBytes) || !bytes(q.trashBytes) ||
        !(bytes(q.limitBytes) && bytes(q.availableBytes) || q.unlimited === true && q.limitBytes === null && q.availableBytes === null) ||
        !Number.isFinite(Date.parse(q.observedAt))) {
      provider.state = 'quota-unread';
      continue;
    }
    Object.assign(provider,{state:'quota-observed',observedAt:q.observedAt,scope:q.scope,
      quotaBytes:q.limitBytes,usedBytes:q.usageBytes,availableBytes:q.availableBytes,
      driveBytes:q.driveBytes,trashBytes:q.trashBytes,unlimited:q.unlimited,coverage:'quota-only'});
  }
  if(!providers.length) providers.push({provider:'google-drive',state:'unverified',quotaBytes:null,usedBytes:null});
  for(const provider of ['google-cloud-storage','s3-compatible']) providers.push({provider,state:'not-inventoried',quotaBytes:null,usedBytes:null});
  try { providers.push(await icloudProbe()); } catch { providers.push({provider:'icloud-drive',state:'unread',quotaBytes:null,usedBytes:null}); }
  return {schemaVersion:1,observedAt:new Date().toISOString(),coverage:'partial',meshRosterRead:Array.isArray(mesh?.nodes),disks,providers,errors};
}
