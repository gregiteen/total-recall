import { createECDH, createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PluginStateStore } from './ssss-store.mjs';

export class PushRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const isDeviceId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
export const isSubscriptionId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);

export function decodePushKey(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length !== Math.ceil(length * 4 / 3)) {
    throw new Error('Invalid key encoding');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== length || decoded.toString('base64url') !== value) throw new Error('Invalid key encoding');
  return decoded;
}

function httpsUrl(value) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('Invalid HTTPS URL');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid HTTPS URL');
  return url;
}

export function pushSettings(config) {
  const { endpoint_origins: origins, navigate } = config ?? {};
  if (!Array.isArray(origins) || !origins.length) throw new PushRequestError(503, 'Web Push requires approved push origins.');
  try {
    for (const origin of origins) {
      const url = httpsUrl(origin);
      if (url.origin !== origin || url.port || isIP(url.hostname.replace(/^\[|\]$/g, '')) ||
          !url.hostname.includes('.') || url.hostname.endsWith('.localhost')) throw new Error('Invalid push origin');
    }
    return { origins: new Set(origins), navigate: httpsUrl(navigate).href };
  } catch {
    throw new PushRequestError(503, 'Web Push requires valid HTTPS origins and a notification destination.');
  }
}

export function approvedEndpoint(endpoint, origins) {
  const url = httpsUrl(endpoint);
  if (!origins.has(url.origin)) throw new Error('Unapproved push origin');
  return url.href;
}

function parseSubscription(input, origins) {
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !['endpoint', 'expirationTime', 'keys'].includes(key)) ||
        Object.keys(input.keys).some(key => !['p256dh', 'auth'].includes(key))) throw new Error('Invalid subscription');
    const endpoint = approvedEndpoint(input.endpoint, origins);
    const { p256dh, auth } = input.keys;
    const curve = createECDH('prime256v1');
    curve.generateKeys();
    curve.computeSecret(decodePushKey(p256dh, 65));
    decodePushKey(auth, 16);
    const expirationTime = input.expirationTime ?? null;
    if (expirationTime !== null && (!Number.isSafeInteger(expirationTime) || expirationTime <= Date.now())) throw new Error('Invalid expiration');
    return { endpoint, expirationTime, keys: { p256dh, auth } };
  } catch {
    throw new PushRequestError(400, 'Invalid Web Push subscription.');
  }
}

export function pushSubscriptionStore(home = process.env.TR_NOTIFY_HOME || path.join(os.homedir(), '.total-recall', 'notifications')) {
  const open = () => new PluginStateStore(path.join(home, 'web-push-subscriptions.json'), 'operator-alerts');
  function update(change) {
    for (let attempt = 0; ; attempt++) {
      const store = open();
      const rows = store.read([]);
      const { result, changed } = change(rows);
      if (!changed) return result;
      try {
        store.write(rows);
        return result;
      } catch (error) {
        if (attempt === 4 || !error.message.includes('version conflict')) throw error;
      }
    }
  }

  return {
    list: () => open().read([]),
    register(device_id, input, origins, applicationKey) {
      if (!isDeviceId(device_id)) throw new PushRequestError(403, 'A paired device credential is required.');
      const subscription = parseSubscription(input, origins);
      const id = createHash('sha256').update(subscription.endpoint).digest('hex');
      return update(rows => {
        const index = rows.findIndex(row => row.id === id);
        const existing = rows[index];
        if (existing && existing.device_id !== device_id) throw new PushRequestError(409, 'This subscription cannot be registered by this device.');
        const result = { id, device_id };
        // Each registration renews the enrollment, including a retry while a send is in flight.
        const row = { ...result, revision: randomUUID(), applicationKey, ...subscription };
        if (existing) rows[index] = row;
        else rows.push(row);
        return { result, changed: true };
      });
    },
    remove(device_id, id) {
      if (!isDeviceId(device_id)) throw new PushRequestError(403, 'A paired device credential is required.');
      if (!isSubscriptionId(id)) throw new PushRequestError(404, 'Subscription not found.');
      return update(rows => {
        const index = rows.findIndex(row => row.id === id && row.device_id === device_id);
        if (index < 0) throw new PushRequestError(404, 'Subscription not found.');
        rows.splice(index, 1);
        return { result: { id, device_id, removed: true }, changed: true };
      });
    },
    removeGone(attempted) {
      const revisions = new Map(attempted.map(row => [row.id, row.revision]));
      if (!revisions.size) return 0;
      return update(rows => {
        const before = rows.length;
        for (let i = rows.length - 1; i >= 0; i--) {
          if (revisions.has(rows[i].id) && revisions.get(rows[i].id) === rows[i].revision) rows.splice(i, 1);
        }
        const removed = before - rows.length;
        return { result: removed, changed: removed > 0 };
      });
    },
  };
}
