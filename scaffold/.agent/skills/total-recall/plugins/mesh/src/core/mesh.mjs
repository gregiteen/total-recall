import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  defaultVaultRoot,
  findVfsDocumentByPath,
  listVfsDocumentsUnder,
} from './vfs-documents.mjs';
import { logger } from './logger.mjs';
import { STATUS_TIMEOUT_MS, resolveTailscaleBinary } from './tailscale-cli.mjs';
import { buildSshArgs, resolveNodeAccess } from './mesh-access.mjs';
import runtimeConfig from './config.mjs';

const CACHE_MS = 2_000;

let cachedStatus = null;
let cachedAt = 0;
let pendingStatusRead = null;

export function refreshMeshStatus() {
  if (pendingStatusRead) return pendingStatusRead;
  // The CLI is not on PATH for macOS GUI installs, where it lives inside the
  // app bundle — so resolve it the same way enrollment does.
  pendingStatusRead = new Promise((resolve) => {
    execFile(resolveTailscaleBinary(), ['status', '--json'], {
      encoding: 'utf8', timeout: STATUS_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error || !stdout) {
        // Keep the last complete observation; never block the caller while the
        // Tailscale client is slow or unavailable.
        logger.info('mesh', `Could not read mesh status: ${error?.message || (stderr || '').trim().slice(0, 200) || 'no output'}`);
        resolve(cachedStatus);
        return;
      }
      try {
        cachedStatus = JSON.parse(stdout);
        cachedAt = Date.now();
        resolve(cachedStatus);
      } catch {
        logger.info('mesh', 'Could not read mesh status: invalid JSON response');
        resolve(cachedStatus);
      }
    });
  }).finally(() => { pendingStatusRead = null; });
  return pendingStatusRead;
}

function readMeshStatus() {
  if (!cachedStatus || Date.now() - cachedAt >= CACHE_MS) void refreshMeshStatus();
  return cachedStatus;
}

/**
 * Status that every synchronous getter can rely on.
 *
 * The synchronous getters only start a refresh and return what is cached, so
 * in a fresh process — every CLI command and plugin operation — they saw
 * nothing: the mesh read as unavailable and this machine as an offline,
 * vault-only node, which sent an agent away believing its own host was down.
 * Async callers await this first. It waits for a real read only when nothing
 * has been read yet (or the cache was just cleared); a warm cache is returned
 * at once and refreshed in the background, so long-running servers never block.
 */
export async function ensureMeshStatus() {
  if (!cachedStatus) return refreshMeshStatus();
  return readMeshStatus();
}

/**
 * Strip MagicDNS trailing dots so self/peer hostname forms match.
 * Exported for unit tests and any caller that compares hostnames.
 */
export function normalizeHostname(value) {
  if (value == null || value === '') return null;
  return String(value).replace(/\.$/, '') || null;
}

/**
 * Derive a stable, portable VFS slug from a live hostname.
 * No personal device names are hardcoded — slug follows discovery.
 */
export function meshNodeDocSlug(hostname) {
  const base = normalizeHostname(hostname) || 'unknown-node';
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'unknown-node';
}

/**
 * Canonical identity for a node, independent of DNS suffix.
 *
 * A tailnet appends its own domain, so the same machine appears as `box`,
 * `box.mesh`, and `box.mesh.example.org` depending on who is asking and when
 * the tailnet was last renamed. Keying entities on the full name therefore
 * mints a fresh duplicate document every time that suffix changes, which is
 * how one host ended up with several entities describing it.
 */
export function meshNodeKey(hostname) {
  const base = normalizeHostname(hostname);
  if (!base) return '';
  return meshNodeDocSlug(String(base).split('.')[0] || base);
}

function normalizeNode(node, self = false) {
  return {
    id: typeof node?.ID === 'string' && node.ID.trim() ? node.ID : null,
    hostname: normalizeHostname(node?.DNSName) || node?.HostName || null,
    // The name the machine reports for itself, which is what the control
    // server lists it under. It differs from the DNS name whenever the node was
    // renamed (a host listed as `web-1` answers as `cloud.mesh…`),
    // and it is not unique, so it is an identity to match, never a key.
    os_hostname: node?.HostName || null,
    ip: node?.TailscaleIPs?.[0] || null,
    ips: Array.isArray(node?.TailscaleIPs) ? node.TailscaleIPs : [],
    online: !!node?.Online,
    self,
    os: node?.OS || null,
  };
}

export function clearMeshStatusCache() {
  cachedStatus = null;
  cachedAt = 0;
  pendingStatusRead = null;
}

export function isMeshAvailable() {
  const status = readMeshStatus();
  return status?.BackendState === 'Running' && !!status.Self;
}

export function getMeshSelf() {
  const self = readMeshStatus()?.Self;
  return self ? normalizeNode(self, true) : null;
}

export function getMeshIp() {
  return getMeshSelf()?.ip || null;
}

export function getMeshHostname() {
  return getMeshSelf()?.hostname || null;
}

export function getMeshPeers({ includeSelf = false } = {}) {
  const status = readMeshStatus();
  if (!status) return [];
  const peers = Object.values(status.Peer || {}).map((peer) => normalizeNode(peer));
  if (includeSelf && status.Self) peers.push(normalizeNode(status.Self, true));
  return peers.filter((peer) => peer.hostname && peer.ip);
}

