import path from 'node:path';
import fs from 'node:fs/promises';
import { globalBrainDirFor } from '../../core/brain-registry.mjs';
import { profileDevice, isProfileDevice, initialProfiles, publicProfiles, changeProfiles, profileStateIssue } from '../../core/ui-layout-profiles.mjs';
import { Router } from 'express';
import { FileSystemVfs } from '@ssss/cli/vfs';
import matter from '../../core/frontmatter.mjs';
import { logger } from '../../core/logger.mjs';
import { writeVfsDocument } from '../../core/ssss-operation-service.mjs';
import { isLayoutId, isLayoutObject, layoutDocumentIssue, layoutIssue, layoutPath, layoutType } from '../../core/ui-layout-contract.mjs';
import { requireAuth, requireScope } from '../auth.mjs';
import { resolvePluginBrainTargets } from '../plugin-brain-targets.mjs';

const endpoint = '/api/layouts/:device/:plugin';
const router = Router();

async function layoutRequest(req, res) {
  res.set('Cache-Control', 'private, no-store');
  const { device, plugin } = req.params;
  if (!isLayoutId(device) || isProfileDevice(device) || !isLayoutId(plugin)) return res.status(400).json({ error: 'Invalid device or plugin ID.' });
  const saving = req.method === 'PUT';
  if (saving && !req.is('application/json')) return res.status(415).json({ error: 'Use JSON to save a Home layout.' });
  const input = req.body;
  if (saving) {
    if (!isLayoutObject(input) || Object.keys(input).some(key => !['device_class', 'items', 'settings', 'version'].includes(key)) ||
        (input.version != null && (typeof input.version !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.version)))) {
      return res.status(400).json({ error: 'Invalid Home layout request.' });
    }
    const issue = layoutIssue(input, plugin);
    if (issue) return res.status(400).json({ error: issue });
  }

  try {
    const { brainDir } = resolvePluginBrainTargets([req.query.brain ?? req.get('x-total-recall-brain') ?? 'global'], req.auth)[0];
    const vaultRoot = path.join(brainDir, 'memory-vault');
    const target = layoutPath(device, plugin);
    const vfs = new FileSystemVfs(vaultRoot, { createRoot: false });
    const current = await vfs.read(target);
    const version = current?.hash ?? null;
    const previous = current ? matter(current.bytes) : null;
    const data = previous?.data;
    if (current && (data?.type !== layoutType || layoutDocumentIssue(data, target))) {
      throw new Error('Invalid stored Home layout.');
    }
    if (!saving) return res.json({ layout: data ?? null, version });
    if (input.version !== undefined && input.version !== version) {
      return res.status(409).json({ error: 'The Home layout changed. Reload it before saving.' });
    }

    const layout = {
      type: layoutType,
      title: `${plugin} Home layout`,
      description: 'Arrangement of a plugin Home for one device.',
      timestamp: new Date().toISOString(),
      ...data,
      device, plugin, device_class: input.device_class, items: input.items,
      ...(input.settings === undefined ? {} : { settings: input.settings }),
      x_portability: 'tenant_private',
    };
    const keyId = req.auth.key_id;
    await writeVfsDocument(target, layout, previous?.content, {
      vaultRoot, expectedBeforeHash: version,
      principal: {
        id: keyId ? `pat:${keyId}` : 'dashboard-session',
        kind: keyId ? 'agent' : 'human',
        workspaceIds: ['default'],
        capabilities: [`${layoutType}:create@${target}`, `${layoutType}:replace@${target}`],
        authentication: { provider: 'total-recall-auth', assurance: 'verified' },
      },
      intent: 'Save a device Home layout',
    });
    const saved = await vfs.read(target);
    return res.json({ layout: matter(saved.bytes).data, version: saved.hash });
  } catch (error) {
    if (error.result?.error?.code === 'version_conflict') {
      return res.status(409).json({ error: 'The Home layout changed. Reload it before saving.' });
    }
    if ([400, 403, 404, 409, 503].includes(error.status)) return res.status(error.status).json({ error: error.message });
    logger.error('ui-layouts', error.message);
    return res.status(500).json({ error: saving ? 'Could not save the Home layout.' : 'Could not load the Home layout.' });
  }
}

