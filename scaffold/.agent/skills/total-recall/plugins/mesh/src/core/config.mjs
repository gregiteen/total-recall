import { importHostModule } from '../host-runtime.mjs';

// Keep the host namespace live until a caller actually needs a setting. In a
// circular ESM startup import, reading namespace bindings here can hit the
// temporal dead zone before Total Recall finishes initializing its config.
const hostModule = await importHostModule('src/core/config.mjs');
const runtimeKeys = new Set(['brainDir', 'globalBrainDir', 'port']);

const runtimeConfig = new Proxy(Object.create(null), {
  get(_target, key) {
    return typeof key === 'string' && runtimeKeys.has(key) ? hostModule[key] : undefined;
  },
  has(_target, key) {
    return runtimeKeys.has(key);
  },
  ownKeys() {
    return [...runtimeKeys];
  },
  getOwnPropertyDescriptor(_target, key) {
    return runtimeKeys.has(key) ? { enumerable: true, configurable: true } : undefined;
  },
});

export default runtimeConfig;