/**
 * Where mesh node entities live: the machine's global brain.
 *
 * How to reach a machine is a fact about the machine, not about whichever
 * repository a command happened to run in. Resolving it from the active
 * (usually project) brain meant a login recorded in one repo was invisible from
 * every other repo on the same machine, so each one rediscovered it from
 * scratch. `AGENT_DIR` still pins the root, matching `resolveBrainDir`.
 */
export function meshVaultRoot() {
  if (process.env.AGENT_DIR) {
    return path.join(process.env.AGENT_DIR, 'skills', 'total-recall', 'memory-vault');
  }
  return path.join(runtimeConfig.globalBrainDir, 'memory-vault');
}

function readMeshNodeDocs(vaultRoot) {
  return listVfsDocumentsUnder('system/mesh-nodes', vaultRoot)
    .filter((doc) => doc.type === 'mesh_node')
    .map((doc) => ({ ...doc, _vault_root: vaultRoot }));
}

/** Read only the explicitly selected mesh vault. */
export function listMeshNodeEntities(vaultRoot = meshVaultRoot()) {
  return readMeshNodeDocs(vaultRoot);
}

/**
 * Merge live control-plane peers with vault mesh_node entity variables.
 * Live online/ip always win; role/labels/capabilities/notes come from the entity.
 */
/**
 * The entity describing a peer: by hostname first, then by mesh address.
 *
 * The address fallback exists for a machine whose hostname changed. It must
 * not claim an entity whose hostname is a DIFFERENT machine: Headscale hands a
 * freed address to the next node that enrolls, so a stale entity at that
 * address belongs to whoever held it before. Matching it attached a new
 * Chromebook to an old MacBook's record, login included.
 */
export function entityForPeer(peer, entities = [], otherHosts = new Set()) {
  const host = meshNodeKey(peer?.hostname);
  if (host) {
    const byName = entities.find((e) => meshNodeKey(e.hostname) === host);
    if (byName) return byName;
  }
  if (!peer?.ip) return null;
  return (
    entities.find((e) => {
      if (!e.ip || String(e.ip) !== String(peer.ip)) return false;
      const entHost = meshNodeKey(e.hostname);
      return !entHost || !otherHosts.has(entHost);
    }) || null
  );
}

export function mergeLivePeersWithEntities(peers, entities = []) {
  const liveHosts = new Set(peers.map((p) => meshNodeKey(p.hostname)).filter(Boolean));

  const merged = peers.map((peer) => {
    const host = meshNodeKey(peer.hostname);
    const others = new Set([...liveHosts].filter((h) => h !== host));
    return enrichPeerWithEntity(peer, entityForPeer(peer, entities, others));
  });

  const seen = new Set(
    merged.map((m) => meshNodeKey(m.hostname) || m.ip).filter(Boolean),
  );

  // Vault-only entities (registered but not currently on the mesh).
  for (const ent of entities) {
    const key = meshNodeKey(ent.hostname) || ent.ip;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(
      enrichPeerWithEntity(
        {
          hostname: ent.hostname || null,
          ip: ent.ip || null,
          online: false,
          self: false,
          os: ent.os || null,
        },
        ent,
        { vault_only: true },
      ),
    );
  }

  return merged;
}

function enrichPeerWithEntity(peer, ent, extra = {}) {
  const transports = Array.isArray(peer.transports)
    ? peer.transports
    : Array.isArray(ent?.transports)
      ? ent.transports
      : peer.ip
        ? ['mesh']
        : [];
  return {
    id: peer.id ?? null,
    hostname: peer.hostname,
    os_hostname: peer.os_hostname || null,
    ip: peer.ip || ent?.ip || null,
    ips: Array.isArray(peer.ips) && peer.ips.length ? peer.ips : [peer.ip || ent?.ip].filter(Boolean),
    lan_ip: peer.lan_ip || ent?.lan_ip || null,
    brain_port: ent?.brain_port || null,
    online: !!peer.online,
    self: !!peer.self,
    os: peer.os || ent?.os || null,
    role: ent?.role ?? null,
    labels: Array.isArray(ent?.labels) ? ent.labels : [],
    capabilities: Array.isArray(ent?.capabilities) ? ent.capabilities : [],
    notes: ent?.notes ?? null,
    title: ent?.title || peer.hostname,
    description: ent?.description || null,
    last_heartbeat: ent?.last_heartbeat || null,
    entity_path: ent?.vfs_path || null,
    has_entity: !!ent,
    vault_only: !!extra.vault_only,
    transports: [...new Set(transports)],
    interfaces: Array.isArray(peer.interfaces)
      ? peer.interfaces
      : Array.isArray(ent?.interfaces)
        ? ent.interfaces
        : [],
    io: peer.io || ent?.io || null,
    // Access is entity-only: the control server has no idea which account you
    // log in as, so live discovery can never supply or override it.
    access: ent?.access || null,
  };
}

/** Live peers + vault entity variables for API/UI. */
export function listEnrichedMeshNodes(vaultRoot = meshVaultRoot()) {
  const live = getMeshPeers({ includeSelf: true }).map((p) => ({
    ...p,
    transports: p.ip ? ['mesh'] : [],
  }));
  const entities = listMeshNodeEntities(vaultRoot);
  return mergeLivePeersWithEntities(live, entities);
}

