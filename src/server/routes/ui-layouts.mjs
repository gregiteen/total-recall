import path from 'node:path';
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
  if (!isLayoutId(device) || !isLayoutId(plugin)) return res.status(400).json({ error: 'Invalid device or plugin ID.' });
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

export default router;
