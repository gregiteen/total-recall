import { readAuthSecret } from './auth-client.mjs';
import { PUSH_PATH } from './push-http.mjs';
import { decodePushKey, isDeviceId, isSubscriptionId } from './push-subscriptions.mjs';

async function readSubscription(input) {
  let data = '';
  for await (const chunk of input) {
    data += chunk;
    if (data.length > 8192) throw new Error('Subscription JSON is too large.');
  }
  try { return JSON.parse(data); }
  catch { throw new Error('Provide a subscription as JSON on stdin.'); }
}

export async function runPushCommand(operation, args, {
  input = process.stdin, readSecret = readAuthSecret, request = fetch,
} = {}) {
  const allowed = new Set(['--server', '--credential', ...(operation === 'push-unsubscribe' ? ['--id'] : [])]);
  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json' || (operation === 'push-subscribe' && arg === '--stdin')) continue;
    const value = args[++i];
    if (!allowed.has(arg) || options.has(arg) || !value || value.startsWith('--')) throw new Error('Invalid Web Push arguments.');
    options.set(arg, value);
  }
  const id = options.get('--id');
  const reference = options.get('--credential');
  if (!reference || !/^[A-Z][A-Z0-9_]*$/.test(reference)) throw new Error('Provide an Auth credential reference with --credential.');
  if (operation === 'push-unsubscribe' && !isSubscriptionId(id)) throw new Error('Provide a valid subscription ID.');
  let origin;
  try {
    const url = new URL(options.get('--server'));
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
        url.pathname !== '/' || url.username || url.password || url.search || url.hash) throw new Error();
    origin = url.origin;
  } catch {
    throw new Error('Provide an HTTPS server origin or a loopback origin with --server.');
  }

  const add = operation === 'push-subscribe';
  const body = add ? JSON.stringify(await readSubscription(input)) : undefined;
  const credential = await readSecret(reference);
  if (!credential) throw new Error('The device credential is unavailable in Auth.');
  const target = operation === 'push-key' ? 'key' : id ? `subscriptions/${id}` : 'subscriptions';
  let res;
  try {
    res = await request(`${origin}${PUSH_PATH}/${target}`, {
      method: add ? 'POST' : id ? 'DELETE' : 'GET',
      headers: { Authorization: `Bearer ${credential}`, ...(add ? { 'Content-Type': 'application/json' } : {}) },
      body, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('The Web Push server is unavailable.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Web Push request refused (HTTP ${res.status}).`);
  }
  try {
    const result = await res.json();
    if (result.ok !== true || !isDeviceId(result.device_id)) throw new Error();
    const reply = { ok: true, device_id: result.device_id };
    if (operation === 'push-key') {
      decodePushKey(result.public_key, 65);
      return { ...reply, public_key: result.public_key };
    }
    if (!isSubscriptionId(result.id) || (id && (result.id !== id || result.removed !== true))) throw new Error();
    return { ...reply, id: result.id, ...(id ? { removed: true } : {}) };
  } catch {
    throw new Error('The Web Push server returned an invalid response.');
  }
}
