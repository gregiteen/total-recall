import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import path from 'node:path';

const runInSandboxMock = vi.fn();

vi.mock('../../core/sandbox.mjs', () => ({
  runInSandbox: (...args) => runInSandboxMock(...args),
}));

vi.mock('../auth.mjs', () => ({
  requireAuth: (_req, _res, next) => next(),
  requireScope: () => (_req, _res, next) => next(),
  sandboxRateLimiter: () => (_req, _res, next) => next(),
  requireSandboxEnabled: (_req, _res, next) => next(),
}));

vi.mock('../../core/logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { sandboxRouter } = await import('./sandbox.mjs');

function makeApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(sandboxRouter);
  return app;
}

describe('POST /api/sandbox route hardening (A-SEC-01/02)', () => {
  beforeEach(() => {
    runInSandboxMock.mockReset();
  });

  it('rejects missing or empty code with 400', async () => {
    const app = makeApp();
    const res1 = await request(app).post('/api/sandbox').send({});
    expect(res1.status).toBe(400);
    expect(res1.body.error).toMatch(/code is required/i);

    const res2 = await request(app).post('/api/sandbox').send({ code: '   ' });
    expect(res2.status).toBe(400);
    expect(runInSandboxMock).not.toHaveBeenCalled();
  });

  it('rejects code larger than 256 KiB with 413 without executing sandbox', async () => {
    const app = makeApp();
    const huge = 'a'.repeat(256 * 1024 + 1);
    const res = await request(app).post('/api/sandbox').send({ code: huge });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatch(/256 KiB/);
    expect(runInSandboxMock).not.toHaveBeenCalled();
  });

  it('creates an unpredictable 0o700 temp dir with 0o600 script.mjs and cleans it up in finally', async () => {
    let observedScriptPath = null;
    let observedDirMode = null;
    let observedFileMode = null;

    runInSandboxMock.mockImplementation(async (scriptPath) => {
      observedScriptPath = scriptPath;
      observedDirMode = fs.statSync(path.dirname(scriptPath)).mode & 0o777;
      observedFileMode = fs.statSync(scriptPath).mode & 0o777;
      return { ok: true, success: true, code: 0, output: 'sandbox-ok' };
    });

    const app = makeApp();
    const res = await request(app).post('/api/sandbox').send({ code: 'console.log("sandbox-ok");' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, exit_code: 0, output: 'sandbox-ok' });

    expect(observedScriptPath).toBeTruthy();
    expect(path.basename(observedScriptPath)).toBe('script.mjs');
    expect(path.basename(path.dirname(observedScriptPath))).toMatch(/^tr-sandbox-/);
    expect(observedScriptPath).not.toContain('rest-');
    expect(observedDirMode).toBe(0o700);
    expect(observedFileMode).toBe(0o600);
    // Temp directory must be removed recursively in finally
    expect(fs.existsSync(path.dirname(observedScriptPath))).toBe(false);
  });

  it('removes the temp directory even when runInSandbox throws', async () => {
    let observedDir = null;
    runInSandboxMock.mockImplementation(async (scriptPath) => {
      observedDir = path.dirname(scriptPath);
      throw new Error('simulated runner crash');
    });

    const app = makeApp();
    const res = await request(app).post('/api/sandbox').send({ code: 'console.log(1);' });
    expect(res.status).toBe(500);
    expect(observedDir).toBeTruthy();
    expect(fs.existsSync(observedDir)).toBe(false);
  });

  it('propagates fail-closed sandbox_unavailable reason', async () => {
    runInSandboxMock.mockResolvedValue({
      ok: false,
      success: false,
      code: 126,
      exitCode: 126,
      signal: null,
      output: 'Sandbox unavailable',
      stderr: 'Sandbox unavailable',
      reason: 'sandbox_unavailable',
    });

    const app = makeApp();
    const res = await request(app).post('/api/sandbox').send({ code: 'console.log(1);' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: false,
      exit_code: 126,
      output: 'Sandbox unavailable',
      reason: 'sandbox_unavailable',
    });
  });
});
