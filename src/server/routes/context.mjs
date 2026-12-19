import { Router } from 'express';
import { requireAuth, requireScope } from '../auth.mjs';
import path from 'node:path';
import { getNodes } from '../../core/vault-cache.mjs';
import { mergeGlobalRuleNodes, legacyRuleContributions } from '../../core/surface.mjs';
import { brainDir as globalBrainDir } from '../../core/config.mjs';
import { surfaceInputsHash } from '../../core/command-surface.mjs';
import { changedTaskSkills, resolveTaskSkills, taskSkillBindings, withStartupSkill } from '../../core/task-skills.mjs';
import {
  serverError,
  badRequest,
  resolveVaultFromQuery,
  pathsForVault,
} from './_shared.mjs';

const router = Router();

router.post('/api/context', requireAuth, requireScope('memory:read'), async (req, res) => {
  try {
    const { compileContext, capsuleResponse } = await import('../../core/context-compiler.mjs');
    const { query, budget, momentum_slugs, actions, include_knowledge, debug } = req.body || {};
    if (include_knowledge !== undefined && typeof include_knowledge !== 'boolean') return badRequest(res, 'include_knowledge must be boolean');
    if (debug !== undefined && typeof debug !== 'boolean') return badRequest(res, 'debug must be boolean');
    if (query !== undefined && typeof query !== 'string') return badRequest(res, 'query must be a string');
    if (actions !== undefined && (!Array.isArray(actions) || actions.some(action => typeof action !== 'string'))) return badRequest(res, 'actions must be an array of strings');
    const vaultDir = resolveVaultFromQuery(req, { strict: true });
    const { derivedDir, skillsDir } = pathsForVault(vaultDir);
    const globalVault = path.join(globalBrainDir, 'memory-vault');
    const nodes = path.resolve(vaultDir) === path.resolve(globalVault) ? getNodes(vaultDir).map(n => ({ ...n, _layer: 'global' })) :
      mergeGlobalRuleNodes(getNodes(vaultDir), getNodes(globalVault));
    const projectRoot = path.dirname(path.dirname(skillsDir));
    const skillSelection = await withStartupSkill(await resolveTaskSkills({ query: query || '', actions: actions || [], projectRoot }), projectRoot);
    const result = await compileContext({
      query: query || '',
      vaultDir,
      derivedDir,
      budget: budget || {},
      consumer: 'api',
      momentumSlugs: momentum_slugs || [],
      actions: actions || [],
      includeKnowledge: include_knowledge !== false,
      indexScopes: path.resolve(vaultDir) === path.resolve(globalVault)
        ? [{ layer: 'global', derivedDir }]
        : [{ layer: 'project', derivedDir }, { layer: 'global', derivedDir: path.join(globalBrainDir, 'memory-derived') }],
      nodes,
      projectRoot,
      skillSelection,
      contributions: legacyRuleContributions(skillsDir),
      versionInputs: surfaceInputsHash({ skillsDir }),
    });
    if (changedTaskSkills(taskSkillBindings(skillSelection.skills)).length) return res.status(409).json({ error: 'A selected skill changed while building the capsule' });
    res.json(capsuleResponse(result, { total: budget?.total ?? 4000, debug: debug === true }));
  } catch (err) {
    serverError(res, err);
  }
});

export default router;
