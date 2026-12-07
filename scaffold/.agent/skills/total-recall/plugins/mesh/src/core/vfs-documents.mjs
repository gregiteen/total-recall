import { importHostModule } from '../host-runtime.mjs';
const hostModule = await importHostModule('src/core/vfs-documents.mjs');
export const defaultVaultRoot = (...args) => hostModule.defaultVaultRoot(...args);
export const listVfsDocuments = (...args) => hostModule.listVfsDocuments(...args);
export const listVfsDocumentsUnder = (...args) => hostModule.listVfsDocumentsUnder(...args);
export const findVfsDocument = (...args) => hostModule.findVfsDocument(...args);
export const findVfsDocumentByType = (...args) => hostModule.findVfsDocumentByType(...args);
export const findVfsDocumentByPath = (...args) => hostModule.findVfsDocumentByPath(...args);