/**
 * Attach local interface snapshot + LAN IPs onto the self enriched node.
 * Interface list is live host data (entity variables), not a device name table.
 */
export function attachSelfInterfaces(nodes, interfacesSummary = null) {
  let summary = interfacesSummary;
  if (!summary) {
    try {
      // Lazy import path avoided — call from routes with precomputed summary.
      return nodes;
    } catch {
      return nodes;
    }
  }
  return nodes.map((n) => {
    if (!n.self) return n;
    const lanIps = summary
      .flatMap((i) => i.ipv4 || [])
      .filter(Boolean);
    return {
      ...n,
      interfaces: summary,
      lan_ip: lanIps[0] || n.lan_ip || null,
      transports: [...new Set([...(n.transports || []), ...(n.ip ? ['mesh'] : []), ...(lanIps.length ? ['lan'] : [])])],
    };
  });
}

function isInVault(doc, vaultRoot) {
  return !doc?._vault_root || path.resolve(doc._vault_root) === path.resolve(vaultRoot);
}

function findEntityForSelf(self, vaultRoot) {
  const entities = listMeshNodeEntities(vaultRoot);
  const host = meshNodeKey(self.hostname);
  const otherHosts = new Set(
    getMeshPeers({ includeSelf: true })
      .map((p) => meshNodeKey(p.hostname))
      .filter((h) => h && h !== host),
  );
  return entityForPeer(self, entities, otherHosts);
}

const isAddressLike = (value) => value.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
const cleanName = (value) => String(value).trim().replace(/\.$/, '').toLowerCase();

function meshNodeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** A control-server entry no live peer or entity accounts for. */
function registryOnlyNode(entry) {
  const addresses = (entry.ipAddresses || []).map(String);
  const name = entry.givenName || entry.name || null;
  return {
    hostname: name,
    os_hostname: entry.name || null,
    ip: addresses[0] || null,
    ips: addresses,
    lan_ip: null,
    online: entry.online === true,
    self: false,
    title: name,
    has_entity: false,
    vault_only: false,
    registry_only: true,
    registry_id: entry.id == null ? null : String(entry.id),
    access: null,
  };
}

/**
 * Every node reference can be resolved against, each with the identities an
 * operator might type: what the local daemon reports (DNS name, the machine's
 * own hostname, every address), what the vault records (title, LAN address),
 * and what the control server lists (`name`, `givenName`, `id`).
 *
 * Registry entries join a node by a shared address. An entry nothing claims
 * becomes a node of its own, so a machine only the control server knows about
 * still resolves; it carries no access, which callers report as such.
 */
function meshNodeCandidates(nodes = [], registry = null) {
  const entries = Array.isArray(registry) ? registry : [];
  const claimed = new Set();
  const identities = (node, entry) => {
    const names = [node.hostname, node.os_hostname, node.title, entry?.name, entry?.givenName].filter(Boolean);
    return {
      addresses: new Set(
        [node.ip, node.lan_ip, ...(node.ips || []), ...(entry?.ipAddresses || [])]
          .filter(Boolean)
          .map((v) => String(v).toLowerCase()),
      ),
      names: new Set(names.map(cleanName)),
      keys: new Set(names.map(meshNodeKey).filter(Boolean)),
      id: entry?.id == null || entry.id === '' ? null : String(entry.id),
    };
  };

  const candidates = nodes.map((node) => {
    const own = new Set([node.ip, ...(node.ips || [])].filter(Boolean).map(String));
    const index = entries.findIndex(
      (e, i) => !claimed.has(i) && (e.ipAddresses || []).some((ip) => own.has(String(ip))),
    );
    if (index !== -1) claimed.add(index);
    return { node, ids: identities(node, index === -1 ? null : entries[index]) };
  });
  entries.forEach((entry, i) => {
    if (claimed.has(i)) return;
    const node = registryOnlyNode(entry);
    candidates.push({ node, ids: identities(node, entry) });
  });
  return candidates;
}

/**
 * Resolve a node reference against every identity `mesh nodes` can print.
 *
 * Precedence, first tier with a match wins: exact address, exact whole name,
 * first-label key (never for an address, whose first label is shared by every
 * node on the range), then the control server's node id.
 *
 * A machine's own hostname is not unique (two phones both report `localhost`),
 * so a reference that matches two machines in the deciding tier is refused
 * rather than resolved to whichever came first: `exec` would otherwise run on
 * the wrong host. A vault-only record that shares a match with a live or
 * registered node is set aside first — Headscale reassigns a freed address, so
 * a stale record at that address describes the machine that held it before.
 *
 * Pure: callers supply the nodes and, optionally, the registry.
 *
 * @returns {object|null} the matching node; throws MESH_NODE_AMBIGUOUS
 */
