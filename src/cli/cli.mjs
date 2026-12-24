import path from 'node:path';
import { resolveBrainDir } from './agent-dir.mjs';
import { printCliLibrary } from '../core/cli-library.mjs';
import { buildCliSemanticIndex, loadCliSemanticIndex } from '../core/cli-semantic-index.mjs';
import { queryCliLanguage } from '../core/cli-language.mjs';
import { buildPluginCatalogWithProviders } from '../core/plugin-catalog.mjs';
import { harvestAllCliVerbs } from '../core/cli-semantic-index.mjs';

export default async function run(args = []) {
  const json = args.includes('--json');
  const [verb, ...rest] = args;
  if (!verb || verb === '--help' || verb === '-h' || verb === 'library') {
    return printCliLibrary({ json });
  }
  const derivedDir = path.join(resolveBrainDir(), 'memory-derived');
  const emit = result => console.log(JSON.stringify(result, null, json ? 0 : 2));
  if (verb === 'search') {
    const query = rest.filter(arg => arg !== '--json').join(' ').trim();
    if (!query) throw new Error('Usage: total-recall cli search "<task>" [--json]');
    const catalog = await buildPluginCatalogWithProviders(process.cwd());
    const result = await queryCliLanguage(query, {
      semantic: true, derivedDir,
      harvest: options => harvestAllCliVerbs({ ...options, catalog }),
    });
    emit(result);
    return;
  }
  if (verb === 'index') {
    if (rest.some(arg => !['--refresh', '--json'].includes(arg))) throw new Error('Unknown index option');
    if (rest.includes('--refresh')) {
      emit(await buildCliSemanticIndex({ derivedDir, localOnly: true }));
    } else {
      const index = loadCliSemanticIndex(derivedDir);
      emit({ available: Boolean(index), total: index?.total_verbs ?? 0, generated_at: index?.generated_at ?? null, stats: index?.stats ?? null });
    }
    return;
  }
  throw new Error('Unknown CLI discovery command: ' + verb);
}
