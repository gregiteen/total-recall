/**
 * Shared constants and response helpers used by every route module.
 *
 * Extracted from rest.mjs as part of the per-resource router refactor.
 * Keep this file free of route definitions — it should be safe to import
 * from any handler without circular concerns.
 */

import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { agentDir, brainDir, globalBrainDir } from '../../core/config.mjs';
import { resolveSurfaceDir } from '../../cli/agent-dir.mjs';
import { logger } from '../../core/logger.mjs';
import { dashboardBrainDir, readRegisteredProjects, readBrainToggles } from '../../core/brain-registry.mjs';

export { globalBrainDir };
export const AGENT_DIR    = process.env.AGENT_DIR || agentDir;
export const BRAIN_DIR    = process.env.TR_BRAIN || path.join(AGENT_DIR, 'skills', 'total-recall');
export const VAULT_DIR    = path.join(BRAIN_DIR, 'memory-vault');
export const SKILLS_DIR   = path.join(AGENT_DIR, 'skills');
export const DERIVED_DIR  = path.join(BRAIN_DIR, 'memory-derived');
export const SESSIONS_DIR = path.join(BRAIN_DIR, 'sessions');
export const INSTRUCTIONS = path.join(resolveSurfaceDir(), 'INSTRUCTIONS.md');
export const FILES_DIR    = path.join(BRAIN_DIR, 'files');
export const TASKS_DIR    = path.join(BRAIN_DIR, 'scheduler', 'queue');
export const CONFIG_DIR   = path.join(BRAIN_DIR, 'config');

export const ROOT = process.env.TR_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const MODEL_CATALOG_DIR = path.join(ROOT, 'models', 'catalog', 'total-recall');

/**
 * Resolve a brain-specific vault directory from the request.
 *
 * Reads `req.query.brain` (query param) or `req.body?.brainId` (body field).
 * - Missing selection uses the default server vault. Explicit global selection follows the dashboard.
 * - If it starts with `'project:'`, looks up the project brain in the
 *   project-registry.json (same resolution logic as GET /api/brains/:id/nodes).
 * - Falls back to VAULT_DIR if the resolved path doesn't exist.
 *
 * @param {import('express').Request} req
 * @returns {string} Absolute path to the memory-vault directory
 */
function requestedBrainIds(req) {
  const raw = req.query?.brain || req.body?.brainId || req.headers?.['x-total-recall-brain'];
  return raw ? String(raw).split(',').map(s => s.trim()).filter(Boolean) : [];
}

function globalVaultDir() {
  return path.join(dashboardBrainDir(process.env, BRAIN_DIR), 'memory-vault');
}

/** Whether `brain off` switched this project brain off. A toggle file that cannot be read switches nothing off. */
function switchedOff(brainDir) {
  try {
    const toggles = readBrainToggles(dashboardBrainDir(process.env, globalBrainDir));
    return toggles[brainDir] === false || toggles[path.resolve(brainDir)] === false;
  } catch {
    return false;
  }
}

/**
 * Resolve one brain id to `{ vaultDir, brain }`, where `brain` is the label results carry
 * (`global`, the project name, `tenant:<name>`). Returns `{ off: true }` for a project brain
 * switched off with `brain off`, and null for an id that names no available brain.
 */
function resolveBrainId(brainId) {
  if (brainId === 'global') return { vaultDir: globalVaultDir(), brain: 'global' };

  if (brainId.startsWith('project:')) {
    const projectName = brainId.slice('project:'.length);
    try {
      const registry = readRegisteredProjects(dashboardBrainDir(process.env, globalBrainDir));
      const matching = registry.filter(p => p.name === projectName || p.project_id === projectName);
      const project = matching.length === 1 ? matching[0] : null;
      if (project) {
        const projectVaultDir = path.join(project.brainDir, 'memory-vault');
        if (fs.existsSync(projectVaultDir)) {
          if (switchedOff(project.brainDir)) return { off: true };
          return { vaultDir: projectVaultDir, brain: project.name };
        }
      }
    } catch {
      // Registry parse error — fall through to default
    }
  }

  // tenant:<name> → ~/.agent/tenants/<name>/vault (any tenant the user configures)
  if (brainId.startsWith('tenant:')) {
    const tenantName = brainId.slice('tenant:'.length).replace(/[^a-zA-Z0-9._-]/g, '');
    if (tenantName) {
      const tenantVaultDir = path.join(os.homedir(), '.agent', 'tenants', tenantName, 'vault');
      if (fs.existsSync(tenantVaultDir)) return { vaultDir: tenantVaultDir, brain: `tenant:${tenantName}` };
    }
  }
  return null;
}

