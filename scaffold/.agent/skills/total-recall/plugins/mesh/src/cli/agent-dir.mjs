import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/cli/agent-dir.mjs');
export const resolveBrainDir = (...args) => hostModule.resolveBrainDir(...args);
export const parseLayerFlag = (...args) => hostModule.parseLayerFlag(...args);
