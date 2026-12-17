import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runInSandbox } from '../../core/sandbox.mjs';
import {
  requireAuth,
  requireScope,
  sandboxRateLimiter,
  requireSandboxEnabled,
} from '../auth.mjs';
import { logger } from '../../core/logger.mjs';

function badRequest(res, msg) {
  return res.status(400).json({ error: msg });
}

function serverError(res, err) {
  logger.error('sandbox', 'Internal server error', { error: err.message, stack: err.stack });
  return res.status(500).json({ error: 'Internal server error' });
}

export const sandboxRouter = express.Router();

// ─── Sandbox ──────────────────────────────────────────────────────────────────

/**
 * POST /api/sandbox
 * Body: { code }
 */
// Sandbox is rate-limited *before* requireAuth on purpose — limiter keys on
// the authenticated principal when present, so it's IP-bucketed for
// pre-auth misuse and key-bucketed once a PAT is attached.
const MAX_SANDBOX_CODE_BYTES = 256 * 1024;

sandboxRouter.post('/api/sandbox', sandboxRateLimiter(), requireAuth, requireScope('sandbox:run'), requireSandboxEnabled, async (req, res) => {
  let runDir = null;
  try {
    const { code } = req.body || {};
    if (typeof code !== 'string' || !code.trim()) return badRequest(res, 'code is required');
    if (Buffer.byteLength(code, 'utf8') > MAX_SANDBOX_CODE_BYTES) {
      return res.status(413).json({ error: `code exceeds maximum size of ${MAX_SANDBOX_CODE_BYTES} bytes (256 KiB)` });
    }

    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-sandbox-'));
    fs.chmodSync(runDir, 0o700);
    const script = path.join(runDir, 'script.mjs');
    fs.writeFileSync(script, code, { encoding: 'utf8', mode: 0o600, flag: 'wx' });

    const result = await runInSandbox(script, 15000);

    res.json({
      success: result.success,
      exit_code: result.code,
      output: result.output,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (err) {
    serverError(res, err);
  } finally {
    if (runDir) {
      try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {}
    }
  }
});
