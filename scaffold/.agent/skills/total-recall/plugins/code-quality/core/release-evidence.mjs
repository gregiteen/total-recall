/** Read and rebind a named local Cloudroom receipt. Never promote it to latest.json. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { inspectCommit, currentCommit } from '../commands/commit-source.mjs';
import { isDenied, isLiveBrainState } from '../commands/snapshot.mjs';
import { verifyWorker, dependencyInputsFor } from '../commands/cloudroom-run.mjs';
import { cloudroomReleaseStore } from './fleet-io.mjs';

const configRel = '.agent/skills/code-quality/config.json';
const receiptId = /^cq-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const hash = data => createHash('sha256').update(data).digest('hex');
const fail = message => { throw new Error(message); };
const equal = (a,b) => a.length === b.length && new Set(a).size === a.length && a.every(x => b.includes(x));

function repositoryRoot(cwd,env) {
  return fs.realpathSync(execFileSync('git', ['rev-parse','--show-toplevel'], {
    cwd, encoding:'utf8', timeout:20000, env:{...env,GIT_NO_REPLACE_OBJECTS:'1',GIT_OPTIONAL_LOCKS:'0'}
  }).trim());
}
export function verifyReleaseReceipt(id, { cwd = process.cwd(), env = process.env } = {}) {
  if (!receiptId.test(id || '')) fail('Invalid Cloudroom receipt ID');
  const root = repositoryRoot(cwd,env);
  const dir = path.join(root, path.dirname(configRel), 'reports');
  if (fs.realpathSync(dir) !== dir) fail('Receipt directory must belong to the repository');
  const file = path.join(dir, id+'.json');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  let bytes;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 8*1024*1024 || st.nlink !== 1) fail('Invalid receipt file');
    bytes = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  let r;
  try { r = JSON.parse(bytes); } catch { fail('Receipt is not valid JSON'); }
  if (r?.schema !== 1 || r.runId !== id || r.backend !== 'cloudroom-self-hosted-container' ||
      r.repoRoot !== root || r.tier !== 'full' || r.sourceSnapshotOnly !== false ||
      r.releaseQualified !== true || r.excludedScope !== 0 || r.ok !== true || r.valid !== true ||
      r.fullCoverage !== true || r.exitCode !== 0 || r.transportExit !== 0 ||
      !digest.test(r.snapshotSha256 || '') || !/^sha256:[a-f0-9]{64}$/.test(r.image || '') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(r.node || '') || !Array.isArray(r.scope) ||
      r.scope.some(p => typeof p !== 'string' || !p || p.startsWith('/') || p.split('/').some(s => !s || s === '.' || s === '..')))
    fail('Receipt is not a complete committed Cloudroom qualification');
  const inspected = inspectCommit(root, r.scope, configRel, {isDenied,isLiveBrainState});
  if (r.commit?.revision !== inspected.revision || r.commit?.tree !== inspected.tree ||
      r.configDigest !== inspected.configDigest) fail('Receipt revision, tree or gate configuration differs');
  const config = JSON.parse(inspected.configBytes);
  const expected = (config.checks || []).map(c => c.id);
  if (!expected.length || expected.some(v => typeof v !== 'string' || !v) ||
      !Array.isArray(r.expectedChecks) || !equal(expected,r.expectedChecks)) fail('Gate coverage differs from current configuration');
  const sanctioned = env.TR_CODE_QUALITY_NODE || config.remoteNode;
  if (sanctioned && r.node !== sanctioned) fail('Receipt node differs from sanctioned node');
  if (config.cloudroom && (config.cloudroom.node !== r.node || config.cloudroom.image !== r.image))
    fail('Receipt worker differs from saved Cloudroom policy');
  const inputs = dependencyInputsFor(root,r.scope,[]);
  if (inputs ? (!r.dependencyInputs || inputs.packageDigest !== r.dependencyInputs.packageDigest ||
    inputs.lockDigest !== r.dependencyInputs.lockDigest) : r.dependencyInputs !== null) fail('Receipt dependency inputs differ');
  const w = r.worker, report = w?.report;
  const verdict = verifyWorker({receipt:w, exitCode:0, expectedChecks:expected, configDigest:inspected.configDigest,tier:'full'});
  if (!verdict.ok || report.gitHead !== inspected.revision || report.cleanSource !== true ||
      report.host !== r.node || !Array.isArray(report.skippedChecks) || report.skippedChecks.length ||
      report.checks.some(c => c.timedOut || c.stalled || c.overloaded || c.spawnError || c.scanned === 0) ||
      !Array.isArray(report.findings) || report.findings.some(f => !['warning','info'].includes(f?.severity)))
    fail('Worker report does not qualify this committed revision');
  if (currentCommit(root) !== inspected.revision || hash(fs.readFileSync(path.join(root,configRel))) !== inspected.configDigest)
    fail('Checkout changed during receipt verification');
  return {schema:1,ok:true,releaseQualified:true,provenance:'local-cloudroom-receipt',receiptId:id,
    receiptSha256:hash(bytes),revision:inspected.revision,tree:inspected.tree,configDigest:inspected.configDigest,
    node:r.node,image:r.image,dependencyInputs:inputs,runnerDigest:w.runnerDigest,runtimeVersion:w.runtimeVersion,
    snapshotSha256:r.snapshotSha256,expectedChecks:expected,finishedMs:w.finishedMs};
}

async function releaseStore(cwd,env,openStore) {
  const dir=path.join(repositoryRoot(cwd,env),path.dirname(configRel),'reports');
  if(fs.realpathSync(dir)!==dir)fail('Receipt directory must belong to the repository');
  return openStore(dir);
}

function requireRecorded(store,binding) {
  const rows=store.read([]);
  if(!Array.isArray(rows))fail('Invalid Cloudroom release ledger');
  const matches=rows.filter(row=>row?.receiptId===binding.receiptId);
  if(matches.length!==1 || JSON.stringify(matches[0])!==JSON.stringify(binding))
    fail('Exact Cloudroom qualification is not recorded in the owner SSSS release ledger');
  return {...binding,recorded:true};
}

/** Only the successful run path calls this, never the report reader. */
export async function recordReleaseReceipt(id,{cwd=process.cwd(),env=process.env,openStore=cloudroomReleaseStore}={}) {
  const binding=verifyReleaseReceipt(id,{cwd,env});
  const store=await releaseStore(cwd,env,openStore);
  store.append(binding,{idempotencyKey:id});
  return requireRecorded(store,verifyReleaseReceipt(id,{cwd,env}));
}

/** Legacy JSON files alone cannot authorize a new release consumer. */
export async function verifyRecordedReleaseReceipt(id,{cwd=process.cwd(),env=process.env,openStore=cloudroomReleaseStore}={}) {
  const binding=verifyReleaseReceipt(id,{cwd,env});
  return requireRecorded(await releaseStore(cwd,env,openStore),binding);
}
