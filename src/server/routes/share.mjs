/**
 * /api/share routes
 *
 * POST /api/share — Universal share-to-brain endpoint.
 * Accepts content from Chrome extension, CLI, or any external client
 * and saves it as memory.
 */

import express from 'express';
import crypto from 'node:crypto';
import { createMemoryNode } from '../../core/vault.mjs';
import { writeNodeValidatedAsync } from '../../core/validated-write.mjs';
import { invalidate } from '../../core/vault-cache.mjs';
import { requireAuth, requireScope } from '../auth.mjs';
import {
  badRequest,
  serverError,
  resolveVaultFromQuery,
} from './_shared.mjs';

const router = express.Router();

/**
 * POST /api/share
 * Body: { url, title, excerpt, source, action, brainId, tags }
 */
router.post('/api/share', requireAuth, requireScope('memory:write'), async (req, res) => {
  try {
    const { url, title, excerpt, source, action: rawAction, tags } = req.body || {};

    // Validate: at least a URL or excerpt is required
    if (!url && !excerpt) {
      return badRequest(res, 'At least one of url or excerpt is required');
    }

    if (rawAction === 'research') {
      return res.status(410).json({ error: 'The Research Queue is retired. Use OpenWiki, cached official docs, or web search.' });
    }
    if (rawAction && rawAction !== 'auto' && rawAction !== 'remember') {
      return badRequest(res, 'Expected action auto or remember');
    }

    const category = excerpt && excerpt.length >= 500 ? 'concepts' : 'facts';
    const vaultDir = resolveVaultFromQuery(req);
    const slugBase = category || 'facts';
    const slug = `${slugBase}-${crypto.randomBytes(4).toString('hex')}`;
    const nodeTitle = title || (excerpt ? excerpt.slice(0, 80) : url || 'Untitled share');

    const node = createMemoryNode({
      slug,
      title: nodeTitle,
      category: category || 'facts',
      content: excerpt || url || '',
    });

    // Override source type from request
    node.source.type = source || 'api';

    // Set tags if provided
    if (tags) {
      node.tags = Array.isArray(tags) ? tags : String(tags).split(',').map(t => t.trim());
    }

    // Add URL as citation if provided
    if (url) {
      node.x_citations = [{
        url,
        title: title || url,
        source: 'share-to-brain',
        published: node.created,
        relevance: 1.0,
        accessed: node.created,
      }];
    }

    const vaultResult = await writeNodeValidatedAsync(node, vaultDir);
    if (!vaultResult.success) {
      return res.status(422).json({
        error: 'Validation failed',
        validation: vaultResult.validation,
      });
    }
    // Invalidate only the vault we wrote to (avoid thrashing other brain caches)
    invalidate(vaultDir);

    // Mark extension as connected when share comes from the extension
    if (source && source.includes('extension')) {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const configDir = path.join(vaultDir, '..', 'config');
      const markerPath = path.join(configDir, '.extension-connected');
      if (!fs.existsSync(markerPath)) {
        try { fs.mkdirSync(configDir, { recursive: true }); } catch { /* ok */ }
        fs.writeFileSync(markerPath, new Date().toISOString());
      }
    }

    return res.status(201).json({
      action_taken: 'remember',
      id: node.slug,
      slug: `${category || 'facts'}/${node.slug}.md`,
      message: `Saved as ${category || 'facts'}: ${category || 'facts'}/${node.slug}.md`,
    });
  } catch (err) {
    serverError(res, err);
  }
});

export { router as shareRouter };
