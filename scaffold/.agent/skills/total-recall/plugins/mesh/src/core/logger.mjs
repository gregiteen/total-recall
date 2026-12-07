import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/core/logger.mjs');
export const logEvents = (...args) => hostModule.logEvents(...args);
export const logger = new Proxy(Object.create(null), {
  get(_target, method) {
    return (...args) => hostModule.logger[method](...args);
  },
});
export const getLogDir = () => hostModule.LOG_DIR;
export const getLogFile = (...args) => hostModule.getLogFile(...args);