export function matchMeshNode(nameOrAddress, nodes = [], registry = null) {
  const wanted = String(nameOrAddress || '').trim();
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  const exact = cleanName(wanted);
  const key = isAddressLike(wanted) ? '' : meshNodeKey(wanted);
  const candidates = meshNodeCandidates(nodes, registry);

  const tiers = [
    (ids) => ids.addresses.has(lower),
    (ids) => ids.names.has(exact),
    (ids) => !!key && ids.keys.has(key),
    (ids) => ids.id === wanted,
  ];

  for (const matches of tiers) {
    const hits = candidates.filter((c) => matches(c.ids));
    if (!hits.length) continue;
    const current = hits.filter((c) => !c.node.vault_only);
    const pool = current.length ? current : hits;
    if (pool.length > 1) {
      const names = pool.map((c) => `${c.node.hostname || '?'} (${c.node.ip || 'no address'})`);
      throw meshNodeError(
        'MESH_NODE_AMBIGUOUS',
        `"${wanted}" matches more than one mesh node: ${names.join(', ')}. Use its address or full name.`,
      );
    }
    return pool[0].node;
  }
  return null;
}

/** Find an enriched node (live + vault, plus `registry` when given) synchronously. */
export function findMeshNode(nameOrAddress, vaultRoot = meshVaultRoot(), registry = null) {
  return matchMeshNode(nameOrAddress, listEnrichedMeshNodes(vaultRoot), registry);
}

async function fetchMeshRegistry(brainDir) {
  const { headscaleFetch } = await import('./headscale-client.mjs');
  const data = await headscaleFetch('/api/v1/node', {}, brainDir);
  return Array.isArray(data?.nodes) ? data.nodes : [];
}

/**
 * The one resolver every command that takes a node goes through.
 *
 * Local discovery and the vault answer first, so a name this machine already
 * knows never needs the control-server credential. Only on a miss is the
 * control server asked — that is where registry-only names and node ids live.
 * When it cannot be asked, the not-found error says why, so a locked secrets
 * store is never reported as a machine that does not exist.
 *
 * @param {string} nameOrAddress
 * @param {{vaultRoot?: string, brainDir?: string, nodes?: object[], fetchRegistry?: Function}} [options]
 * @returns {Promise<object>} the node; throws MESH_NODE_NOT_FOUND or MESH_NODE_AMBIGUOUS
 */
export async function resolveMeshNode(nameOrAddress, options = {}) {
  const wanted = String(nameOrAddress || '').trim();
  if (!wanted) throw meshNodeError('MESH_NODE_NOT_FOUND', 'A mesh node name or address is required.');
  if (!options.nodes) await ensureMeshStatus();
  const nodes = options.nodes || listEnrichedMeshNodes(options.vaultRoot || meshVaultRoot());

  const local = matchMeshNode(wanted, nodes);
  if (local) return local;

  let registry = null;
  let registryError = null;
  try {
    registry = await (options.fetchRegistry || fetchMeshRegistry)(options.brainDir);
  } catch (err) {
    registryError = err;
  }
  const found = registry ? matchMeshNode(wanted, nodes, registry) : null;
  if (found) return found;

  throw meshNodeError(
    'MESH_NODE_NOT_FOUND',
    `No mesh node matches "${wanted}".` +
      (registryError ? ` The control server could not be asked: ${registryError.message}` : ''),
  );
}

/**
 * Record how to reach a node.
 *
 * Creates the entity when a peer has never had one — remote nodes only get a
 * document when something writes to them, and access is usually the first
 * thing anyone knows about a machine they did not install Total Recall on.
 */
export async function setMeshNodeAccess(nameOrAddress, accessPatch, options = {}) {
  const vaultRoot = options.vaultRoot || meshVaultRoot();
  let node;
  try {
    node = await resolveMeshNode(nameOrAddress, { vaultRoot, brainDir: options.brainDir });
  } catch (err) {
    if (err.code === 'MESH_NODE_NOT_FOUND') return { written: false, reason: 'node-not-found', error: err.message };
    if (err.code === 'MESH_NODE_AMBIGUOUS') return { written: false, reason: 'node-ambiguous', error: err.message };
    throw err;
  }

  const entities = listMeshNodeEntities(vaultRoot);
  const otherHosts = new Set(
    listEnrichedMeshNodes(vaultRoot)
      .filter((n) => !n.vault_only)
      .map((n) => meshNodeKey(n.hostname))
      .filter((h) => h && h !== meshNodeKey(node.hostname)),
  );
  const known = entityForPeer(node, entities, otherHosts);
  // A record read from another brain layer is merged, but the write always
  // lands in this vault, so only a document that lives here can be patched.
  const existing = known && isInVault(known, vaultRoot) ? known : null;

  // Merge rather than replace: setting only a port must not erase the user.
  const merged = { ...(known?.access || {}), ...accessPatch };
  for (const [key, value] of Object.entries(merged)) {
    if (value === null || value === undefined) delete merged[key];
  }

  const now = new Date().toISOString();
  const { processViaPackageKernel } = await import('./ssss-kernel-bridge.mjs');
  const vfsPath = existing?.vfs_path || `system/mesh-nodes/${meshNodeKey(node.hostname)}.md`;

  const envelope = existing
    ? {
        type: 'patch',
        path: vfsPath,
        patches: {
          access: merged,
          timestamp: now,
          // A patch is validated against the whole resulting document, and the
          // earliest node entities were written before title/description became
          // required. Without backfilling them here, every write to one of
          // those documents fails validation forever — the node can never be
          // given an access record, which is exactly what it needs most.
          ...(existing.title ? {} : { title: node.hostname }),
          ...(existing.description
            ? {}
            : { description: `Mesh node entity for ${node.hostname}.` }),
        },
      }
    : {
        type: 'operation',
        path: vfsPath,
        content: [
          '---',
          'type: mesh_node',
          `title: ${JSON.stringify(node.hostname)}`,
          `description: ${JSON.stringify(`Mesh node entity for ${node.hostname}.`)}`,
          `timestamp: ${now}`,
          `hostname: ${JSON.stringify(node.hostname)}`,
          `ip: ${node.ip == null ? 'null' : JSON.stringify(node.ip)}`,
          `status: ${node.online ? 'online' : 'offline'}`,
          `os: ${node.os == null ? 'null' : JSON.stringify(node.os)}`,
          `lan_ip: ${node.lan_ip == null ? 'null' : JSON.stringify(node.lan_ip)}`,
          `access: ${JSON.stringify(merged)}`,
          '---',
          '',
          '<!-- Access variables (login account, port, key path) live here so every',
          '     machine and agent on the mesh resolves them the same way. -->',
          '',
        ].join('\n'),
      };

  const result = await processViaPackageKernel(
    {
      ...envelope,
      idempotency_key: crypto.randomUUID(),
      workspace_id: options.workspace_id || 'default',
      actor: { role: 'system' },
    },
    vaultRoot,
    { agentRole: 'system' },
  );

  return { written: !!result?.success, path: vfsPath, access: merged, result };
}

