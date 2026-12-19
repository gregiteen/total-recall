/** Default runtime foundation and routine agent-development tools. */
export const DEFAULT_PLUGIN_IDS = Object.freeze([
  'auth', 'ssss', 'mesh', 'openwiki', 'composable-cli', 'meta-harness',
  'code-quality', 'security', 'embeddings', 'git', 'automations', 'operator-alerts', 'skill-manager', 'storage',
  'project-manager', 'plugin-manager', 'wifi', 'creative-search', 'decision',
]);

/** Defaults supplied by installed npm packages, keyed by plugin ID. */
export const NPM_DEFAULT_PLUGIN_EXPORTS = Object.freeze({
  'skill-manager': 'tr-plugin-skill-manager/bundled-skills',
});

/** Required defaults that own additional installation payloads. */
export const REQUIRED_INSTALLATION_PLUGIN_IDS = Object.freeze(['ssss']);
