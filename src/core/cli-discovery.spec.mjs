import { it, expect } from 'vitest';
import { harvestAllCliVerbs, queryCliSemanticIndex } from './cli-semantic-index.mjs';

// Operator intents frozen before changing ranking. No provider or installed plugins required.
const cases = [
  ['Which paths have uncommitted edits?', 'git status'],
  ['Locate a phrase inside tracked files', 'fs grep'],
  ['list mesh peers', 'mesh nodes'],
  ['show staged and unstaged changes', 'git status'],
  ['look for a string inside versioned files', 'fs grep'],
  ['print a range of lines from a source file', 'fs read'],
  ['locate files matching a wildcard pattern', 'fs find'],
  ['are there any uncommitted changes', 'git status'],
  ['enumerate the machines on our mesh', 'mesh nodes'],
  ['schedule a command to run every week', 'automations schedule'],
  ['show available composed commands', 'composable-cli list'],
  ['validate a lesson review receipt', 'lesson-receipt-verify'],
  ['how is the CLI curator doing', 'lessons curate --global'],
  ['show the pending lesson review backlog', 'lessons status'],
  ['find a topic in the project documentation', 'openwiki search'],
  ['show the plugins on this installation', 'plugin-manager list'],
  ['what edits are waiting in my working tree', 'git status'],
  ['locate the checkout containing a commit', 'git where'],
  ['find an exact phrase in tracked files', 'fs grep'],
  ['which files have I changed since my last commit', 'git status'],
  ['show me the current branch and any unsaved changes', 'git status'],
  ['where is this commit checked out', 'git where'],
  ['which machines are part of the mesh', 'mesh nodes'],
  ['show me the recurring jobs', 'automations list'],
  ['what plugins are installed locally', 'plugin-manager list'],
  ['look up a phrase in tracked source files', 'fs grep'],
  ['show the contents of a file by line number', 'fs read'],
  ["search tracked source files for exact text","fs grep"],
  ["read lines 20 to 40 from a file","fs read"],
  ["find filenames using a glob","fs find"],
  ["check my git working tree","git status"],
  ["which mesh nodes are available","mesh nodes"],
  ["schedule a task to repeat daily","automations schedule"],
  ["list my composed commands","composable-cli list"],
  ["verify a receipt for lesson review","lesson-receipt-verify"],
  ["check the CLI curator","lessons curate --global"],
  ["what is waiting in lesson review","lessons status"],
  ["search documentation on the project wiki","openwiki search"],
  ["which plugins are installed","plugin-manager list"],
  ['show lines 8 through 20 of a file', 'fs read'],
  ['search for a literal string across tracked files', 'fs grep'],
  ['show plugin inventory', 'plugin-manager list'],
  [
    "search tracked files",
    "fs grep"
  ],
  [
    "read a file by line range",
    "fs read"
  ],
  [
    "find files by glob",
    "fs find"
  ],
  [
    "check git status",
    "git status"
  ],
  [
    "list mesh nodes",
    "mesh nodes"
  ],
  [
    "schedule a recurring task",
    "automations schedule"
  ],
  [
    "list composed commands",
    "composable-cli list"
  ],
  [
    "verify a lesson review receipt",
    "lesson-receipt-verify"
  ],
  [
    "show CLI curator status",
    "lessons curate --global"
  ],
  [
    "check lesson review queue",
    "lessons status"
  ],
  [
    "search project documentation",
    "openwiki search"
  ],
  [
    "list installed plugins",
    "plugin-manager list"
  ]
];
const catalog = { capabilities: [
  ['plugin-manager peers', 'List plugins shared by mesh peers'],
  ['mesh grants', 'Manage mesh machines', 'write'],
  ['project-manager summary', 'Project documentation summary'],
  ['composable-cli show', 'Show a composed command'],
  ['dsh plugins', 'Show installed plugins'],
  ['git worktree-list', 'List working trees and checkouts'],
  ['payments checkout-handoff', 'Read checkout readiness'],
  ['git where', 'Machines and checkouts that contain a commit'],
  ['mesh presence', 'Show machine presence'],
  ['automations list', 'List scheduled tasks'],
  ['phone jobs', 'Show phone jobs'],
  ['storage source-file-plan', 'Show source file plan'],
  ['project-manager changes', 'Show project changes'],
  ['git auth', 'Sign-in status', 'write'], ['mesh nodes', 'List mesh nodes'],
  ['automations schedule', 'Schedule a registered composed command in its current workspace', 'write'],
  ['openwiki schedule', 'Schedule documentation refresh', 'write'],
  ['openwiki search', 'Search evidence passages in workspace documentation hubs'],
  ['composable-cli list', 'List composed commands in the selected scope'],
  ['composable-cli status', 'Show CLI status'],
  ['lesson-receipt-verify', 'Verify a Lesson Review or follow-up receipt'],
  ['skill-manager lesson-apply', 'Apply a reviewed lesson placement', 'write'],
  ['plugin-manager list', 'List installed plugins with source and sharing state'],
  ['csearch search', 'Search files'], ['skill-manager find', 'Find available skills'],
].map(([name, description, effect = 'read']) => ({
  id: 'fixture:' + name, name: name.split(' ').at(-1), description, effect, callable: true,
  kind: name.includes(' ') ? 'cli' : 'composed', usage: 'total-recall ' + name,
  plugin: name.split(' ')[0],
})) };
const verbs = harvestAllCliVerbs({ catalog });
const lookup = (query, rows = verbs) => queryCliSemanticIndex(query, {
  harvest: () => rows, actionableOnly: true, queryEmbedding: null, limit: 3,
});

