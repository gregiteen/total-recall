import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/server/auth.mjs');
export function requireAuth(...args) {
  return hostModule.requireAuth(...args);
}

export function requireScope(scope) {
  return (...args) => hostModule.requireScope(scope)(...args);
}
