import { PushRequestError, isDeviceId, pushSettings, pushSubscriptionStore } from './push-subscriptions.mjs';

export const PUSH_PATH = '/api/operator-alerts/push';

export function mountPushRoutes(router, { requireAuth, requireScope, keys, config, store = pushSubscriptionStore() }) {
  function route(action) {
    return (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        // Only the Auth middleware may bind a credential to a device.
        const deviceId = req.auth?.device_id;
        if (!isDeviceId(deviceId)) throw new PushRequestError(403, 'A paired device credential is required.');
        if (Object.keys(req.query ?? {}).length) throw new PushRequestError(400, 'Unexpected Web Push arguments.');
        const [status, result] = action(req, deviceId);
        return res.status(status).json({ ok: true, ...result });
      } catch (error) {
        if (error instanceof PushRequestError) return res.status(error.status).json({ ok: false, error: error.message });
        return res.status(503).json({ ok: false, error: 'Web Push state is unavailable.' });
      }
    };
  }
  const scope = requireScope('plugins:run');
  function publicKey() {
    if (!keys) throw new PushRequestError(503, 'Web Push credentials are missing or invalid.');
    return keys.publicKey;
  }
  router.get(`${PUSH_PATH}/key`, requireAuth, scope, route((_req, device_id) => {
    pushSettings(config());
    return [200, { device_id, public_key: publicKey() }];
  }));
  router.post(`${PUSH_PATH}/subscriptions`, requireAuth, scope, route((req, deviceId) => {
    if (!req.is('application/json')) throw new PushRequestError(415, 'Send a JSON subscription.');
    return [201, store.register(deviceId, req.body, pushSettings(config()).origins, publicKey())];
  }));
  router.delete(`${PUSH_PATH}/subscriptions/:id`, requireAuth, scope, route((req, deviceId) => [
    200, store.remove(deviceId, req.params.id),
  ]));
  return router;
}