it.each(cases)('routes %s to %s first', async (query, expected) => {
  expect((await lookup(query))[0]?.verb).toBe('total-recall ' + expected);
});

it('preserves a complete vocabulary match over a slightly closer patch description', async () => {
  const vector = Array(768).fill(0);
  vector[0] = 1;
  const status = verbs.find(v => v.verb === 'total-recall git status');
  const diff = { ...status, id: 'fixture:patch', verb: 'total-recall git diff', name: 'diff',
    description: 'Read a patch for unstaged or staged changes', embedding: vector };
  const matches = await queryCliSemanticIndex('show staged and unstaged changes', {
    harvest: () => [diff, { ...status, embedding: [0.96, 0.28, ...vector.slice(2)] }],
    actionableOnly: true, queryEmbedding: vector,
  });
  expect(matches[0].verb).toBe(status.verb);
});

it('never synthesizes access to a missing or disabled Git owner', async () => {
  const rows = harvestAllCliVerbs({ catalog: { capabilities: catalog.capabilities.map(c => ({ ...c, callable: false })) } });
  expect((await lookup('git status', rows)).some(c => c.verb === 'total-recall git status')).toBe(false);
});

it.each(['please list plugin uninstall options', 'show lesson apply status', 'which lessons are waiting for review',
  'enumerate machines', 'look for a string', 'are there any changes', 'how is the curator doing',
  'validate a lesson receipt', 'verify a lesson receipt'])(
  'keeps writes and unknown effects out of read recommendations for %s even with matching vectors', async query => {
    const vector = Array(768).fill(1);
    const rows = ['write', 'send', 'destructive', null, 'read'].map(effect => ({
      ...verbs[0], id: String(effect), verb: 'total-recall fixture ' + effect, effect, embedding: vector,
    }));
    const matches = await queryCliSemanticIndex(query, { harvest: () => rows, queryEmbedding: vector, actionableOnly: true });
    expect(matches.map(m => m.effect)).toEqual(['read']);
  });

it('excludes passive declarations even if marked callable and respects an activation change', async () => {
  const op = verbs.find(v => v.verb === 'total-recall mesh nodes');
  const rows = [{ ...op, kind: 'module' }, { ...op, activation: { enabled: false } }];
  expect(await lookup('list mesh nodes', rows)).toEqual([]);
});

it('resolves an alias to the active canonical owner and rolls back a catalog change', async () => {
  const plugins = [{ id: 'mesh', declaration: { cli: { alias: 'fleet' } } }];
  const snapshot = enabled => harvestAllCliVerbs({ catalog: { plugins,
    capabilities: catalog.capabilities.map(c => ({ ...c, callable: enabled })) } });
  const first = snapshot(true);
  const result = await lookup('fleet nodes', first);
  expect(result[0]).toMatchObject({ verb: 'total-recall mesh nodes', matchReason: 'exact command' });
  expect((await lookup('fleet nodes', snapshot(false))).some(v => v.plugin === 'mesh')).toBe(false);
  expect(await lookup('fleet nodes', snapshot(true))).toEqual(result);
});

it('recognizes a one-letter namespace paired with its operation', async () => {
  const rows = ['signing', 'x'].map(namespace => ({
    id: namespace, verb: 'total-recall ' + namespace + ' status', name: 'status',
    namespace, kind: 'cli', callable: true, effect: 'read', description: 'Show status',
  }));
  expect((await lookup('can you show me x status', rows))[0].namespace).toBe('x');
});

it('withholds incomplete composed commands even on an exact name match', async () => {
  const command = { ...verbs.find(v => v.kind === 'composed'), verb: 'total-recall verify-owner', name: 'verify-owner' };
  for (const missing of [{ description: '  ' }, { effect: null }, { effect: ' ' }]) {
    expect(await lookup('verify-owner', [{ ...command, ...missing }])).toEqual([]);
  }
  const stale = { ...command, provenance: { missingImport: true } };
  const alternate = { ...command, name: 'verify-owner-other', verb: 'total-recall verify-owner-other' };
  expect(await lookup('verify-owner', [stale, alternate])).toEqual([]);
  expect(await lookup('verify-owner', [command])).toHaveLength(1);
});

it.each(['mesh nodes', 'total-recall mesh nodes --json', 'please show fleet nodes', 'mesh'])(
  'reports the inactive owner for %s instead of substituting a different plugin', async query => {
    const rows = verbs.map(v => v.plugin === 'mesh'
      ? { ...v, cliAlias: 'fleet', callable: false, activation: { enabled: false } } : v);
    let reason;
    const results = await queryCliSemanticIndex(query, {
      harvest: () => rows, actionableOnly: true, onUnavailable: value => { reason = value; },
      queryEmbedding: null,
    });
    expect(results).toEqual([]);
    expect(reason).toMatchObject({ state: 'inactive' });
  });

it.each(['show me the status', 'check status', 'list', 'please search'])(
  'asks for the missing target of %s before suggesting an owner', async query => {
    let question;
    const results = await queryCliSemanticIndex(query, {
      harvest: () => verbs, actionableOnly: true, queryEmbedding: null,
      onClarification: value => { question = value; },
    });
    expect(results).toEqual([]);
    expect(question).toMatch(/\?$/);
  });

it('keeps intentional scheduling discoverable and labels its effect', async () => {
  expect((await lookup('schedule a recurring task'))[0]).toMatchObject({ effect: 'write', callable: true });
});
