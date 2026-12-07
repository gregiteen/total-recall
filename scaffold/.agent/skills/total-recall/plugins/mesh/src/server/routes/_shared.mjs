import { importHostModule } from '../../host-runtime.mjs';
const hostModule = await importHostModule('src/server/routes/_shared.mjs');
export const getBrainDir = () => hostModule.BRAIN_DIR;
export const serverError = (...args) => hostModule.serverError(...args);
