import { hostModule } from './executor.mjs';
import { validJobId } from './jobs.mjs';
import { jobError, jobText, runJobAction } from './jobs-service.mjs';
import { issuePeerJobAdmission, peerJobActionRequiresAdmission } from './peer-admission.mjs';

// Resolve the peer's installed host and plugin without invoking the Total Recall CLI.
const launcher = String.raw`
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const hostRoot = root => {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name === 'total-recall-brain' && root; }
  catch { return null; }
};
try {
  let root = process.env.TR_PACKAGE_ROOT && path.isAbsolute(process.env.TR_PACKAGE_ROOT) && hostRoot(process.env.TR_PACKAGE_ROOT);
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    if (root) break;
    try { root = hostRoot(path.dirname(path.dirname(fs.realpathSync(path.join(dir, 'total-recall'))))); } catch { /* next installed path */ }
  }
  if (!root) throw new Error('Native Total Recall host unavailable');
  process.env.TR_PACKAGE_ROOT = root;
  const { loadPluginModule } = await import(pathToFileURL(path.join(root, 'src/core/plugin-runtime.mjs')).href);
  const service = await loadPluginModule('meta-harness', 'jobs-service', { activeRequired: true });
  const { action, args, admission } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const requiresAdmission = ['create', 'orchestrate-placement'].includes(action);
  if (requiresAdmission && typeof service.runVerifiedPeerJobAction !== 'function') throw Object.assign(new Error('Peer does not support verified job admission.'), { status: 403 });
  const value = requiresAdmission ? await service.runVerifiedPeerJobAction(action, args, admission) : await service.runJobAction(action, args);
  console.log(JSON.stringify({ value }));
} catch (error) {
  const status = [400, 403, 404, 409, 503].includes(error.status) ? error.status : 503;
  console.log(JSON.stringify({ error: status === 503 ? 'The peer jobs service is unavailable.' : error.message, status }));
}`;

export const peerJobCommand = `exec node --input-type=module -e "await import('data:text/javascript;base64,${Buffer.from(launcher).toString('base64')}')"`;

const nodePattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,252}$/;
export const meshJobId = (peer, id) => `${Buffer.from(peer).toString('base64url')}.${id}`;

function parseId(id) {
  if (validJobId(id)) return { id, node: 'local' };
  const [encoded, local, extra] = id.split('.');
  if (!encoded || encoded.length > 338 || !/^[\w-]+$/.test(encoded) || !validJobId(local) || extra !== undefined) {
    throw jobError(404, 'Job not found.');
  }
  const node = Buffer.from(encoded, 'base64url').toString();
  if (!nodePattern.test(node) || meshJobId(node, local) !== id || node === 'local') throw jobError(404, 'Job not found.');
  return { id: local, node };
}

async function resolvePeer(node, loadMesh) {
  if (node === undefined || node === 'local') return null;
  if (!nodePattern.test(jobText(node, 'node', 253))) throw jobError(400, 'Invalid node.');
  let mesh, target;
  try {
    mesh = await loadMesh();
    target = mesh.findMeshNode(node);
  } catch { throw jobError(503, 'The mesh node registry is unavailable.'); }
  if (!target) throw jobError(404, 'The selected mesh node is not recorded.');
  if (target.self) return null;
  if (target.online === false) throw jobError(503, 'The selected mesh node is offline.');
  if (!nodePattern.test(target.hostname || '')) throw jobError(503, 'The selected mesh node has no valid hostname.');
  return { mesh, hostname: target.hostname };
}

async function forward({ mesh, hostname }, action, args, issueAdmission) {
  const admission = peerJobActionRequiresAdmission(action) ? await issueAdmission(hostname, action, args) : undefined;
  let result;
  let report;
  try {
    const input = JSON.stringify({ action, args: action === 'events' && args.follow ? { ...args, waitMs: 8000 } : args, ...(admission ? { admission } : {}) });
    result = await mesh.execMeshCommand(hostname, peerJobCommand, { input, timeoutMs: action === 'cancel' ? 75_000 : 20_000 });
    if (result.success) report = JSON.parse(result.stdout);
  } catch { /* A peer that cannot answer must fail explicitly. */ }
  if (!report?.value) {
    const status = [400, 403, 404, 409, 503].includes(report?.status) ? report.status : 503;
    throw jobError(status, report?.error || 'The selected mesh node’s jobs service could not be reached.');
  }
  const value = report.value;
  const qualify = job => ({ ...job, job_id: meshJobId(hostname, job.job_id), node: hostname });
  if (action === 'list') return { ...value, jobs: value.jobs.map(qualify) };
  if (action === 'events') return { ...value, frames: value.frames.map(frame => ({ ...frame, data: qualify(frame.data) })),
    ...(value.snapshot ? { snapshot: qualify(value.snapshot) } : {}) };
  return ['create', 'get'].includes(action) ? qualify(value) : value;
}

export function createJobTransport({ local = runJobAction, loadMesh = () => hostModule('mesh'), issueAdmission = issuePeerJobAdmission } = {}) {
  return async (action, args, node) => {
    if (args.id) ({ id: args.id, node } = parseId(args.id));
    const peer = await resolvePeer(node, loadMesh);
    return peer ? forward(peer, action, args, issueAdmission) : local(action, args);
  };
}