/**
 * Ensure every live mesh peer has an entity document.
 *
 * `patchOwnMeshNode()` describes only the machine it runs on, so a peer that
 * will never run a brain can never be described: a phone cannot run one, a
 * control-plane droplet may not, and a machine that is simply switched off
 * never gets the chance. On a five-node tailnet that left three nodes with no
 * entity at all — including the always-on host, which is the one an agent is
 * most likely to need access details for.
 *
 * Offline peers are deliberately skipped rather than created. A node that has
 * not been seen in weeks is usually a dead registration, and minting an entity
 * for it re-legitimises something the operator may be trying to retire. They
 * are reported instead, so the choice stays with the person.
 *
 * Creation goes through `setMeshNodeAccess`, so it is the same Operation
 * Contract path as every other entity write — never a raw file write.
 *
 * Discovery and the writer are injectable so this is testable without a live
 * tailnet or a real vault; production callers pass neither.
 *
 * @param {{vaultRoot?: string, includeOffline?: boolean, peers?: object[],
 *          entities?: object[], write?: Function}} [options]
 * @returns {Promise<{created: string[], skipped_offline: string[], existing: number}>}
 */
export async function ensureMeshNodeEntities(options = {}) {
  const vaultRoot = options.vaultRoot || meshVaultRoot();
  if (!options.peers) await ensureMeshStatus();
  const peers = options.peers || getMeshPeers({ includeSelf: true });
  const entities = options.entities || listMeshNodeEntities(vaultRoot);
  const write = options.write || ((host) => setMeshNodeAccess(host, {}, { vaultRoot }));

  const knownKeys = new Set(entities.map((e) => meshNodeKey(e.hostname)).filter(Boolean));
  const knownIps = new Set(entities.map((e) => e.ip).filter(Boolean).map(String));

  const created = [];
  const skippedOffline = [];

  for (const peer of peers) {
    if (!peer.hostname) continue;
    // Match on either identity: the same host can be recorded under a bare or
    // suffixed name, and creating a second document for it is the duplicate
    // problem meshNodeKey exists to prevent.
    if (knownKeys.has(meshNodeKey(peer.hostname))) continue;
    if (peer.ip && knownIps.has(String(peer.ip))) continue;

    if (!peer.online && !options.includeOffline) {
      skippedOffline.push(peer.hostname);
      continue;
    }

    const res = await write(peer.hostname);
    if (res.written) {
      created.push(peer.hostname);
      knownKeys.add(meshNodeKey(peer.hostname));
      if (peer.ip) knownIps.add(String(peer.ip));
    }
  }

  return { created, skipped_offline: skippedOffline, existing: entities.length };
}

/**
 * Upsert **this** node's mesh_node entity from live discovery.
 * Does not hardcode device names — slug and fields come from Tailscale self.
 * Preserves existing entity variables (role, labels, capabilities, notes, body).
 */
function localLoginUser() {
  try {
    return os.userInfo().username || null;
  } catch {
    return process.env.USER || process.env.USERNAME || null;
  }
}

