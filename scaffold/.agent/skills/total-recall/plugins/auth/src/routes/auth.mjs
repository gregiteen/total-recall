import express from 'express';
import { createGoogleOAuth } from '../google-oauth.mjs';
import { createPasswordlessAuth } from '../passwordless-auth.mjs';
import { listPasskeys, beginAuthentication, finishAuthentication } from '../webauthn-store.mjs';
import { hostSecretsBrainDir } from '../host-secrets-store.mjs';
import { importHostModule } from '../host-runtime.mjs';
import { createDevicesRouter } from './devices.mjs';

// A host content-brain override must not change where Bearer credentials live.
const servingBrain = process.env.TR_BRAIN && process.env.TR_PACKAGE_ROOT
  ? (await importHostModule('src/core/local-config.mjs')).brainDir
  : undefined;

function sanitizeRelativeRedirect(raw, fallback = '/') {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//')) return fallback;
  return raw;
}

function resolveTrustedMagicBaseUrl(req, config) {
  const configuredUrl = config?.dashboard?.public_url || config?.network?.public_url;
  if (typeof configuredUrl === 'string' && configuredUrl.trim()) {
    try {
      const parsed = new URL(configuredUrl.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch { /* fall through */ }
  }

  const allowedOrigins = new Set(config?.network?.allowed_origins || []);
  const originHeader = req.headers?.origin;
  if (typeof originHeader === 'string' && allowedOrigins.has(originHeader)) {
    return originHeader.replace(/\/+$/, '');
  }

  // Never trust X-Forwarded-Host unless req.secure/trusted proxy boundary matched;
  // only accept clean Host values (hostname[:port]) on direct loopback/mesh requests.
  const rawHost = typeof req.headers?.host === 'string' ? req.headers.host.trim() : '';
  const hasForwardedHost = Boolean(req.headers?.['x-forwarded-host']);
  if (rawHost && !hasForwardedHost && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)) {
    const proto = req.secure === true ? 'https' : 'http';
    return `${proto}://${rawHost}`;
  }

  const fallbackPort = config?.bind?.port || 3000;
  return `http://localhost:${fallbackPort}`;
}

export function createAuthRouter({ auth, logger, BRAIN_DIR, googleOAuth, passwordlessAuth }) {
const { requireAuth, requireScope, authRateLimiter, isLocalRequest, loadSecurityConfig,
  loginHandler, logoutHandler, changePasswordHandler, signSessionToken,
  dashboardAuthState, sessionCookieOptions } = auth;
const google = googleOAuth || createGoogleOAuth({ brainDir: hostSecretsBrainDir() });
const passwordless = passwordlessAuth || createPasswordlessAuth({
  authBrainDir: hostSecretsBrainDir(),
  loadSecurityConfig,
  logger,
});
const browserCookie = 'tr_google_oauth';
const browserCookieOptions = req => ({ httpOnly: true, secure: req.secure === true, sameSite: 'lax', path: '/auth/google', maxAge: 600000 });

const authRouter = express.Router();
authRouter.use('/auth', authRateLimiter());
const deviceBrainDir = BRAIN_DIR === process.env.TR_BRAIN && servingBrain ? servingBrain : BRAIN_DIR;
authRouter.use(createDevicesRouter({ brainDir: deviceBrainDir, auth, logger }));

// ─── Consolidated Auth Routes ──────────────────────────────────────────────────

authRouter.post('/auth/login', loginHandler);
authRouter.post('/auth/logout', logoutHandler);
authRouter.post('/auth/change-password', requireAuth, (req, res) => {
  if (req.auth?.type !== 'dashboard_session') return res.status(403).json({ error: 'A dashboard session is required to change its password' });
  return changePasswordHandler(req, res);
});
authRouter.get('/auth/me', requireAuth, (req, res) => res.json({ authenticated: true, method: req.auth?.method || 'session' }));

authRouter.get('/auth/status', (req, res) => {
  loadSecurityConfig();
  const configured = dashboardAuthState().configured;
  res.json({ configured });
});

/**
 * Discovery endpoint for all active authentication providers.
 */
authRouter.get('/auth/providers', async (req, res) => {
  try {
    const config = loadSecurityConfig();
    const passkeys = listPasskeys(BRAIN_DIR);
    let clientId = null;
    try { clientId = google.config().clientId; } catch { /* disabled until host settings are complete */ }
    const meshEligible = Boolean(auth.isUnproxiedMeshPeer?.(req, config));
    res.json({
      password: { configured: dashboardAuthState().configured },
      passkey: {
        enabled: true,
        has_passkeys: passkeys.length > 0,
        count: passkeys.length,
      },
      google: {
        configured: Boolean(clientId),
        client_id: clientId ? `${clientId.slice(0, 12)}…` : null,
      },
      passwordless: passwordless.status(),
      mesh: {
        eligible: meshEligible,
        paused: meshEligible && req.cookies?.tr_mesh_logged_out === '1',
      },
    });
  } catch (err) {
    logger.warn('auth', `Failed to query auth providers: ${err.message}`);
    res.status(500).json({ error: 'Failed to inspect authentication providers' });
  }
});

/**
 * Resume direct WireGuard/Headscale mesh session after an explicit logout pause.
 */
authRouter.post('/auth/mesh-login', (req, res) => {
  const config = loadSecurityConfig();
  if (!auth.isUnproxiedMeshPeer?.(req, config)) {
    return res.status(403).json({
      error: 'Mesh sign-in requires a direct unproxied WireGuard mesh connection',
    });
  }
  const ttlHours = config.dashboard?.session_ttl_hours || 24;
  const token = signSessionToken({ user: 'admin', auth_type: 'mesh' }, { ttlSeconds: ttlHours * 3600 });
  auth.clearMeshLogoutPause?.(req, res);
  res.cookie('session', token, sessionCookieOptions(req, ttlHours * 60 * 60 * 1000));
  logger?.info?.('auth', 'Direct WireGuard mesh session resumed');
  return res.json({ success: true, user: 'admin', method: 'mesh' });
});

/**
 * Send a 10-minute 6-digit verification code and one-tap magic link over
 * Auth-configured SMTP2GO email or Telnyx SMS.
 */
authRouter.post('/auth/recovery/send', async (req, res) => {
  try {
    const config = loadSecurityConfig();
    const { channel = 'email', destination = '', nextPath = '/' } = req.body || {};
    const baseUrl = resolveTrustedMagicBaseUrl(req, config);
    const result = await passwordless.requestChallenge({
      channel,
      destination,
      baseUrl,
      nextPath,
    });
    return res.json(result);
  } catch (err) {
    logger?.warn?.('auth', `Passwordless challenge send refused: ${err.message}`);
    return res.status(400).json({ error: err.message || 'Unable to send verification code' });
  }
});

/**
 * Verify a 6-digit email/SMS recovery code, optionally update/reset the
 * dashboard password in the same step, and mint a dashboard session cookie.
 */
authRouter.post('/auth/recovery/verify', async (req, res) => {
  try {
    const { challengeId, code, newPassword } = req.body || {};
    const wantsPasswordUpdate = newPassword !== undefined && newPassword !== null && newPassword !== '';
    if (wantsPasswordUpdate) {
      if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 4096) {
        return res.status(400).json({ error: 'Password must be at least 8 characters' });
      }
      if (typeof auth.setDashboardPassword !== 'function') {
        return res.status(501).json({ error: 'Password reset is unavailable on this host' });
      }
    }

    const verified = passwordless.verifyCode({ challengeId, code });
    if (!verified.ok) {
      return res.status(401).json({ error: verified.error || 'Invalid or expired verification code' });
    }

    if (wantsPasswordUpdate) {
      await auth.setDashboardPassword(newPassword);
    }

    const config = loadSecurityConfig();
    const ttlHours = config.dashboard?.session_ttl_hours || 24;
    const token = signSessionToken(
      { user: 'admin', auth_type: 'passwordless', channel: verified.channel },
      { ttlSeconds: ttlHours * 3600 },
    );
    auth.clearMeshLogoutPause?.(req, res);
    res.cookie('session', token, sessionCookieOptions(req, ttlHours * 60 * 60 * 1000));
    logger?.info?.('auth', 'Passwordless code login verified', {
      channel: verified.channel,
      passwordUpdated: wantsPasswordUpdate,
    });
    return res.json({
      success: true,
      user: 'admin',
      method: 'passwordless',
      channel: verified.channel,
      passwordUpdated: wantsPasswordUpdate,
      nextPath: sanitizeRelativeRedirect(verified.nextPath, '/'),
    });
  } catch (err) {
    logger?.warn?.('auth', `Passwordless code verification failed: ${err.message}`);
    return res.status(400).json({ error: err.message || 'Verification failed' });
  }
});

/**
 * Consume a single-use magic link token and establish a dashboard session.
 */
authRouter.get('/auth/magic', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rawToken = typeof req.query.token === 'string' ? req.query.token : '';
  const verified = passwordless.verifyMagicToken(rawToken);
  if (!verified.ok) {
    return res.status(401).json({ error: verified.error || 'Invalid or expired magic link' });
  }

  const config = loadSecurityConfig();
  const ttlHours = config.dashboard?.session_ttl_hours || 24;
  const token = signSessionToken(
    { user: 'admin', auth_type: 'passwordless', channel: verified.channel },
    { ttlSeconds: ttlHours * 3600 },
  );
  auth.clearMeshLogoutPause?.(req, res);
  res.cookie('session', token, sessionCookieOptions(req, ttlHours * 60 * 60 * 1000));
  const nextPath = sanitizeRelativeRedirect(
    typeof req.query.next === 'string' ? req.query.next : verified.nextPath,
    '/',
  );
  if (req.query.format === 'json' || req.headers.accept?.includes('application/json')) {
    return res.json({
      success: true,
      user: 'admin',
      method: 'passwordless',
      channel: verified.channel,
      nextPath,
    });
  }
  return res.redirect(nextPath);
});

