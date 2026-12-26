import path from 'node:path';
/** Passive unified CLI discovery. Never imports or executes registered command handlers. */
import { buildPluginCatalogWithProviders } from './plugin-catalog.mjs';
import { harvestAllCliVerbs, formatSubcommandArgs } from './cli-semantic-index.mjs';

/** Merge existing registries into one deduplicated, scope-resolved command list. */
export function commandLibraryRows(catalog, {pluginId} = {}) {
  const rows = new Map();
  const add = row => rows.set(row.command, row);
  if (!pluginId) for (const verb of harvestAllCliVerbs({catalog:{...catalog,capabilities:[]}})) {
    if (verb.category !== 'core') continue;
    add({command:verb.verb,usage:verb.usage,description:verb.description,kind:'core',effect:verb.effect,callable:true,plugin:null});
  }
  for (const plugin of catalog.plugins || []) {
    if (!plugin.valid || !plugin.callable || !plugin.namespace || (pluginId && plugin.id !== pluginId)) continue;
    const row={command:`total-recall ${plugin.namespace}`,description:plugin.description || plugin.name,kind:'plugin',effect:null,callable:plugin.activation?.enabled !== false,plugin:plugin.id};
    add(row);
    const alias=plugin.declaration?.cli?.alias;
    if(typeof alias==='string' && alias) add({...row,command:`total-recall ${alias}`,description:`Alias of total-recall ${plugin.namespace}. ${row.description}`});
  }
  for (const operation of catalog.commands || []) {
    if (pluginId && operation.plugin !== pluginId) continue;
    add({...operation,kind:'plugin',usage:operation.command+formatSubcommandArgs(operation.args)});
  }
  for (const composed of catalog.composedCommands || []) {
    const capability=catalog.capabilities?.find(row=>row.kind==='composed' && row.name===composed.name);
    if (pluginId && capability?.plugin !== pluginId) continue;
    // The dispatcher resolves built-ins and plugin namespaces before composed names.
    if (rows.has(composed.command)) continue;
    add({...composed,kind:'composed',effect:capability?.effect ?? composed.risk ?? null,plugin:capability?.plugin ?? null,callable:capability?.callable !== false});
  }
  return [...rows.values()].sort((a,b)=>a.command.localeCompare(b.command));
}

/** One line per command, without manifest dumps or a separate composed-command lookup. */
export function renderCommandLibrary(rows) {
  return rows.map(row=>{
    const flags=[row.kind,row.scope,row.effect,row.callable===false?'inactive':null].filter(Boolean).join('; ');
    const description=String(row.description || 'Use command --help for arguments.').replace(/\s+/g,' ').trim();
    return `${row.command} [${flags}] — ${description}`;
  }).join('\n');
}

/** Build the current workspace inventory, including provider-managed command stores. */
export async function buildCliLibrary({projectRoot=process.cwd(),catalog,pluginId}={}) {
  const snapshot=catalog ?? await buildPluginCatalogWithProviders(projectRoot);
  return {schemaVersion:1,fingerprint:snapshot.fingerprint,commands:commandLibraryRows(snapshot,{pluginId})};
}

/** Root help and `cli --help` share this complete, on-demand command list. */
export function resolveInvokedCliName(argv1 = process.argv[1]) {
  const base = path.basename(String(argv1 || 'total-recall')).replace(/\.(m?js|cjs)$/i, '');
  return /^[a-z][a-z0-9-]{0,31}$/i.test(base) ? base : 'total-recall';
}

export async function printCliLibrary({projectRoot=process.cwd(),json=false,cliName}={}) {
  const library=await buildCliLibrary({projectRoot});
  const bin=cliName || resolveInvokedCliName();
  if(json) console.log(JSON.stringify(library));
  else console.log(`${bin} — Complete CLI command library\n\nUsage: ${bin} <command> [options]\nSearch: ${bin} cli search "<task>" [--json]\nIndex: ${bin} cli index [--refresh] [--json]\nCommand options: ${bin} <command> --help\n\n${renderCommandLibrary(library.commands)}\n\n${library.commands.length} commands. Includes built-ins, plugin operations and scoped composed commands. Inactive entries are labeled; discovery never activates them.`);
  return library;
}
