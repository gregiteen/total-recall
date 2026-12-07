import { randomUUID } from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import { createKeyStore } from '../access-keys.mjs';
import { createDeviceStore, createPairingCodes, pairingDevice } from '../devices.mjs';

export function createDevicesRouter({ brainDir, auth, logger }) {
  const { requireAuth, requireScope } = auth;
  const keys = createKeyStore({ brainDir });
  const devices = createDeviceStore(brainDir);
  const pairing = createPairingCodes(brainDir);
  const router = express.Router();

  const claimLimit = rateLimit({
    windowMs: 60_000,
    limit: 10,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'Too many pairing claims' },
  });
  const actualCredential = (req, res, next) => req.auth?.local
    ? res.status(401).json({ error: 'Sign in to manage devices' })
    : next();
  const dashboardSession = (req, res, next) => req.auth?.type === 'dashboard_session' && !req.auth.local
    ? next()
    : res.status(403).json({ error: 'A dashboard session is required' });
  const fail = (res, action) => {
    logger.error('auth', 'Device operation failed', { action });
    return res.status(503).json({ error: 'Device operation could not be completed' });
  };

  router.post('/api/devices/pair/start', requireAuth, requireScope('keys:write'), dashboardSession, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const attempt = pairing.start(req.auth.profile_principal);
      if (!attempt) return res.status(429).json({ error: 'Too many active pairing codes' });
      return res.json(attempt);
    } catch {
      return fail(res, 'pair-start');
    }
  });

  router.post('/api/devices/pair/claim', claimLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const label = pairingDevice(req.body?.device);
    if (!label) return res.status(400).json({ error: 'A valid device name, kind and platform are required' });
    try {
      const consumed = pairing.consume(req.body?.code);
      if (!consumed) return res.status(401).json({ error: 'Invalid or unavailable pairing code' });
      const id = 'device-' + randomUUID();
      const key = keys.issueDeviceKey(label.name, id, { profileBound: Boolean(consumed.profilePrincipal) });
      try {
        await devices.create(id, label, key.id, key.created_at, consumed.profilePrincipal);
      } catch {
        // The claim stays consumed. A failed enrollment must never disclose its token.
        keys.revokeKey(key.id);
        return fail(res, 'pair-enroll');
      }
      return res.status(201).json({ device_id: id, key: key.token, scopes: key.scopes });
    } catch {
      return fail(res, 'pair-claim');
    }
  });

  router.get('/api/devices', requireAuth, actualCredential, requireScope('devices:read'), async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const records = await devices.list();
      const deviceKeys = new Map(keys.loadKeys().map(key => [key.id, key]));
      return res.json({ devices: records.map(device => {
        const key = deviceKeys.get(device.key_id);
        const active = device.status === 'active' && key?.device_id === device.id && keys.keyHasScope(key);
        return {
          ...device,
          status: active ? 'active' : 'revoked',
          last_seen: key?.last_used_at > device.last_seen ? key.last_used_at : device.last_seen,
          config_write: active && keys.keyHasScope(key, 'config:write'),
        };
      }) });
    } catch {
      return fail(res, 'list');
    }
  });

  router.patch('/api/devices/:id', requireAuth, requireScope('devices:write'), dashboardSession, async (req, res) => {
    const enabled = req.body?.config_write;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'config_write must be a boolean' });
    try {
      const record = await devices.read(req.params.id);
      if (!record) return res.status(404).json({ error: 'Device not found' });
      const { device } = record;
      const key = device.status === 'active' && keys.setDeviceConfigWrite(device.key_id, device.id, enabled);
      if (!key) return res.status(409).json({ error: 'Device has no active key' });
      return res.json({ id: device.id, config_write: enabled, scopes: key.scopes });
    } catch {
      return fail(res, 'set-config-write');
    }
  });

  router.delete('/api/devices/:id', requireAuth, actualCredential, requireScope('devices:write'), async (req, res) => {
    try {
      const record = await devices.read(req.params.id);
      if (!record) return res.status(404).json({ error: 'Device not found' });
      const { device } = record;
      const key = keys.loadKeys().find(key => key.id === device.key_id);
      if (key && key.device_id !== device.id) throw new Error('Device key identity mismatch');
      if (key) keys.revokeKey(key.id);
      await devices.markRevoked(device.id, device.key_id);
      return res.json({ id: device.id, revoked: true });
    } catch {
      return fail(res, 'revoke');
    }
  });

  return router;
}