/**
 * Generate WebAuthn authentication options for Passkey login.
 */
authRouter.post('/auth/passkey/options', async (req, res) => {
  try {
    const options = await beginAuthentication(BRAIN_DIR, req);
    res.json(options);
  } catch (err) {
    logger.warn('auth', `Passkey login options generation failed: ${err.message}`);
    res.status(400).json({ error: err.message });
  }
});

/**
 * Verify WebAuthn response and issue dashboard session cookie upon success.
 */
authRouter.post('/auth/passkey/verify', async (req, res) => {
  try {
    const body = req.body || {};
    const response = body.response || body;
    if (!response?.id) {
      return res.status(400).json({ error: 'WebAuthn assertion response required' });
    }
    const result = await finishAuthentication(BRAIN_DIR, req, response);
    if (!result?.verified) {
      return res.status(401).json({ error: 'Passkey verification failed' });
    }

    const config = loadSecurityConfig();
    const ttlHours = config.dashboard?.session_ttl_hours || 24;
    const token = signSessionToken(
      { user: 'admin', auth_type: 'passkey', credential_id: result.credentialId },
      { ttlSeconds: ttlHours * 3600 },
    );

    auth.clearMeshLogoutPause?.(req, res);
    res.cookie('session', token, sessionCookieOptions(req, ttlHours * 60 * 60 * 1000));
    logger.info('auth', 'Passkey login successful', { credentialId: result.credentialId });
    res.json({ success: true, user: 'admin', method: 'passkey' });
  } catch (err) {
    logger.warn('auth', `Passkey assertion verification failed: ${err.message}`);
    res.status(401).json({ error: err.message || 'Passkey verification failed' });
  }
});

