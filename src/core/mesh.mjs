// Compatibility bindings only; implementation is owned by the installed plugin.
// The owner imports the host configuration. Finish initializing it before loading the owner.
import './config.mjs';
import { loadPluginModule, unavailablePluginOperation } from './plugin-runtime.mjs';
const owner = await loadPluginModule('mesh', 'mesh');
export const normalizeHostname = owner.normalizeHostname;
export const meshNodeDocSlug = owner.meshNodeDocSlug;
export const meshNodeKey = owner.meshNodeKey;
export const clearMeshStatusCache = owner.clearMeshStatusCache;
export const isMeshAvailable = owner.isMeshAvailable;
export const getMeshSelf = owner.getMeshSelf;
export const getMeshIp = owner.getMeshIp;
export const getMeshHostname = owner.getMeshHostname;
export const getMeshPeers = owner.getMeshPeers;
export const meshVaultRoot = owner.meshVaultRoot;
export const listMeshNodeEntities = owner.listMeshNodeEntities;
export const entityForPeer = owner.entityForPeer;
export const mergeLivePeersWithEntities = owner.mergeLivePeersWithEntities;
export const listEnrichedMeshNodes = owner.listEnrichedMeshNodes;
export const attachSelfInterfaces = owner.attachSelfInterfaces;
export const findMeshNode = owner.findMeshNode;
export const setMeshNodeAccess = owner.setMeshNodeAccess;
export const ensureMeshNodeEntities = owner.ensureMeshNodeEntities;
export const patchOwnMeshNode = owner.patchOwnMeshNode;
export const execMeshCommand = owner.execMeshCommand;
// Mesh 0.3.6 and later: work that outlives one exec runs as a job; older owners have none.
export const startMeshJob = owner.startMeshJob;
export const readMeshJob = owner.readMeshJob;
export const resolveMeshControlUrl = owner.resolveMeshControlUrl;
