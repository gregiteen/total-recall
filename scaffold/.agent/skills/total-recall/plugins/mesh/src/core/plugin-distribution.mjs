import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/core/plugin-distribution.mjs');
export const listInstalledPlugins = (...args) => hostModule.listInstalledPlugins(...args);
export const listSharedPlugins = (...args) => hostModule.listSharedPlugins(...args);
export const packSharedPlugin = (...args) => hostModule.packSharedPlugin(...args);
export const packPublicPlugin = (...args) => hostModule.packPublicPlugin(...args);