/** Browser initiation owns state/cookie custody; CLI opens this endpoint. */
authRouter.get('/auth/google', (req, res) => {
  try {
    const attempt = google.begin();
    res.set('Cache-Control', 'no-store');
    res.cookie(browserCookie, attempt.browser, browserCookieOptions(req));
    if (req.query.format === 'json' || req.headers.accept?.includes('application/json')) return res.json({ url: attempt.url, redirectUri: attempt.redirectUri });
    return res.redirect(attempt.url);
  } catch {
    return res.status(400).json({ error: 'Configure Google credentials, a trusted callback URI and an account allowlist through auth' });
  }
});

authRouter.get('/auth/google/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { maxAge, ...clearOptions } = browserCookieOptions(req);
  res.clearCookie(browserCookie, clearOptions);
  try {
    if (req.query.error) return res.status(400).json({ error: 'Google authorization was declined' });
    const user = await google.complete({ code: req.query.code, state: req.query.state, browser: req.cookies?.[browserCookie] });
    const config = loadSecurityConfig();
    const ttlHours = config.dashboard?.session_ttl_hours || 24;
    const token = signSessionToken({ user: user.email, google_sub: user.sub, auth_type: 'google_oauth2', name: user.name, email: user.email }, { ttlSeconds: ttlHours * 3600 });
    auth.clearMeshLogoutPause?.(req, res);
    res.cookie('session', token, sessionCookieOptions(req, ttlHours * 60 * 60 * 1000));
    if (req.query.format === 'json' || req.headers.accept?.includes('application/json')) return res.json({ success: true, user: user.email, method: 'google_oauth2' });
    return res.redirect('/');
  } catch (err) {
    logger.warn('auth', `Google OAuth callback verification failed: ${err.message}`);
    return res.status(401).json({ error: 'Google authentication failed; restart sign-in' });
  }
});

