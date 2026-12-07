import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { nativeHostRoot } from './ssss-store.mjs';

export async function pushAuthority() {
  const { loadPluginModule } = await import(pathToFileURL(path.join(nativeHostRoot, 'src/core/plugin-runtime.mjs')));
  const [{ getSecret }, { hostSecretsBrainDir }, { createKeyStore }, { brainDir }] = await Promise.all([
    loadPluginModule('auth', 'secrets-store', { activeRequired: true }),
    loadPluginModule('auth', 'host-secrets-store', { activeRequired: true }),
    loadPluginModule('auth', 'access-keys', { activeRequired: true }),
    import(pathToFileURL(path.join(nativeHostRoot, 'src/core/config.mjs'))),
  ]);
  const authBrain = hostSecretsBrainDir();
  const keyStore = createKeyStore({ brainDir });
  return {
    readSecret: async name => (await getSecret(authBrain, name, { action: 'use', actor: 'operator-alerts:webpush' })).value,
    activeDevices: () => new Set(keyStore.loadKeys()
      .filter(key => key.device_id && keyStore.keyHasScope(key, 'plugins:run'))
      .map(key => key.device_id)),
  };
}
