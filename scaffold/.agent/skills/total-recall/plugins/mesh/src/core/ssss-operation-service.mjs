import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/core/ssss-operation-service.mjs');
export const appendVfsEvent = (...args) => hostModule.appendVfsEvent(...args);
export const listVfsEvents = (...args) => hostModule.listVfsEvents(...args);