/** The label for the server's default vault: `global` when it is the dashboard's global brain, else its project name. */
export function brainLabelForVault(vaultDir) {
  if (path.resolve(vaultDir) === path.resolve(globalVaultDir())) return 'global';
  try {
    const project = readRegisteredProjects(dashboardBrainDir(process.env, globalBrainDir))
      .find(p => p.brainDir && path.resolve(p.brainDir, 'memory-vault') === path.resolve(vaultDir));
    if (project?.name) return project.name;
  } catch {
    // An unreadable registry leaves the default label.
  }
  return 'default';
}

/** Resolve one id strictly (throw) or for legacy callers (default vault). */
function resolveOrFallback(brainId, strict) {
  const resolved = resolveBrainId(brainId);
  if (resolved?.off) {
    if (strict) throw Object.assign(new Error('Selected brain is switched off'), { status: 409, code: 'BRAIN_SWITCHED_OFF' });
    return null;
  }
  if (resolved) return resolved;
  if (strict) throw Object.assign(new Error('Selected brain is unavailable'), { status: 404 });
  return null;
}

export function resolveVaultFromQuery(req, { strict = false } = {}) {
  const ids = requestedBrainIds(req);
  if (!ids.length) return VAULT_DIR;
  // Legacy callers retain the default fallback; context/instructions fail closed.
  return resolveOrFallback(ids[ids.length - 1], strict)?.vaultDir || VAULT_DIR;
}

/**
 * Resolve every requested brain to `{ vaultDir, brain }`, in request order, without duplicates.
 * Strict: an unknown brain is 404 and a switched-off brain is 409, for the whole request.
 */
export function resolveBrainsFromQuery(req, { strict = false } = {}) {
  const ids = requestedBrainIds(req);
  if (!ids.length) return [{ vaultDir: VAULT_DIR, brain: brainLabelForVault(VAULT_DIR) }];
  const brains = [];
  for (const id of ids) {
    const resolved = resolveOrFallback(id, strict);
    if (resolved && !brains.some(b => b.vaultDir === resolved.vaultDir)) brains.push(resolved);
  }
  return brains.length ? brains : [{ vaultDir: VAULT_DIR, brain: brainLabelForVault(VAULT_DIR) }];
}

export function resolveAllVaultsFromQuery(req, { strict = false } = {}) {
  return resolveBrainsFromQuery(req, { strict }).map(b => b.vaultDir);
}

/**
 * Derive brain-local paths from a vault directory.
 * vaultDir is always `…/<brain>/memory-vault`.
 * Ensures project brains use their own derived indexes / surfaces, not global.
 *
 * @param {string} vaultDir
 * @returns {{ brainDir: string, derivedDir: string, skillsDir: string, instructionsFile: string, sessionsDir: string, inboxDir: string }}
 */
/**
 * The workspace root that owns a given agent dir, for surface placement.
 *
 * The global brain's agent dir (`~/.agent`) IS its workspace root, but a
 * project's agent dir (`<repo>/.agent`) is not -- the surface belongs one level
 * up, at `<repo>`, where harnesses read `AGENTS.md`/`CLAUDE.md`. Choosing
 * `agentDir` unconditionally buried project surfaces in `<repo>/.agent/`.
 */
function surfaceDirForAgentDir(agentDir) {
  if (path.basename(agentDir) !== '.agent' && path.basename(agentDir) !== '.agents') return agentDir;
  const parent = path.dirname(agentDir);
  // `<home>/.agent` is the global brain; anything else is a project root.
  return parent === os.homedir() ? agentDir : parent;
}

export function pathsForVault(vaultDir) {
  const brainDir = path.dirname(vaultDir);
  // brainDir = …/.agent/skills/total-recall → agentDir = …/.agent
  const skillsParent = path.dirname(brainDir); // …/skills
  const agentDir = path.dirname(skillsParent); // …/.agent
  return {
    brainDir,
    derivedDir: path.join(brainDir, 'memory-derived'),
    skillsDir: path.join(agentDir, 'skills'),
    instructionsFile: path.join(surfaceDirForAgentDir(agentDir), 'INSTRUCTIONS.md'),
    sessionsDir: path.join(brainDir, 'sessions'),
    inboxDir: path.join(brainDir, 'memory-inbox'),
  };
}

export function notFound(res, msg) {
  return res.status(404).json({ error: msg || 'Not found' });
}

export function badRequest(res, msg) {
  return res.status(400).json({ error: msg });
}

export function serverError(res, err) {
  if (err.status === 404) return res.status(404).json({ error: 'Selected brain is unavailable' });
  if (err.code === 'BRAIN_SWITCHED_OFF') return res.status(409).json({ error: 'Selected brain is switched off' });
  logger.error('rest', 'Internal server error', { error: err.message, stack: err.stack });
  return res.status(500).json({ error: 'Internal server error' });
}

/** Strip the internal `body` field from a vault node into `content`. */
export function sanitizeNode(node) {
  if (!node || typeof node !== 'object') return node;
  // Strip internal fields — never expose absolute paths or vault internals over the API
  const {
    body,
    _filePath,
    _filepath,
    _layer,
    ...rest
  } = node;
  return { ...rest, content: body };
}