router.get(endpoint, requireAuth, requireScope('config:read'), layoutRequest);
router.put(endpoint, requireAuth, requireScope('config:write'), layoutRequest);

const profileEndpoint = '/api/layout-profiles/:plugin';

async function profileRequest(req,res) {
  res.set('Cache-Control','private, no-store');
  const {plugin}=req.params;
  const saving=req.method==='PUT';
  if(!isLayoutId(plugin))return res.status(400).json({error:'Invalid plugin ID.'});
  if(saving&&!req.is('application/json'))return res.status(415).json({error:'Use JSON to save Home profiles.'});
  try {
    const device=profileDevice(req.auth);
    // Personal display preferences are host-account scoped, not brain access. Do not accept a caller-selected vault.
    if(req.query.brain!==undefined || req.get('x-total-recall-brain')!==undefined) return res.status(400).json({error:'Home profiles do not select a brain.'});
    const brainDir=await fs.realpath(globalBrainDirFor());
    // Separate SSSS vault: personal profiles must not be discoverable in the shared memory vault.
    const vaultRoot=path.join(brainDir,'state','ui-layout-profiles');
    const target=layoutPath(device,plugin);
    const stat=await fs.lstat(vaultRoot).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
    if(stat&&!stat.isDirectory())throw Error('Invalid profile store.');
    if(!stat&&!saving)return res.json(publicProfiles(initialProfiles(),null));
    if(!stat)await fs.mkdir(vaultRoot,{recursive:true,mode:0o700});
    if(await fs.realpath(vaultRoot)!==vaultRoot)throw Error('Invalid profile store path.');
    const vfs=new FileSystemVfs(vaultRoot,{createRoot:false});
    const current=await vfs.read(target);
    const version=current?.hash??null;
    const data=current?matter(current.bytes).data:null;
    const state=data?.settings?.profilesState??initialProfiles();
    if(current&&(data.type!==layoutType||layoutDocumentIssue(data,target)||!data.settings?.profilesState||profileStateIssue(state,plugin)))throw Error('Invalid stored Home profiles.');
    if(!saving)return res.json(publicProfiles(state,version));
    const next=changeProfiles(state,req.body,plugin,version);
    const layout={type:layoutType,title:plugin+' Home profiles',description:'Private account Home profile collection.',
      timestamp:data?.timestamp??new Date().toISOString(),device,plugin,device_class:'desktop',items:[],
      settings:{profilesState:next},x_portability:'tenant_private'};
    await writeVfsDocument(target,layout,'',{
      vaultRoot,expectedBeforeHash:version,
      principal:{id:device,kind:'human',workspaceIds:['default'],
        capabilities:[layoutType+':create@'+target,layoutType+':replace@'+target],
        authentication:{provider:'total-recall-auth',assurance:'verified'}},
      intent:'Update personal Home profiles'
    });
    const saved=await vfs.read(target);
    return res.json(publicProfiles(matter(saved.bytes).data.settings.profilesState,saved.hash));
  }catch(error){
    if(error.result?.error?.code==='version_conflict')return res.status(409).json({error:'The Home layout changed. Reload it before saving.'});
    if([400,403,404,409,503].includes(error.status))return res.status(error.status).json({error:error.message});
    logger.error('ui-layouts',error.message);
    return res.status(500).json({error:saving?'Could not save Home profiles.':'Could not load Home profiles.'});
  }
}
router.get(profileEndpoint,requireAuth,requireScope('config:read'),profileRequest);
router.put(profileEndpoint,requireAuth,requireScope('config:read'),requireScope('home-layout:write'),profileRequest);

export default router;