export async function patchOwnMeshNode(options = {}) {
  await ensureMeshStatus();
  const self = getMeshSelf();
  if (!self?.hostname) {
    return { self: null, written: false, reason: 'mesh-unavailable' };
  }

  const vaultRoot = options.vaultRoot || meshVaultRoot();
  const known = findEntityForSelf(self, vaultRoot);
  const existing = known && isInVault(known, vaultRoot) ? known : null;
  const slug = existing
    ? path.basename(existing.vfs_path, '.md')
    : meshNodeKey(self.hostname);
  const vfsPath = existing?.vfs_path || `system/mesh-nodes/${slug}.md`;
  const now = new Date().toISOString();
  const status = self.online ? 'online' : 'offline';

  const { processViaPackageKernel } = await import('./ssss-kernel-bridge.mjs');

  const requiredMeta = {
    title: existing?.title || self.hostname,
    description:
      existing?.description ||
      `Mesh node entity for ${self.hostname} (variables live on this document; product code does not hardcode devices).`,
    timestamp: now,
  };

  let interfacesSummary = [];
  try {
    const { summarizeInterfacesForEntity } = await import('./network-interfaces.mjs');
    interfacesSummary = summarizeInterfacesForEntity();
  } catch {
    interfacesSummary = existing?.interfaces || [];
  }
  const lanIp =
    interfacesSummary.flatMap((i) => i.ipv4 || []).find(Boolean) || existing?.lan_ip || null;

  let ioProfile = existing?.io || null;
  try {
    const { detectDeviceIo, mergeIoProfiles } = await import('./device-io.mjs');
    const liveIo = detectDeviceIo();
    ioProfile = mergeIoProfiles(liveIo, existing?.io || null);
  } catch {
    // optional
  }

  // Fold I/O channels into capabilities tags for agents (deduped).
  const ioChannels = Array.isArray(ioProfile?.channels) ? ioProfile.channels : [];
  const priorCaps = Array.isArray(existing?.capabilities) ? existing.capabilities : [];
  const capabilities = [...new Set([...priorCaps, ...ioChannels.map((c) => `io:${c}`)])];

  // Which Tailscale build this machine runs decides whether the control server
  // can authorise SSH to it, or whether callers still need their own keys.
  // Recording it here makes it a mesh fact: every other node learns what this
  // one can do without having to log in and look — which is the only way to
  // find out otherwise, and needs the very access this may be missing.
  // `getMeshSelf()` answered, so the client did run; only the build is in doubt.
  const { classifyTailscaleVariant, meshSshFromVariant } = await import('./mesh-access.mjs');
  const { hasTailscaleDaemon } = await import('./tailscale-cli.mjs');
  const variant = classifyTailscaleVariant({
    platform: process.platform,
    hasClient: true,
    hasDaemon: hasTailscaleDaemon(),
  });
  // This machine is the one authority on its own login account. Recording it
  // here is what lets every other node reach it without guessing: the account
  // is a property of the host that the control server cannot supply. An
  // account an operator set deliberately (a dedicated ssh user) is kept.
  const priorAccess = known?.access || {};
  const access = {
    ...priorAccess,
    ...(priorAccess.ssh_user ? {} : { ssh_user: localLoginUser(), source: 'self' }),
    tailscale_variant: variant,
    mesh_ssh: meshSshFromVariant(variant),
  };

  const livePatches = {
    hostname: self.hostname,
    ip: self.ip,
    status,
    last_heartbeat: now,
    os: self.os,
    interfaces: interfacesSummary,
    lan_ip: lanIp,
    brain_port: options.brainPort || runtimeConfig.port,
    transports: [...new Set(['mesh', ...(lanIp ? ['lan'] : [])])],
    io: ioProfile,
    capabilities,
    // Merged, never replaced: probing must not erase a recorded login account.
    access,
    ...requiredMeta,
  };

  let result;
  if (existing || findVfsDocumentByPath(vfsPath, vaultRoot)) {
    result = await processViaPackageKernel(
      {
        type: 'patch',
        idempotency_key: crypto.randomUUID(),
        path: vfsPath,
        workspace_id: options.workspace_id || 'default',
        actor: { role: 'system' },
        patches: livePatches,
      },
      vaultRoot,
      { agentRole: 'system' },
    );
  } else {
    const yamlLines = [
      '---',
      'type: mesh_node',
      `title: ${JSON.stringify(requiredMeta.title)}`,
      `description: ${JSON.stringify(requiredMeta.description)}`,
      `timestamp: ${now}`,
      `hostname: ${JSON.stringify(self.hostname)}`,
      `ip: ${self.ip == null ? 'null' : JSON.stringify(self.ip)}`,
      `status: ${status}`,
      `last_heartbeat: ${now}`,
      `os: ${self.os == null ? 'null' : JSON.stringify(self.os)}`,
      'role: null',
      'labels: []',
      'notes: null',
      `lan_ip: ${lanIp == null ? 'null' : JSON.stringify(lanIp)}`,
      `transports: ${JSON.stringify(livePatches.transports)}`,
      `interfaces: ${JSON.stringify(interfacesSummary)}`,
      `io: ${JSON.stringify(ioProfile)}`,
      // Emitted once. A duplicate YAML key is resolved by last-one-wins, so a
      // stale earlier line survives review while contributing nothing.
      `capabilities: ${JSON.stringify(capabilities)}`,
      `access: ${JSON.stringify(access)}`,
      '---',
      '',
      '<!-- Entity space: I/O (screen/touch/mic/speaker) + notes/labels via SSSS patch. Agents use io.channels / ui_hints. -->',
      '',
    ];
    result = await processViaPackageKernel(
      {
        type: 'operation',
        idempotency_key: crypto.randomUUID(),
        path: vfsPath,
        workspace_id: options.workspace_id || 'default',
        actor: { role: 'system' },
        content: yamlLines.join('\n'),
      },
      vaultRoot,
      { agentRole: 'system' },
    );
  }

  return {
    self,
    written: !!result?.success,
    path: vfsPath,
    result,
  };
}

/**
 * Execute a command on a remote mesh node over SSH.
 *
 * @param {string} target - Node hostname or IP
 * @param {string} command - Shell command to execute
 * @param {object} options
 * @param {string} [options.vaultRoot]
 * @param {number} [options.timeoutMs=60000]
 * @param {boolean} [options.loginShell=true]
 * @returns {Promise<{ node: string, hostname: string, ip: string, exitCode: number, success: boolean, stdout: string, stderr: string }>}
 */
