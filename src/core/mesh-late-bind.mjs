// Compatibility bindings only; implementation is owned by the installed plugin.
// The owner imports the host configuration. Finish initializing it before loading the owner.
import './config.mjs';
import { loadPluginModule, unavailablePluginOperation } from './plugin-runtime.mjs';
const owner = await loadPluginModule('mesh', 'mesh-late-bind');
export const startMeshBindWatch = owner.startMeshBindWatch;