authRouter.get('/auth/google/accounts', requireAuth, requireScope('config:read'), (_req, res) => {
  try { return res.json({ accounts: google.status() }); }
  catch { return res.status(500).json({ error: 'Unable to read connection metadata' }); }
});
authRouter.post('/auth/google/accounts/:id/refresh', requireAuth, requireScope('config:write'), async (req, res) => {
  try { await google.access(req.params.id); return res.json({ accounts: google.status() }); }
  catch { return res.status(409).json({ error: 'Unable to refresh connection; inspect status or reconnect' }); }
});
authRouter.post('/auth/google/accounts/:id/disconnect', requireAuth, requireScope('config:write'), async (req, res) => {
  try { return res.json(await google.disconnect(req.params.id)); }
  catch { return res.status(409).json({ error: 'Unable to revoke connection; no disconnect confirmed' }); }
});

/**
 * First-run: claim an unconfigured brain by setting its dashboard password.
 */
authRouter.post('/auth/setup', async (req, res) => {
  const config = loadSecurityConfig();
  const alreadyConfigured = dashboardAuthState().configured;
  if (alreadyConfigured) {
    return res.status(400).json({ error: 'Dashboard password is already configured' });
  }
  if (!isLocalRequest(req)) {
    logger.warn(
      'auth',
      `Refused remote first-run setup from ${req.ip || req.socket?.remoteAddress || 'unknown'} `
      + '— an unconfigured brain may only be claimed from the machine it runs on.',
    );
    return res.status(403).json({
      error:
        'First-run setup must come from the machine running this brain. '
        + 'On a headless host, set the password with the CLI instead: '
        + 'npx total-recall reset-password',
    });
  }
  const origin = req.headers.origin;
  if (origin || req.headers['sec-fetch-site'] === 'cross-site') {
    let allowed = false;
    try {
      const url = new URL(origin);
      const loopbackSet = new Set(['localhost', '[::1]', [127, 0, 0, 1].join('.')]);
      allowed = ['http:', 'https:'].includes(url.protocol) &&
        (loopbackSet.has(url.hostname) || (config.network?.allowed_origins || []).includes(origin));
    } catch { /* absent, opaque or malformed browser origin */ }
    if (!allowed) return res.status(403).json({ error: 'First-run setup requires a trusted browser origin' });
  }
  return changePasswordHandler(req, res);
});

return authRouter;
}