/**
 * Is `node` the machine running this command?
 *
 * Every host reaches itself through its own sshd, so `mesh ssh`/`mesh exec`
 * aimed at self is a misconfiguration, not a remote call: it burns an auth
 * round-trip, fails under `BatchMode` when this host holds no key for its own
 * account, and hides the real intent (work that belongs to the local machine).
 *
 * Identity comes only from what the local daemon and registry report: the
 * `self` flag, an exact address, or a whole hostname under any of its MagicDNS
 * forms. Short labels are compared for HOSTNAMES ONLY — applied to an address
 * they would compare the first octet, which every node on a shared range has
 * in common, and match unrelated peers. Never key on a device name, a tailnet
 * domain or an address range.
 */
export function isSelfNode(node, selfOverride) {
  if (!node) return false;
  if (node.self) return true;
  const self = selfOverride === undefined ? getMeshSelf() : selfOverride;
  if (!self) return false;

  const isAddress = (value) => value.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
  const clean = (v) => String(v || '').replace(/\.$/, '').toLowerCase();
  const selfValues = [self.hostname, self.ip, self.name].filter(Boolean).map(clean);
  const selfAddresses = new Set(selfValues.filter(isAddress));
  const selfNames = new Set(selfValues.filter((v) => !isAddress(v)));
  const selfLabels = new Set([...selfNames].map((v) => v.split('.')[0]));

  return [node.hostname, node.ip, node.name].filter(Boolean).map(clean).some((candidate) => {
    if (selfAddresses.has(candidate)) return true;
    if (selfNames.has(candidate)) return true;
    // A hostname may arrive fully qualified or bare; an address may not.
    return !isAddress(candidate) && selfLabels.has(candidate.split('.')[0]);
  });
}

/**
 * Does this remote command start work meant to outlive the ssh session?
 *
 * `nohup`, `setsid`, `disown`, a background `&`, `screen -d…` and `tmux … -d` are
 * the hand-made detach that `startMeshJob` replaces, with its own log, exit status
 * and job id. `&&` and redirections such as `2>&1` are not backgrounding, and
 * neither is anything the remote shell keeps literal inside quotes.
 */
