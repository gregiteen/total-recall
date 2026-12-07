/**
 * `auth secret codex-login` (also `auth agent codex-login`): the Codex ChatGPT login as a mesh
 * credential. Prints fingerprints and dates, never a token.
 */
import {
  acceptCodexLogin,
  adoptCodexLogin,
  codexHomes,
  codexLoginStatus,
  codexLoginStatusAllNodes,
  refreshStoredCodexLogin,
  setCodexHome,
  syncCodexLogin,
} from './secrets-sync.mjs';
import { loadSecrets } from './secrets-store.mjs';
import { readAllStdinSync } from './stdin.mjs';

const ACTIONS = ['status', 'adopt', 'sync', 'refresh', 'accept', 'homes', 'home-add', 'home-remove'];
const USAGE = `Usage: total-recall auth secret codex-login <${ACTIONS.join('|')}> [<dir>] [--yes] [--force] [--nodes] [--json]`;
const COMMAND = 'total-recall auth secret codex-login';

const login = (facts) => (facts
  ? (facts.state === 'chatgpt'
    ? `${facts.fingerprint}  account ${facts.account}  refreshed ${facts.last_refresh || '?'}  expires ${facts.expires_at || '?'}`
    : `${facts.state}${facts.error ? ` (${facts.error})` : ''}`)
  : 'none');

const HOME_STATE = {
  same: 'in step with the store',
  'store-newer': 'older than the store; the next sync writes the store copy',
  'node-newer': 'Codex refreshed here; the next sync sends it to the leader',
  'no-login': 'no login; the next sync writes the store copy',
  'no-store': 'the store holds no codex_auth_json',
  'different-account': 'a different account; left alone',
  'not-chatgpt': 'not a ChatGPT login; left alone',
  unordered: 'same refresh time, different token; left alone',
};

function statusText(status) {
  const lines = ['', `  codex_auth_json on this machine${status.leader ? ' (leader)' : ''}: ${login(status.store)}`];
  if (status.leader && status.store) lines.push(`    leader refresh ${status.refresh_due ? 'is due' : 'not due yet'}`);
  for (const home of status.homes) {
    lines.push(`  ${home.home}`);
    if (home.local) lines.push(`    ${login(home.local)}`);
    lines.push(`    ${HOME_STATE[home.state] || home.state}${home.error ? `: ${home.error}` : ''}`);
  }
  lines.push('');
  return lines;
}

function nodesText(rows) {
  const lines = [''];
  for (const row of rows) {
    if (row.ok === false || !row.homes) { lines.push(`  ${row.node} (${row.ip}): ${row.error || 'no status'}`); continue; }
    lines.push(`  ${row.node} (${row.ip})${row.leader ? ' leader' : ''}: store ${login(row.store)}`);
    for (const home of row.homes) lines.push(`    ${home.home}: ${HOME_STATE[home.state] || home.state}${home.local ? `  ${home.local.fingerprint}` : ''}`);
  }
  lines.push('');
  return lines;
}

function adoptText(result) {
  if (result.state === 'same') return ['', `  codex_auth_json already holds this machine's login (${result.local.fingerprint}).`, ''];
  const where = result.target === 'this machine' ? 'this machine (the leader)' : `the leader (${result.target})`;
  if (result.planned) {
    return [
      '',
      `  Would save ${result.home}/auth.json as codex_auth_json on ${where}.`,
      `    this machine  ${login(result.local)}`,
      `    store         ${login(result.store)}`,
      ...(['different-account', 'unordered', 'not-chatgpt'].includes(result.order) ? ['  The store holds a login this one cannot replace; add --force to replace it anyway.'] : []),
      ...(result.order === 'b-newer' ? ['  The store holds a newer refresh of this login; adopting would be refused.'] : []),
      '  Every machine granted codex_auth_json receives it on its next sync. Run again with --yes to do it.',
      '',
    ];
  }
  if (result.adopted) return ['', `  ✅ codex_auth_json is now this machine's login (${result.local.fingerprint}), saved on ${where}.`, ''];
  return ['', `  ❌ Not adopted: ${result.error || result.state}`, ''];
}

function syncText(result) {
  const lines = [''];
  if (result.refresh) lines.push(`  refresh: ${result.refresh.state}${result.refresh.error ? ` (${result.refresh.error})` : ''}${result.refresh.after ? `  now ${login(result.refresh.after)}` : ''}`);
  for (const home of result.homes || []) lines.push(`  ${home.home}: ${home.status}${home.reason ? ` (${home.reason})` : ''}${home.error ? `: ${home.error}` : ''}`);
  if (result.written_back) lines.push(`  sent a newer local refresh to the leader: ${result.written_back.accepted ? 'accepted' : result.written_back.error || result.written_back.state}`);
  lines.push('');
  return lines;
}

/** @returns {Promise<number>} the exit code */
export async function runCodexLogin(brainDir, opts) {
  const action = opts.key;
  if (opts.unknownOption || !ACTIONS.includes(action) || (opts.value && !['home-add', 'home-remove'].includes(action))) {
    console.error(opts.unknownOption ? `  Unknown option for codex-login: ${opts.unknownOption}` : USAGE);
    return 1;
  }
  let result;
  let text;
  if (action === 'status') {
    if (opts.nodes) { result = { ok: true, nodes: await codexLoginStatusAllNodes() }; text = (r) => nodesText(r.nodes); }
    else { result = await codexLoginStatus({ dir: brainDir }); text = statusText; }
  } else if (action === 'adopt') {
    result = await adoptCodexLogin({ dir: brainDir, yes: opts.yes === true, force: opts.force === true });
    text = adoptText;
  } else if (action === 'sync') {
    result = await syncCodexLogin({ dir: brainDir });
    text = syncText;
  } else if (action === 'refresh') {
    result = await refreshStoredCodexLogin({ dir: brainDir, force: opts.force === true });
    text = (r) => syncText({ refresh: r });
  } else if (action === 'accept') {
    const input = readAllStdinSync();
    result = await acceptCodexLogin({ dir: brainDir, text: input.endsWith('\n') ? input.slice(0, -1) : input, force: opts.force === true });
    text = (r) => ['', r.accepted ? `  ✅ Took ${r.incoming.fingerprint} as codex_auth_json.` : `  ${r.ok ? '' : '❌ '}Not taken: ${r.error || r.state}`, ''];
  } else if (action === 'homes') {
    result = { ok: true, homes: codexHomes(await loadSecrets(brainDir)) };
    text = (r) => ['', ...r.homes.map((h) => `  ${h}`), ''];
  } else {
    if (!opts.value) { console.error(USAGE); return 1; }
    result = await setCodexHome({ dir: brainDir, home: opts.value, remove: action === 'home-remove' });
    text = (r) => ['', '  Codex homes kept signed in:', ...r.homes.map((h) => `    ${h}`), `  Check them with: ${COMMAND} status`, ''];
  }
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else console.log(text(result).join('\n'));
  return result.ok === false ? 1 : 0;
}
