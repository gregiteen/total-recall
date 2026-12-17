/** Mesh admission uses the existing Auth-owned mesh credential, never a new secret store.
 * A proof is bound to the destination, source, exact command/input, workspace, expiry and a one-use nonce.
 * Mesh credential holders are trusted operator nodes, not arbitrary managed workers.
 */
import { createHmac, createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { isOrchestratorContext } from './submission-guard.mjs';
import { configDir } from './paths.mjs';
import { assertSubmissionOpen } from './configuration.mjs';

export const PEER_ADMISSION_FLAG = '--peer-admission';
const domain = 'total-recall/meta-harness/peer-admission/v1';
const ttl = 120_000;
const nodeName = value => typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : '';
const sameWorkspace = (a,b) => { if (a === b) return true; try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; } };
const hash = value => createHash('sha256').update(value).digest('hex');
const sig = (value, secret) => createHmac('sha256', createHmac('sha256', secret).update(domain).digest()).update(JSON.stringify(value)).digest('hex');
const deny = () => Object.assign(new Error('Verified Mesh orchestration admission is required.'), { status: 403 });
const isCommand = argv => Array.isArray(argv) && argv[0] === 'total-recall' && argv[1] === 'meta-harness' &&
  (['dispatch', 'route', 'coordinate', 'review', 'resume', 'fork', 'usage-retry', 'process'].includes(argv[2]) ||
    argv[2] === 'peer-job-action' && argv.length === 4 && ['create', 'orchestrate-placement'].includes(argv[3])) &&
  argv.every(x => typeof x === 'string' && !x.includes('\0')) && !argv.includes(PEER_ADMISSION_FLAG);
const validRequest = ({ argv, input, cwd }) => isCommand(argv) && typeof input === 'string' &&
  Buffer.byteLength(input) <= 65536 && typeof cwd === 'string' && path.isAbsolute(cwd);

async function meshTrust() {
  const { hostModule } = await import('./executor.mjs');
  const { loadPluginModule } = await hostModule('plugin-runtime');
  const mesh = await hostModule('mesh');
  const auth = await loadPluginModule('mesh', 'mesh-auth');
  const secret = await auth.getMeshSyncToken();
  const self = nodeName(mesh.getMeshSelf()?.hostname);
  if (!secret || !self) throw deny();
  return { secret, self, known: node => Boolean(mesh.findMeshNode(node)) };
}

export async function issuePeerAdmission({ target, argv, input = '', cwd }, { trust = meshTrust, now = Date.now } = {}) {
  if (!isOrchestratorContext() || process.env.TR_META_HARNESS_RUN || !validRequest({ argv, input, cwd })) throw deny();
  const { secret, self, known } = await trust();
  target = nodeName(target);
  if (!isOrchestratorContext() || !secret || !self || !target || !known(target)) throw deny();
  await assertSubmissionOpen();
  const claims = [1, nodeName(self), target, now(), randomUUID(), cwd, hash(JSON.stringify(argv)), hash(input)];
  return { claims, proof: sig(claims, secret), input };
}

async function consumeNonce(nonce, issued, now) {
  const { PluginStateStore } = await import('./ssss-store.mjs');
  const file = path.join(configDir({ ...process.env, TR_SECRETS_BRAIN: process.env.TR_GLOBAL_BRAIN_DIR }), 'peer-admission-nonces.json');
  for (;;) {
    const store = new PluginStateStore(file, 'meta-harness');
    const old = store.read([]);
    if (!Array.isArray(old) || old.some(row => !Array.isArray(row) || typeof row[0] !== 'string' || !Number.isFinite(row[1]))) throw deny();
    const rows = old.filter(row => row[1] >= now - ttl);
    if (rows.some(row => row[0] === nonce)) throw deny();
    try { store.write([...rows, [nonce, issued]]); return; }
    catch (error) { if (!/version conflict/i.test(error.message)) throw error; }
  }
}

export async function verifyPeerAdmission({ argv, cwd, packet }, { trust = meshTrust, now = Date.now, consume = consumeNonce } = {}) {
  if (process.env.TR_META_HARNESS_RUN || !packet || !validRequest({ argv, cwd, input: packet.input })) throw deny();
  const { claims, proof, input } = packet;
  if (!Array.isArray(claims) || claims.length !== 8 || typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) throw deny();
  const [version, source, target, issued, nonce, workspace, commandHash, inputHash] = claims;
  const time = now();
  if (version !== 1 || !Number.isSafeInteger(issued) || issued > time + 5000 || issued < time - ttl ||
      typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce) || !sameWorkspace(workspace, cwd) ||
      commandHash !== hash(JSON.stringify(argv)) || inputHash !== hash(input)) throw deny();
  const { secret, self, known } = await trust();
  if (!secret || target !== nodeName(self) || !source || !known(source)) throw deny();
  if (!timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(sig(claims, secret), 'hex'))) throw deny();
  await assertSubmissionOpen();
  await consume(nonce, issued, time);
  return input;
}

// The service action and its exact serialized body are signed separately from CLI arguments.
export const peerJobActionRequiresAdmission = action => ['create', 'orchestrate-placement'].includes(action);
const jobActionArgv = action => ['total-recall', 'meta-harness', 'peer-job-action', action];
export async function issuePeerJobAdmission(target, action, args, dependencies) {
  if (!peerJobActionRequiresAdmission(action)) throw deny();
  return issuePeerAdmission({ target, argv: jobActionArgv(action), input: JSON.stringify(args), cwd: '/' }, dependencies);
}
export async function verifyPeerJobAdmission(action, args, packet, dependencies) {
  if (!peerJobActionRequiresAdmission(action) || packet?.input !== JSON.stringify(args)) throw deny();
  await verifyPeerAdmission({ argv: jobActionArgv(action), cwd: '/', packet }, dependencies);
}