export function backgroundsItself(command) {
  const text = String(command || '').replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
  if (/(^|[\s;&|(`])(nohup|setsid|disown)(\s|;|\)|$)/.test(text)) return true;
  if (/(^|[\s;&|(`])screen\s+[^;&|]*-\S*d/.test(text)) return true;
  if (/(^|[\s;&|(`])tmux\s+(new|new-session)\b[^;&|]*\s-d\b/.test(text)) return true;
  const unredirected = text.replace(/\d*>&\d*|&>>?|<&\d*/g, ' ');
  return /(^|[^&])&(?!&)/.test(unredirected);
}

// Only the job launcher may hand execMeshCommand a backgrounding command. A
// module-private symbol, so no caller outside this file can switch the check off.
const LAUNCH = Symbol('mesh-job-launch');
const JOB_DIR = '$HOME/.local/state/total-recall/mesh-jobs';
const JOB_ID = /^[A-Za-z0-9-]{1,80}$/;

/**
 * Run a command on a node as a job that survives the ssh session.
 *
 * The command is written to `<id>.sh` and run in its own session (`setsid`, or
 * `nohup` where the system has none), with output in `<id>.log` and its exit
 * status in `<id>.exit`. This is the one sanctioned detach: `execMeshCommand`
 * refuses commands that background themselves.
 *
 * @returns {Promise<{ node: string, hostname: string, job: string, state: 'started', log: string }>}
 */
export async function startMeshJob(target, command, options = {}) {
  if (!String(command || '').trim()) throw new Error('A job needs a command.');
  const id = `${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${crypto.randomBytes(4).toString('hex')}`;
  const script = Buffer.from(String(command), 'utf8').toString('base64');
  const launcher = [
    `d="${JOB_DIR}"`,
    'mkdir -p "$d"',
    `printf %s '${script}' | base64 -d > "$d/${id}.sh"`,
    'run=nohup; command -v setsid >/dev/null 2>&1 && run=setsid',
    `( $run /bin/sh -c '/bin/sh "$1" > "$2" 2>&1 < /dev/null; echo $? > "$3"' job "$d/${id}.sh" "$d/${id}.log" "$d/${id}.exit" > /dev/null 2>&1 < /dev/null & )`,
    `echo "${id}"`,
  ].join('; ');
  const res = await execMeshCommand(target, launcher, { ...options, timeoutMs: 30_000, [LAUNCH]: true });
  if (!res.success || res.stdout.split('\n').pop() !== id) {
    throw new Error(`The job could not be started on "${target}": ${res.stderr || res.stdout || `exit ${res.exitCode}`}`);
  }
  return { node: target, hostname: res.hostname, job: id, state: 'started', log: `${JOB_DIR.replace('$HOME', '~')}/${id}.log` };
}

/**
 * Read a job's state, exit code and log tail. With `waitSeconds`, poll every
 * `pollMs` until it is done or the wait ends; `remove` deletes a finished job's files.
 *
 * @returns {Promise<{ node: string, job: string, state: 'running'|'done', exit_code: number|null, log_tail: string, removed: boolean }>}
 */
export async function readMeshJob(target, id, options = {}) {
  if (!JOB_ID.test(String(id || ''))) throw new Error('A job id has only letters, digits and hyphens.');
  const tail = Number.isInteger(options.tail) && options.tail > 0 && options.tail <= 2000 ? options.tail : 50;
  const waitMs = Math.max(0, Number(options.waitSeconds) || 0) * 1000;
  const pollMs = options.pollMs ?? 5000;
  const exec = options.exec || execMeshCommand;
  const probe = `d="${JOB_DIR}"; if [ ! -f "$d/${id}.sh" ]; then echo state=missing; exit 0; fi; `
    + `if [ -f "$d/${id}.exit" ]; then echo "state=done exit=$(cat "$d/${id}.exit")"; else echo state=running; fi; `
    + `echo ---; tail -n ${tail} "$d/${id}.log" 2>/dev/null`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const res = await exec(target, probe, { ...options, timeoutMs: 30_000 });
    if (!res.success) throw new Error(`The job could not be read on "${target}": ${res.stderr || res.stdout || `exit ${res.exitCode}`}`);
    const [head = '', , ...log] = String(res.stdout).split('\n');
    if (head === 'state=missing') throw new Error(`No job "${id}" on "${target}".`);
    const done = /^state=done exit=(\d+)/.exec(head);
    if (done || Date.now() + pollMs > deadline) {
      let removed = false;
      if (done && options.remove) {
        const rm = await exec(target, `rm -f "${JOB_DIR}/${id}".sh "${JOB_DIR}/${id}".log "${JOB_DIR}/${id}".exit`, { ...options, timeoutMs: 30_000 });
        removed = rm.success;
      }
      return { node: target, job: id, state: done ? 'done' : 'running', exit_code: done ? Number(done[1]) : null, log_tail: log.join('\n'), removed };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export async function execMeshCommand(target, command, options = {}) {
  const { vaultRoot = meshVaultRoot(), timeoutMs = 60_000, loginShell = true } = options;
  if (options[LAUNCH] !== true && backgroundsItself(command)) {
    throw new Error(
      'This command backgrounds itself (nohup, setsid, disown, a background &, screen or tmux -d), and mesh exec runs commands to completion. '
      + `Run it as a job instead: total-recall mesh exec ${target} --detach <command>, then total-recall mesh job ${target} <id> --wait <seconds>.`,
    );
  }
  const node = await resolveMeshNode(target, { vaultRoot, brainDir: options.brainDir });
  if (isSelfNode(node)) {
    throw new Error(
      `"${node.hostname}" is this machine, and the mesh never tunnels a node into itself. `
      + 'Run the command locally; the mesh CLI addresses peers.',
    );
  }
  const resolved = resolveNodeAccess(node);
  if (!resolved.complete) {
    throw new Error(
      `No login account recorded for ${node.hostname}. Run 'total-recall mesh access ${target} --user <login>'`,
    );
  }

  const standardPath = 'export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:$HOME/.local/bin:$PATH";';
  const remoteCommand = `${standardPath} ${command}`;
  const sshArgs = buildSshArgs(resolved, {
    command: remoteCommand,
    extraOptions: ['BatchMode=yes', 'ConnectTimeout=10'],
  });

  return new Promise((resolve, reject) => {
    const proc = spawn('ssh', sshArgs);
    proc.stdin.on('error', error => { if(error.code!=='EPIPE') logger.error('mesh', 'Mesh stdin transport failed'); });
    proc.stdin.end(options.input || '');
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
      reject(new Error(`Command on "${target}" timed out after ${timeoutMs}ms.`));
    }, timeoutMs);

    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      resolve({
        node: target,
        hostname: node.hostname,
        ip: node.ip,
        exitCode: code ?? 1,
        success: code === 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Resolves the primary or Cloudflare Tunnel fallback URL for mesh control plane access.
 * Returns { url, source, is_fallback }
 *
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {string} [options.loginServer]
 * @returns {{ url: string|null, source: string, is_fallback: boolean }}
 */
export function resolveMeshControlUrl(options = {}) {
  const explicit = options.url || options.loginServer;
  if (explicit && String(explicit).trim()) {
    const clean = String(explicit).trim();
    return {
      url: clean.endsWith('/') ? clean.slice(0, -1) : clean,
      source: 'explicit',
      is_fallback: false
    };
  }

  const envPrimary = process.env.TR_LOGIN_SERVER || process.env.TR_HEADSCALE_URL;
  if (envPrimary && envPrimary.trim()) {
    const clean = envPrimary.trim();
    return {
      url: clean.endsWith('/') ? clean.slice(0, -1) : clean,
      source: 'env_primary',
      is_fallback: false
    };
  }

  const envTunnel = process.env.TR_CLOUDFLARE_TUNNEL_URL || process.env.CF_TUNNEL_URL;
  if (envTunnel && envTunnel.trim()) {
    const clean = envTunnel.trim();
    return {
      url: clean.endsWith('/') ? clean.slice(0, -1) : clean,
      source: 'cloudflare_tunnel_fallback',
      is_fallback: true
    };
  }

  return { url: null, source: 'none', is_fallback: false };
}
