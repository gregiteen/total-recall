/** Host-side event signing configuration. Auth owns all private key custody. */
import crypto from 'node:crypto';
import { loadPluginModule } from './plugin-runtime.mjs';

const authResolved = new WeakMap();

export function isAuthResolvedSsssSigning(signing, policy) {
  const resolved = signing && authResolved.get(signing);
  return !!resolved && resolved.ref === policy.ref && resolved.pin === policy.pin;
}

export function ssssEventSigningPolicy(env = process.env) {
  const mode = env.TR_SSSS_PQ_MODE;
  const ref = env.TR_SSSS_PQ_KEY_REF;
  const pin = env.TR_SSSS_PQ_PUBLIC_KEY_SHA256;
  if (mode === undefined && ref === undefined && pin === undefined) return null;
  if (mode !== 'required' || typeof ref !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ref) ||
      typeof pin !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(pin)) {
    throw new Error('Invalid SSSS post-quantum signing configuration');
  }
  return { ref, pin };
}

/** Only non-secret references and public key pins may enter host configuration. */
export async function resolveSsssEventSigning(policy, { load = loadPluginModule, pqSupported = false } = {}) {
  if (policy === null) return undefined;
  if (!pqSupported) throw new Error('Installed SSSS package does not support strict post-quantum signing');
  try {
    const { hostSecretsBrainDir } = await load('auth', 'host-secrets-store', { activeRequired: true });
    const { getSecret } = await load('auth', 'secrets-store', { activeRequired: true });
    const result = await getSecret(hostSecretsBrainDir(), policy.ref, {
      requireReady: true, action: 'ssss-event-sign', actor: 'ssss-kernel-bridge',
    });
    if (!result?.found || typeof result.value !== 'string') throw new Error();
    const privateKey = crypto.createPrivateKey(result.value);
    if (privateKey.asymmetricKeyType !== 'ml-dsa-87') throw new Error();
    const publicDer = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
    const pin = 'sha256:' + crypto.createHash('sha256').update(publicDer).digest('hex');
    if (pin !== policy.pin) throw new Error();
    const signing = Object.freeze({ keyId: pin, privateKey });
    authResolved.set(signing, { ref: policy.ref, pin });
    return signing;
  } catch {
    // Do not surface plugin errors that might contain private key material.
    throw new Error('SSSS post-quantum signing key unavailable or does not match trusted pin');
  }
}

/** Unsupported direct writers must not silently downgrade a required host policy. */
export function assertLegacySsssWriter(surface) {
  if (ssssEventSigningPolicy()) throw new Error(`SSSS strict post-quantum signing is not yet supported by ${surface}`);
}
