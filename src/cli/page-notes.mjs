import { parseArgs } from 'node:util';
import { normalizePageNoteUrl } from '../core/page-note-url.mjs';
import { callApi } from './api.mjs';

const help = [
  'Usage: total-recall page-notes <list|add|get|search|edit|archive|graph|rebuild> [options]',
  '  list --url <page>                      List shared notes for a page',
  '  add --url <page> --text <plaintext>     Share a note in the workspace',
  '  get --id <note-id>                      Resolve one stable note',
  '  search --query <term>                   Search the workspace across pages',
  '  edit --id <note-id> --url <page> --text <plaintext>',
  '  archive --id <note-id> --url <page>',
  '  graph                                  Read the workspace note graph',
  '  rebuild                                Rebuild the workspace projections',
  '  --brain <global|project:id>             Select an authorized workspace (default: global)',
  '  --request-id <id>                       Reuse a stable ID to retry an add',
  'Output is JSON. Authentication uses the existing Brain API connection.',
].join('\n');

const commands = {
  list: ['GET', '', ['url']], add: ['POST', '', ['url', 'text']],
  get: ['GET', '', ['id']], search: ['GET', '/search', ['query']],
  edit: ['PATCH', '', ['id', 'url', 'text']], archive: ['DELETE', '', ['id', 'url']],
  graph: ['GET', '/graph', []], rebuild: ['POST', '/rebuild', []],
};

export default async function pageNotesCli(args = [], { call = callApi } = {}) {
  const input = args[0] === 'page-notes' ? args.slice(1) : args;
  try {
    const { values, positionals } = parseArgs({ args: input, allowPositionals: true, options: {
      url: { type: 'string' }, text: { type: 'string' }, id: { type: 'string' },
      query: { type: 'string' }, brain: { type: 'string' }, 'request-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
    } });
    if (values.help || !positionals.length) { console.log(help); return; }
    const [action] = positionals;
    if (positionals.length !== 1 || !Object.hasOwn(commands, action)) throw new Error('Select a Page Notes operation.');
    const [method, suffix, required] = commands[action];
    if (required.some(name => !values[name]?.trim())) {
      throw new Error('Required options: ' + required.map(name => '--' + name).join(' '));
    }
    const allowed = new Set([...required, 'brain', 'json', ...(action === 'add' ? ['request-id'] : [])]);
    if (Object.keys(values).some(name => !allowed.has(name))) throw new Error('One or more options do not apply to this operation.');
    const url = values.url === undefined ? undefined : normalizePageNoteUrl(values.url);
    const route = '/api/page-notes' + (values.id ? '/' + encodeURIComponent(values.id) : suffix);
    const query = {
      ...(values.brain ? { brain: values.brain } : {}),
      ...(values['request-id'] ? { requestId: values['request-id'] } : {}),
      ...(action === 'list' ? { url } : {}),
      ...(action === 'search' ? { q: values.query } : {}),
    };
    const data = method === 'GET' ? undefined : JSON.stringify({ url, text: values.text });
    const response = await call(method, route, { query, data });
    if (!response.ok) throw new Error(response.body?.error || 'Page Notes request failed.');
    console.log(JSON.stringify(response.body));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
