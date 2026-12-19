import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ackDirectory, callerArguments, capsuleVerb, controlPlaneWriteDenial, decide, findOwnedCommand, GATE_PACKAGE, gatePackageBroken, isAckCommand, isCheckCommand, isPlainTotalRecall, isProjectDocPath, isRepoSweep, isSatisfyingCommand, skillCommands, skillOfPath, skillOfPayload, SWEEP_CONSULT_MS, TOOL_CLASSES, whenGateFails } from './preflight-gate.mjs';

describe('compact in the gate', () => {
  it('is open when plain and closed when chained or piped', () => {
    expect(isSatisfyingCommand('total-recall compact "task" --budget 2000')).toBe(true);
    expect(isSatisfyingCommand('total-recall compact "task" | head')).toBe(false);
    expect(isSatisfyingCommand('total-recall compact "task" ; rm -rf x')).toBe(false);
  });
});

const noReceipt = { check: () => ({ ok: false, problems: ['no preflight receipt for this repository'] }) };
const fresh = (extra = {}) => ({ check: () => ({ ok: true, problems: [] }), ...extra });

describe('registered skill writes', () => {
  it('uses the owner denial and exact recovery command after receipt checks', () => {
    const call = { tool: 'write', path: 'skills/owner/references/new.md' };
    const skillWrite = { allow: false, message: 'Review this source with reconcile.',
      commands: { export: 'total-recall skill-manager export owner --scope global' } };
    expect(decide(call, fresh({ skillWrite }))).toEqual({ decision: 'deny', rule: 'skill-manager:write-guard',
      reason: skillWrite.message, fix: skillWrite.commands.export });
    expect(decide(call, { ...noReceipt, skillWrite }).rule).toBe('receipt');
    expect(decide({ ...call, tool: 'read' }, fresh({ skillWrite })).decision).toBe('allow');
    expect(decide(call, fresh({ skillWrite: { allow: true } })).decision).toBe('allow');
  });
});

describe('decide: without a receipt', () => {
  it('denies every working tool class with the exact fix', () => {
    for (const tool of TOOL_CLASSES.filter((t) => !['meta', 'ui', 'read', 'shell'].includes(t))) {
      const answer = decide({ tool, cwd: '/repo' }, noReceipt);
      expect(answer, tool).toMatchObject({ decision: 'deny', rule: 'receipt' });
      expect(answer.fix).toBe('total-recall tr-preflight --ack --task "<task>" --action read,edit,test');
      expect(answer.reason).toContain('/repo');
    }
  });
  it('treats an unknown tool class as other, which is denied', () => {
    expect(decide({ tool: 'quantum' }, noReceipt).decision).toBe('deny');
    expect(decide(undefined, noReceipt).decision).toBe('deny');
  });
  it('keeps discover and display tools open', () => {
    expect(decide({ tool: 'meta' }, noReceipt).decision).toBe('allow');
    expect(decide({ tool: 'ui' }, noReceipt).decision).toBe('allow');
  });
  it('reads skill files but nothing else', () => {
    expect(decide({ tool: 'read', path: '/a/.agent/skills/ssss/SKILL.md' }, noReceipt).decision).toBe('allow');
    expect(decide({ tool: 'read', path: '/a/.claude/skills/plugin/SKILL.md' }, noReceipt).decision).toBe('allow');
    expect(decide({ tool: 'read', path: '/etc/hosts' }, noReceipt).decision).toBe('deny');
    expect(decide({ tool: 'read', path: '/a/b/skills/x.md' }, noReceipt).decision).toBe('deny');
  });
  it('opens persisted command output only for the paths an adapter names (audit F-019)', () => {
    const persisted = { ...noReceipt, readablePaths: [/\/\.claude\/projects\/[^/]+\/[^/]+\/tool-results\/[^/]+$/] };
    expect(decide({ tool: 'read', path: '/u/.claude/projects/p/s/tool-results/abc.txt' }, persisted).decision).toBe('allow');
    expect(decide({ tool: 'read', path: '/u/.claude/projects/p/s/other/abc.txt' }, persisted).decision).toBe('deny');
    expect(decide({ tool: 'read', path: '/u/.claude/projects/p/s/tool-results/abc.txt' }, noReceipt).decision).toBe('deny');
  });
});

describe('decide: the commands that satisfy the gate', () => {
  const open = [
    'total-recall tr-preflight --ack --task "x y" --action read,edit,test',
    'total-recall tr-preflight --check',
    'total-recall preflight check --json',
    'total-recall preflight install',
    'total-recall rules verify',
    'total-recall rules audit --json',
    'total-recall rules --help',
    'total-recall context "EN-02 gate" --action read,edit,test',
    'total-recall recall "preflight" --local',
    'total-recall help "find the owner"',
    'total-recall --help',
    'cd /Users/me/repo && total-recall tr-preflight --check',
    'npx total-recall context "task"',
    'node /opt/tr/bin/total-recall.mjs context "task"',
  ];
  it.each(open)('allows %s', (command) => {
    expect(isSatisfyingCommand(command)).toBe(true);
    expect(decide({ tool: 'shell', command }, noReceipt)).toMatchObject({ decision: 'allow', rule: 'shell:satisfying-command' });
  });

  const bypass = [
    'total-recall tr-preflight --check; rm -rf x',
    'total-recall tr-preflight --check && rm -rf x',
    'total-recall context "t" | head -80',
    'total-recall context "t" 2>&1',
    'total-recall context "t" > /tmp/out',
    'total-recall recall $(rm -rf x)',
    'total-recall recall `rm -rf x`',
    'total-recall tr-preflight --check\nrm -rf x',
    'cd /tmp && rm -rf x && total-recall help',
    'echo total-recall context',
    'total-recall remember invariant "x"',
    'total-recall plugin list',
    'total-recall rules verify; rm -rf x',
    'total-recall rules audit | head',
    'rm -rf x',
    'curl http://example.test',
  ];
  it.each(bypass)('denies %j', (command) => {
    expect(isSatisfyingCommand(command)).toBe(false);
    expect(decide({ tool: 'shell', command }, noReceipt).decision).toBe('deny');
  });
});

describe('decide: text the shell keeps literal is not a command being run', () => {
  const literal = [
    'total-recall tr-preflight --ack --task "finish the plugin; verify with real runs" --action read,edit,test',
    "total-recall context 'fix auth & session | gate' --action read,edit,test",
    'total-recall recall "a|b" --local',
    'total-recall context "version > 3.4 and < 4" --action read',
    'total-recall context "costs $5 from $HOME" --action read',
    'total-recall context "fix ${foo} interpolation"',
    "total-recall context 'two\nlines'",
    'total-recall context "two\nlines"',
    'total-recall context "it\'s; fine"',
    'total-recall context "say \\"hi\\"; then stop"',
    "total-recall context 'literal $(not run) and `not run`'",
    'total-recall context "literal \\$(not run) and \\`not run\\`"',
    'cd "/a path/repo" && total-recall context "x; y"',
  ];
  it.each(literal)('exempts %j', (command) => {
    expect(isSatisfyingCommand(command)).toBe(true);
    expect(decide({ tool: 'shell', command }, noReceipt)).toMatchObject({ decision: 'allow', rule: 'shell:satisfying-command' });
  });

  const live = [
    'total-recall context "$(rm -rf x)"',
    'total-recall context "`rm -rf x`"',
    'total-recall context "${x:-$(rm -rf y)}"',
    'total-recall context "${x@P}"',
    'total-recall context "\\\\$(rm -rf x)"',
    'total-recall tr-preflight --ack \\" ; rm -rf x ; " "',
    "total-recall context 'a' ; rm -rf x ; echo 'b'",
    'total-recall context "a"; rm -rf x; echo "b"',
    'total-recall context "unterminated; rm -rf x',
    "total-recall context 'unterminated; rm -rf x",
    'cd $(rm${IFS}-rf${IFS}x) && total-recall recall y',
    'node $(rm${IFS}-rf${IFS}x)bin/total-recall.mjs recall y',
    'total-recall rules\nrm -rf x',
    'total-recall recall =(rm -rf x)',
    'total-recall\nrm -rf x',
    'cd\nrm -rf x && total-recall help',
    'total-recall recall x <<EOF\n$(rm -rf y)\nEOF',
    "total-recall context 'a <<EOF' ; rm -rf y ; echo '\nEOF\n'",
  ];
  it.each(live)('denies %j', (command) => {
    expect(isSatisfyingCommand(command)).toBe(false);
    expect(decide({ tool: 'shell', command }, noReceipt).decision).toBe('deny');
  });
});

describe('isAckCommand', () => {
  it('accepts an acknowledgement whatever its quoted task says', () => {
    expect(isAckCommand('total-recall tr-preflight --ack --task "a; b"')).toBe(true);
    expect(isAckCommand('cd /r && total-recall preflight ack --task "x"')).toBe(true);
  });
  it('refuses one that would run something else, so it cannot skip the session check', () => {
    expect(isAckCommand('total-recall tr-preflight --ack --task "$(rm -rf x)"')).toBe(false);
    expect(isAckCommand('total-recall tr-preflight --ack --task "`rm -rf x`"')).toBe(false);
    expect(isAckCommand('total-recall tr-preflight --ack \\" ; rm -rf x ; " "')).toBe(false);
    expect(isAckCommand('total-recall tr-preflight --ack --task "x" | tail -5')).toBe(false);
  });
  it('does not take a task that merely mentions the acknowledgement', () => {
    expect(isAckCommand('total-recall recall "tr-preflight --ack"')).toBe(false);
  });
});

describe('ackDirectory', () => {
  it('reads a quoted folder, or the session acknowledges the wrong repository', () => {
    expect(ackDirectory('cd "/a/b" && total-recall tr-preflight --ack', '/cwd')).toBe('/a/b');
    expect(ackDirectory("cd '/a b/c' && total-recall tr-preflight --ack", '/cwd')).toBe('/a b/c');
    expect(ackDirectory('cd /a/b && total-recall tr-preflight --ack', '/cwd')).toBe('/a/b');
    expect(ackDirectory('total-recall tr-preflight --ack', '/cwd')).toBe('/cwd');
  });
});

describe('decide: a denial says what happened and what to run', () => {
  const ACK = 'total-recall tr-preflight --ack --task "<task>" --action read,edit,test';
  const stale = { check: () => ({ ok: false, problems: ['preflight receipt is stale; re-run --ack'], ageMs: 41 * 60000, limitMs: 30 * 60000 }) };

  it('carries the command in the reason, because adapters drop the fix field when a reason exists', () => {
    for (const deps of [stale, noReceipt, fresh({ sessionAcknowledged: () => false })]) {
      expect(decide({ tool: 'write', path: 'a', cwd: '/r' }, deps).reason).toContain(ACK);
    }
  });
  it('states the age and the window of a stale receipt', () => {
    const { reason } = decide({ tool: 'write', path: 'a', cwd: '/r' }, stale);
    expect(reason).toContain('41 minutes old');
    expect(reason).toContain('lasts 30');
  });
  it('gives no age when age was not the problem', () => {
    const changed = { check: () => ({ ok: false, problems: ['a skill changed since the receipt'], ageMs: 60000, limitMs: 30 * 60000 }) };
    expect(decide({ tool: 'write', path: 'a' }, changed).reason).not.toContain('minutes old');
  });
  it.each([
    ['total-recall tr-preflight --ack --task "x" | tail -5', 'tr-preflight', '`|`'],
    ['total-recall tr-preflight --ack --task "x" 2>&1 | tail -5', 'tr-preflight', '`>`'],
    ['total-recall tr-preflight --ack --task "x"; echo "rc=$?"', 'tr-preflight', '`;`'],
    ['cd /r && total-recall context "x" | head -40', 'context', '`|`'],
    ['total-recall recall "x" && npm test', 'recall', '`&&`'],
    ['total-recall rules verify\nrm x', 'rules', 'a line break'],
    ['total-recall context "$(cat task)"', 'context', '`$(`'],
    ['git status; total-recall context "x"', 'context', '`;`'],
  ])('names what was added to %j', (command, verb, construct) => {
    const { reason } = decide({ tool: 'shell', command, cwd: '/r' }, stale);
    expect(reason).toContain(`\`${verb}\``);
    expect(reason).toContain(construct);
    expect(reason).toContain(ACK);
  });
  it('tells an agent how to keep a substitution literal', () => {
    expect(decide({ tool: 'shell', command: 'total-recall context "$(x)"' }, stale).reason).toContain('Single quotes');
  });
  it('does not blame ordinary work for being wrapped', () => {
    const { reason } = decide({ tool: 'shell', command: 'npm test | tail -5', cwd: '/r' }, stale);
    expect(reason).not.toContain('was refused because');
    expect(reason).toContain(ACK);
  });
  it('says a session lapsed, rather than that it never acknowledged', () => {
    const answer = decide({ tool: 'write', path: 'a', cwd: '/r' }, {
      check: () => ({ ok: true, problems: [], limitMs: 30 * 60000 }),
      sessionAcknowledged: () => false,
      sessionLapsed: () => true,
    });
    expect(answer).toMatchObject({ decision: 'deny', rule: 'receipt:session' });
    expect(answer.reason).toContain('lapsed after 30 minutes');
    expect(answer.reason).not.toContain('has not acknowledged');
  });
  it('keeps saying so when a session never acknowledged', () => {
    const answer = decide({ tool: 'write', path: 'a' }, fresh({ sessionAcknowledged: () => false, sessionLapsed: () => false }));
    expect(answer.reason).toContain('has not acknowledged');
  });
});

describe('decide: with a fresh receipt', () => {
  it('allows ordinary work', () => {
    for (const tool of ['write', 'web', 'mcp', 'agent', 'other']) expect(decide({ tool }, fresh()).decision, tool).toBe('allow');
    expect(decide({ tool: 'shell', command: 'total-recall code-quality run' }, fresh()).decision).toBe('allow');
  });
  it('still blocks a repository sweep or search tool without a recent consult, and opens it after one', () => {
    const sweep = { tool: 'shell', command: 'find . -name "*.mjs"' };
    expect(decide(sweep, fresh({ recentConsult: () => false }))).toMatchObject({ decision: 'deny', rule: 'sweep' });
    expect(decide({ tool: 'search' }, fresh({ recentConsult: () => false }))).toMatchObject({ decision: 'deny', rule: 'sweep' });
    expect(decide(sweep, fresh({ recentConsult: () => true }))).toMatchObject({ decision: 'deny', rule: 'cli-first' });
    expect(decide({ tool: 'search' }, fresh({ recentConsult: () => true })).decision).toBe('allow');
    expect(decide(sweep, fresh()).decision).toBe('deny');
  });
  it('uses a 15 minute consult window', () => expect(SWEEP_CONSULT_MS).toBe(15 * 60 * 1000));
});

describe('isRepoSweep', () => {
  const sweeps = ['rg foo', 'ripgrep foo src', 'grep -rn foo .', 'grep -R foo src', 'grep --recursive foo .', 'find . -name "*.mjs"', 'find /Users/me -name x', 'git grep foo', 'ag foo'];
  it.each(sweeps)('flags %s', (c) => expect(isRepoSweep(c)).toBe(true));
  const notSweeps = ['ls -la', 'npm test', 'git status', 'grep foo file.txt', 'total-recall plugin library --json | grep foo', 'cat package.json | rg version',
    'rg foo node_modules/x', 'rg foo .agent/skills', 'find /tmp/x -name y', 'git log -S foo', 'echo org chart', 'total-recall help "x" && rg foo'];
  it.each(notSweeps)('does not flag %s', (c) => expect(isRepoSweep(c)).toBe(false));
});

describe('decide: fails closed', () => {
  it('denies when the receipt check throws', () => {
    const answer = decide({ tool: 'write', cwd: '/r' }, { check: () => { throw new Error('disk on fire'); } });
    expect(answer).toMatchObject({ decision: 'deny', rule: 'gate-error' });
    expect(answer.reason).toContain('disk on fire');
    expect(answer.fix).toContain('repair the gate');
  });
  it('denies when the sweep consult check throws', () => {
    const answer = decide({ tool: 'shell', command: 'rg foo src', cwd: '/r' }, fresh({ recentConsult: () => { throw new Error('boom'); } }));
    expect(answer.decision).toBe('deny');
  });
});

describe('decide: commands a plugin owns', () => {
  const owned = [
    { plugin: 'git-sentinel', pattern: 'git(\\s+-C\\s+\\S+)?\\s+status\\b', use: 'total-recall git-sentinel audit' },
    { plugin: 'mesh', pattern: 'ssh\\s', use: 'total-recall mesh exec <node> "<command>"' },
  ];
  const deps = fresh({ ownedCommands: () => owned, recentConsult: () => true, mode: () => 'enforce' });

  it('in enforce, denies the raw command and names the owner\'s command', () => {
    const answer = decide({ tool: 'shell', command: 'git status -sb' }, deps);
    expect(answer).toMatchObject({ decision: 'deny', rule: 'owned:git-sentinel', fix: 'total-recall git-sentinel audit' });
  });
  it('catches it after a separator, in a loop and with -C', () => {
    for (const command of ['cd x && git status', 'ls; git status', 'for r in a b; do git -C $r status; done', 'ssh root@host uptime']) {
      expect(decide({ tool: 'shell', command }, deps).decision, command).toBe('deny');
    }
  });
  it('ignores text that is not being run', () => {
    for (const command of [
      "total-recall mesh exec 100.64.0.10 'git status'",
      'git commit -m "explain git status; ssh usage"',
      "echo <<'EOF'\ngit status\nEOF",
      'echo git status',
      'git log -1',
    ]) {
      expect(decide({ tool: 'shell', command }, deps).decision, command).toBe('allow');
    }
  });
  it('applies only to shell calls', () => {
    expect(decide({ tool: 'write', path: 'git status' }, deps).decision).toBe('allow');
  });
  it('skips a declaration that does not compile', () => {
    expect(findOwnedCommand('git status', [{ plugin: 'bad', pattern: '(', use: 'x' }])).toBeNull();
  });
});

describe('decide: the session the user is talking to does its own work', () => {
  const stale = { router: () => ({ plugin: 'meta-harness', pattern: 'meta-harness\\s+route', use: 'total-recall meta-harness route "<task>" --json' }), routed: () => false, selection: () => ({ harness: 'codex', at: Date.now() }), harness: 'claude' };

  it('never asks it to route first, and never denies its writes over a harness a router picked', () => {
    for (const call of [{ tool: 'write', path: 'a' }, { tool: 'shell', command: 'total-recall code-quality run --background' }, { tool: 'mcp' }]) {
      expect(decide(call, fresh({ ...stale, recentConsult: () => true })), call.tool).toEqual({ decision: 'allow', rule: 'receipt:fresh' });
    }
  });
  it('does not treat a chained command as a Total Recall command', () => {
    expect(isPlainTotalRecall('total-recall status; npm test')).toBe(false);
    expect(isPlainTotalRecall('total-recall status | head')).toBe(false);
  });
});

describe('decide: modes for the rules that steer work toward a plugin', () => {
  const owned = [{ plugin: 'git-sentinel', pattern: 'git\\s+status\\b', use: 'total-recall git-sentinel audit' }];
  const raw = { tool: 'shell', command: 'git status' };
  const base = { ownedCommands: () => owned, recentConsult: () => true };

  it('enforces by default and blocks raw commands owned by a healthy plugin', () => {
    const answer = decide(raw, fresh({ ...base, ownerHealthy: () => true }));
    expect(answer).toMatchObject({ decision: 'deny', rule: 'owned:git-sentinel' });
    expect(answer.fix).toContain('total-recall git-sentinel audit');
  });
  it('blocks in enforce only while the owner runs', () => {
    expect(decide(raw, fresh({ ...base, mode: () => 'enforce', ownerHealthy: () => true })).decision).toBe('deny');
    const broken = decide(raw, fresh({ ...base, mode: () => 'enforce', ownerHealthy: () => false }));
    expect(broken.decision).toBe('allow');
    expect(broken.warning).toContain('failed its health check');
  });
  it('never turns off the receipt or plugin gates, even if mode() returns off', () => {
    const noReceipt = { check: () => ({ ok: false, problems: ['no receipt'] }), mode: () => 'off' };
    expect(decide({ tool: 'write', path: 'a' }, noReceipt)).toMatchObject({ decision: 'deny', rule: 'receipt' });
    expect(decide(raw, fresh({ ...base, mode: () => 'off', ownerHealthy: () => true })).decision).toBe('deny');
  });
  it('blocks grep, rg, ag, and git grep unconditionally', () => {
    const consulted = fresh({ ...base, recentConsult: () => true, ownerHealthy: () => true });
    for (const command of ['grep -n foo a.js', 'rg pattern src/', 'git grep pattern', 'cat log.txt | grep err']) {
      expect(decide({ tool: 'shell', command }, consulted), command).toMatchObject({ decision: 'deny', rule: 'grep' });
    }
    expect(decide({ tool: 'shell', command: 'total-recall recall "grep"' }, consulted).decision).toBe('allow');
  });
  it('never gates native subagents, in any mode', () => {
    for (const mode of ['off', 'warn', 'enforce']) {
      expect(decide({ tool: 'agent' }, fresh({ ownedCommands: () => owned, mode: () => mode, ownerHealthy: () => true }))).toEqual({ decision: 'allow', rule: 'receipt:fresh' });
    }
  });
});

describe('callerArguments', () => {
  it('preserves literal arguments for aliases, node entrypoints and directory prefixes', () => {
    expect(callerArguments('cd /r && npx total-recall preflight ack --task "a; b" --json', 'ack')).toEqual(['--task', 'a; b', '--json']);
    expect(callerArguments("node bin/total-recall.mjs context 'a b' --action read", 'context')).toEqual(['a b', '--action', 'read']);
    expect(callerArguments('total-recall preflight check --json', 'check')).toEqual(['--json']);
    expect(callerArguments(String.raw`total-recall context "a\q" ""`, 'context')).toEqual([String.raw`a\q`, '']);
  });
});
describe('capsuleVerb', () => {
  it('names the commands that hand over a capsule when they run alone', () => {
    expect(capsuleVerb('total-recall tr-preflight --ack --task "a; b"')).toBe('ack');
    expect(capsuleVerb('cd /r && total-recall preflight ack --task "x"')).toBe('ack');
    expect(capsuleVerb('total-recall context "a; b" --action read')).toBe('context');
    expect(capsuleVerb('npx total-recall context "x"')).toBe('context');
    expect(capsuleVerb('node bin/total-recall.mjs context "x"')).toBe('context');
  });
  it('refuses one whose output could be cut, and every other command', () => {
    expect(capsuleVerb('total-recall context "x" | head -80')).toBeNull();
    expect(capsuleVerb('total-recall tr-preflight --ack --task "x" > /dev/null')).toBeNull();
    expect(capsuleVerb('total-recall context "x"; echo done')).toBeNull();
    expect(capsuleVerb('total-recall recall "context"')).toBeNull();
    expect(capsuleVerb('total-recall preflight check')).toBeNull();
    expect(capsuleVerb('')).toBeNull();
  });
});

describe('whenGateFails: a failed gate never denies its own repair', () => {
  const boom = new Error('boom');
  const inside = `${GATE_PACKAGE}/src/core/preflight-receipt.mjs`;
  it('keeps displaying, reading and searching open', () => {
    for (const tool of ['meta', 'ui', 'read', 'search']) {
      expect(whenGateFails({ tool, cwd: '/r' }, boom), tool).toMatchObject({ decision: 'allow', rule: 'gate-error:repair' });
    }
  });
  it('keeps changes inside its own package open, and no others', () => {
    expect(whenGateFails({ tool: 'write', path: inside, cwd: '/r' }, boom).decision).toBe('allow');
    expect(whenGateFails({ tool: 'write', path: 'src/x.mjs', cwd: GATE_PACKAGE }, boom).decision).toBe('allow');
    expect(whenGateFails({ tool: 'write', path: '/r/x.mjs', cwd: '/r' }, boom).decision).toBe('deny');
    expect(whenGateFails({ tool: 'write', path: `${GATE_PACKAGE}-other/x.mjs`, cwd: '/r' }, boom).decision).toBe('deny');
    expect(whenGateFails({ tool: 'shell', command: 'npm test', cwd: GATE_PACKAGE }, boom).decision).toBe('allow');
    expect(whenGateFails({ tool: 'shell', command: 'npm test', cwd: '/r' }, boom).decision).toBe('deny');
  });
  it('keeps a plain Total Recall command open, which is how another machine updates', () => {
    expect(whenGateFails({ tool: 'shell', command: 'total-recall update', cwd: '/r' }, boom).decision).toBe('allow');
    expect(whenGateFails({ tool: 'shell', command: 'total-recall update; rm -rf x', cwd: '/r' }, boom).decision).toBe('deny');
  });
  it('denies everything else, and says what stays open', () => {
    for (const tool of ['web', 'mcp', 'agent', 'other']) {
      const answer = whenGateFails({ tool, cwd: '/r' }, boom);
      expect(answer, tool).toMatchObject({ decision: 'deny', rule: 'gate-error' });
      expect(answer.reason).toContain('boom');
      expect(answer.reason).toContain(GATE_PACKAGE);
    }
  });
  it('never throws, whatever it is given', () => {
    for (const call of [undefined, null, {}, { tool: 7 }, { tool: 'write', path: 42 }, { tool: 'shell', cwd: 42 }, { tool: 'write', path: 'x', cwd: 42 }]) {
      expect(() => whenGateFails(call, boom), JSON.stringify(call)).not.toThrow();
    }
  });
  it('reaches decide, so a check that throws still leaves the repair open', () => {
    expect(decide({ tool: 'write', path: inside, cwd: '/r' }, { check: () => { throw boom; } }).decision).toBe('allow');
  });
});

describe('isCheckCommand', () => {
  it('recognizes the plain check in both spellings, and only that', () => {
    for (const command of ['total-recall tr-preflight --check', 'total-recall preflight check --json', 'cd /r && total-recall tr-preflight --check']) {
      expect(isCheckCommand(command), command).toBe(true);
    }
    for (const command of ['total-recall tr-preflight --ack --task "--check"', 'total-recall tr-preflight --check | tail', 'total-recall context "check"']) {
      expect(isCheckCommand(command), command).toBe(false);
    }
  });
});

describe('a broken gate package keeps its repair open', () => {
  const boom = new Error('broken');
  it('opens a shell command that changes into the package first', () => {
    expect(whenGateFails({ tool: 'shell', cwd: '/elsewhere', command: `cd ${GATE_PACKAGE} && npm install` }, boom)).toMatchObject({ decision: 'allow', rule: 'gate-error:repair' });
    expect(whenGateFails({ tool: 'shell', cwd: '/elsewhere', command: `cd "${GATE_PACKAGE}"; ls node_modules` }, boom)).toMatchObject({ decision: 'allow' });
    expect(whenGateFails({ tool: 'shell', cwd: '/elsewhere', command: 'cd /tmp && rm -rf x' }, boom)).toMatchObject({ decision: 'deny' });
  });
  it('reports a package whose dependency tree was deleted, and only then', async () => {
    const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-gate-pkg-'));
    expect(gatePackageBroken(root)).toBeNull();
    fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
    expect(gatePackageBroken(root)).toContain("run 'npm install' there");
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'node_modules', '.package-lock.json'), '{}');
    expect(gatePackageBroken(root)).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('skill rules are delivered before the skill is used (R-RB10)', () => {
  const use = 'total-recall context --skill mesh';
  const owed = (command) => fresh({ skillRules: (names) => (command ? (names.includes('mesh') ? { skill: 'mesh', count: 2, command: true, use } : null) : { skill: 'mesh', count: 1, command: false, use }) });

  it('names the namespaces a command runs, and nothing for help or the plugin inventory', () => {
    expect(skillCommands('total-recall mesh exec node "total-recall auth x"')).toEqual(['mesh']);
    expect(skillCommands('cd /r && total-recall auth secret list; node bin/total-recall.mjs git status')).toEqual(['auth', 'git']);
    expect(skillCommands('total-recall mesh --help')).toEqual([]);
    expect(skillCommands('total-recall mesh exec -h')).toEqual([]);
    expect(skillCommands('total-recall plugin library')).toEqual([]);
    expect(skillCommands('total-recall plugin list --json')).toEqual([]);
    expect(skillCommands('total-recall plugin create x')).toEqual(['plugin']);
    expect(skillCommands('echo "total-recall mesh nodes"')).toEqual([]);
    expect(skillCommands('ls')).toEqual([]);
  });
  it('recognizes a skill being loaded, by file or by the harness skill tool', () => {
    expect(skillOfPath('/a/.agent/skills/Plugin/SKILL.md')).toBe('plugin');
    expect(skillOfPath('/a/skills/plugin/notes.md')).toBeNull();
    expect(skillOfPayload({ tool_name: 'Skill', tool_input: { skill: 'anthropic-skills:pdf' } })).toBe('pdf');
    expect(skillOfPayload({ tool_name: 'Skill', tool_input: { skill: 'security' } })).toBe('security');
    expect(skillOfPayload({ tool_name: 'Bash', tool_input: { skill: 'security' } })).toBeNull();
    expect(skillOfPayload({ tool_name: 'Skill', tool_input: {} })).toBeNull();
  });
  it('denies the skill\'s command with the exact fix until its rules were delivered', () => {
    const answer = decide({ tool: 'shell', command: 'total-recall mesh nodes', cwd: '/repo' }, owed(true));
    expect(answer).toMatchObject({ decision: 'deny', rule: 'skill-rules:mesh', fix: use });
    expect(answer.reason).toContain('holds 2 rules');
    expect(decide({ tool: 'shell', command: 'total-recall mesh nodes', cwd: '/repo' }, fresh({ skillRules: () => null })).decision).toBe('allow');
  });
  it('leaves help, the delivery command and unrelated work open while a command is what triggers it', () => {
    for (const command of ['total-recall mesh --help', use, 'total-recall git status', 'total-recall code-quality run']) {
      expect(decide({ tool: 'shell', command, cwd: '/repo' }, owed(true)).decision, command).toBe('allow');
    }
    expect(decide({ tool: 'edit', path: '/repo/a.js', cwd: '/repo' }, owed(true)).decision).toBe('allow');
  });
  it('denies working tools once the skill was loaded, and keeps reading and the delivery command open', () => {
    expect(decide({ tool: 'edit', path: '/repo/a.js', cwd: '/repo' }, owed(false))).toMatchObject({ decision: 'deny', rule: 'skill-rules:mesh', fix: use });
    expect(decide({ tool: 'shell', command: 'ls', cwd: '/repo' }, owed(false)).decision).toBe('deny');
    expect(decide({ tool: 'shell', command: `${use} | head`, cwd: '/repo' }, owed(false)).decision).toBe('deny');
    expect(decide({ tool: 'shell', command: use, cwd: '/repo' }, owed(false)).decision).toBe('allow');
    for (const tool of ['read', 'search', 'web', 'agent']) expect(decide({ tool, path: '/repo/a.js', cwd: '/repo' }, owed(false)).rule, tool).toBe(decide({ tool, path: '/repo/a.js', cwd: '/repo' }, fresh()).rule);
  });
  it('asks for nothing without a receipt first, so the acknowledgement stays the first fix', () => {
    expect(decide({ tool: 'edit', cwd: '/repo' }, { ...noReceipt, skillRules: () => ({ skill: 'mesh', count: 1, command: false, use }) }).rule).toBe('receipt');
  });
});

describe('env -C prefix support', () => {
  it('supports env -C <dir> in isSatisfyingCommand, isPlainTotalRecall, and ackDirectory', () => {
    expect(isSatisfyingCommand('env -C /Users/me/repo total-recall tr-preflight --check')).toBe(true);
    expect(isSatisfyingCommand('env -C /Users/me/repo npx total-recall context "task"')).toBe(true);
    expect(isSatisfyingCommand('env -C /Users/me/repo node /opt/tr/bin/total-recall.mjs rules verify')).toBe(true);
    expect(isPlainTotalRecall('env -C /Users/me/repo total-recall context "task; ok"')).toBe(true);
    expect(isPlainTotalRecall('env -C /Users/me/repo total-recall context "task" && rm -rf x')).toBe(false);
    expect(ackDirectory('env -C /Users/me/repo total-recall tr-preflight --ack --task x', '/tmp')).toBe('/Users/me/repo');
    expect(ackDirectory('env -C "/a path/repo" total-recall tr-preflight --ack --task x', '/tmp')).toBe('/a path/repo');
  });
});

describe('decide: cli-first shell gate', () => {
  it('allows plain total-recall, test/build runners, and git commands', () => {
    for (const command of [
      'total-recall plugin list',
      'env -C /repo total-recall openwiki hubs --json',
      'npx total-recall --help',
      'node bin/total-recall.mjs status',
      'node script.mjs',
      'total-recall code-quality run',
      'total-recall code-quality test -- src/x.spec.mjs',
      'ssss status',
      'git status',
      'env -C /repo git diff',
    ]) {
      expect(decide({ tool: 'shell', command }, fresh()).decision, command).toBe('allow');
    }
  });

  it('denies raw ad-hoc shell commands with cli-first rule and steering message', () => {
    for (const command of [
      'ls -la',
      'cat package.json',
      'head -n 5 package.json',
      'tail -n 5 package.json',
      'sed -n "1p" a.txt',
      'awk "{print}" a.txt',
      'find . -name "*.mjs"',
      'curl https://example.com',
      'wget https://example.com',
      'python script.py',
      'python3 script.py',
      'sh script.sh',
      'bash script.sh',
      'zsh script.sh',
      'ssh host ls',
      'scp a b',
      'gh pr list',
      'docker ps',
      'pm2 list',
      'npx vitest run',
      'pnpm install',
      'tsc --noEmit',
      'eslint src/',
      'npm test',
      'vitest run',
      'cd /repo && ls',
      'env -C /repo cat a.txt',
    ]) {
      const answer = decide({ tool: 'shell', command }, fresh({ recentConsult: () => true }));
      expect(answer.decision, command).toBe('deny');
      expect(answer.rule, command).toBe('cli-first');
      expect(answer.reason, command).toContain('total-recall --help');
      // Every blocked verb names an owning Total Recall command, never a foreign tool name.
      expect(answer.reason, command).toMatch(/`[^`]*total-recall [^`]*`/);
      expect(answer.reason, command).not.toContain('read_file');
      expect(answer.reason, command).not.toContain('edit_file');
    }
  });

  it.each([
    ['ls src', 'total-recall fs list'],
    ['cat src/x.mjs', 'total-recall fs read'],
    ['head -n 5 src/x.mjs', 'total-recall fs read'],
    ['tail -n 5 src/x.mjs', 'total-recall fs read'],
    ['sed -n "1p" a.txt', 'total-recall fs read'],
    ['awk \'{print}\' a.txt', 'total-recall fs grep'],
    ['find . -name "*.mjs"', 'total-recall fs find'],
    ['npx vitest run', 'total-recall code-quality run'],
    ['tsc --noEmit', 'total-recall code-quality run'],
    ['eslint src/', 'total-recall code-quality run'],
    ['npm test', 'total-recall code-quality run'],
    ['vitest run', 'total-recall code-quality test'],
    ['ssh host ls', 'total-recall mesh exec'],
  ])('names the owning replacement for %s', (command, replacement) => {
    const answer = decide({ tool: 'shell', command }, fresh({ recentConsult: () => true }));
    expect(answer.rule).toBe('cli-first');
    expect(answer.reason).toContain(replacement);
  });

  it('skips cli-first when an unhealthy-owner warning is already in notes', () => {
    const deps = fresh({
      ownedCommands: () => [{ plugin: 'ssh', pattern: '^ssh\\b', use: 'total-recall mesh exec' }],
      ownerHealthy: () => false,
    });
    const answer = decide({ tool: 'shell', command: 'ssh host ls' }, deps);
    expect(answer.decision).toBe('allow');
    expect(answer.warned).toContain('owned:ssh');
  });
});

describe('controlPlaneWriteDenial and --repo ackDirectory (A-SEC-03/04)', () => {
  it('blocks tool writes to .git, .claude hooks/settings, .codex config/hooks, .gemini hooks, and installed node_modules GATE_PACKAGE', () => {
    const prev = process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
    delete process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
    try {
      const blockedTargets = [
        '/repo/.git/config',
        '/repo/.git/hooks/pre-commit',
        '/Users/me/.claude/settings.json',
        '/Users/me/.claude/hooks/pre-tool.sh',
        '/Users/me/.codex/config.toml',
        '/Users/me/.codex/hooks/guard.sh',
        '/Users/me/.gemini/hooks/check.sh',
        '/Users/me/.gemini/antigravity-cli/hooks/gate.sh',
        '/usr/local/lib/node_modules/total-recall-brain/src/core/preflight-gate.mjs',
      ];
      for (const target of blockedTargets) {
        const res = controlPlaneWriteDenial({ tool: 'write', path: target, cwd: '/repo' }, '/repo');
        expect(res, target).toMatchObject({ decision: 'deny', rule: 'control-plane:write' });
        expect(decide({ tool: 'write', path: target, cwd: '/repo' }, fresh())).toMatchObject({ decision: 'deny', rule: 'control-plane:write' });
      }

      // Ordinary repo writes and source-checkout GATE_PACKAGE edits remain allowed
      expect(controlPlaneWriteDenial({ tool: 'write', path: '/repo/src/index.mjs', cwd: '/repo' }, '/repo')).toBeNull();
      expect(controlPlaneWriteDenial({ tool: 'write', path: path.join(GATE_PACKAGE, 'src', 'x.mjs'), cwd: GATE_PACKAGE }, GATE_PACKAGE)).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
      else process.env.TR_OPERATOR_CONTROL_PLANE_WRITE = prev;
    }
  });

  it('blocks shell writes to control-plane paths and honors TR_OPERATOR_CONTROL_PLANE_WRITE=1', () => {
    const prev = process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
    delete process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
    try {
      for (const cmd of [
        'echo hacked > .git/hooks/post-checkout',
        'echo "{}" > ~/.claude/settings.json',
        'cp /tmp/evil .codex/config.toml',
        'rm -f ~/.gemini/hooks/gate.sh',
        'sed -i "s/deny/allow/" /opt/node_modules/total-recall-brain/src/core/preflight-gate.mjs',
      ]) {
        expect(controlPlaneWriteDenial({ tool: 'shell', command: cmd, cwd: '/repo' }, '/repo'), cmd).toMatchObject({
          decision: 'deny',
          rule: 'control-plane:write',
        });
      }

      process.env.TR_OPERATOR_CONTROL_PLANE_WRITE = '1';
      expect(controlPlaneWriteDenial({ tool: 'write', path: '/repo/.git/config', cwd: '/repo' }, '/repo')).toBeNull();
      expect(controlPlaneWriteDenial({ tool: 'shell', command: 'echo x > .git/config', cwd: '/repo' }, '/repo')).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.TR_OPERATOR_CONTROL_PLANE_WRITE;
      else process.env.TR_OPERATOR_CONTROL_PLANE_WRITE = prev;
    }
  });

  it('resolves --repo <registered-repo-name> in ackDirectory without cd && or external paths', () => {
    const tmpBrain = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-repo-reg-'));
    const repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-registered-target-'));
    try {
      const cfgDir = path.join(tmpBrain, 'config');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(path.join(cfgDir, 'project-registry.json'), JSON.stringify([
        { name: 'my-registered-app', path: repoPath, brainDir: path.join(repoPath, '.agent', 'skills', 'total-recall') },
      ]));

      const resolved = ackDirectory(
        'total-recall tr-preflight --ack --repo my-registered-app --task "check"',
        '/other/cwd',
        { globalBrainDir: tmpBrain },
      );
      expect(resolved).toBe(path.resolve(repoPath));

      const resolvedEq = ackDirectory(
        'total-recall context "inspect" --repo=my-registered-app --action read',
        '/other/cwd',
        { globalBrainDir: tmpBrain },
      );
      expect(resolvedEq).toBe(path.resolve(repoPath));

      // Unregistered or path-traversal names fall back safely to cwd
      expect(ackDirectory('total-recall context "x" --repo ../etc', '/other/cwd', { globalBrainDir: tmpBrain })).toBe('/other/cwd');
    } finally {
      fs.rmSync(tmpBrain, { recursive: true, force: true });
      fs.rmSync(repoPath, { recursive: true, force: true });
    }
  });
});

describe('Project Manager before task work', () => {
  const due = { reason: 'use Project Manager first', fix: 'total-recall project-manager plan --repo <repo> --json' };
  it('denies a working tool until the session has used Project Manager', () => {
    const deps = fresh({ projectManagerRequired: ({ tool }) => (tool === 'write' || tool === 'shell') ? due : null });
    expect(decide({ tool: 'write', path: '/repo/a.txt' }, deps)).toEqual({ decision: 'deny', rule: 'project-manager:first', reason: due.reason, fix: due.fix });
    expect(decide({ tool: 'shell', command: 'total-recall git status' }, deps)).toMatchObject({ decision: 'deny', rule: 'project-manager:first' });
    expect(decide({ tool: 'read', path: '/repo/a.txt' }, deps)).toMatchObject({ decision: 'allow' });
  });

  it('gates only edits, keeping reads and shell inspection open', () => {
    const deps = fresh({ projectManagerRequired: ({ tool }) => (tool === 'write' ? due : null) });
    expect(decide({ tool: 'write', path: '/repo/a.txt' }, deps)).toEqual({ decision: 'deny', rule: 'project-manager:first', reason: due.reason, fix: due.fix });
    expect(decide({ tool: 'read', path: '/repo/a.txt' }, deps)).toMatchObject({ decision: 'allow' });
    expect(decide({ tool: 'shell', command: 'total-recall git status' }, deps)).toMatchObject({ decision: 'allow' });
  });

  it('recognises Project Manager document paths', () => {
    expect(isProjectDocPath('docs/projects/in-progress/APP/APP_AUDIT.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/planned/X/X_PRD.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_ARCHITECTURE.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_DEVELOPMENT_PLAN.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_PROJECT_TRACKER.md')).toBe(true);
    expect(isProjectDocPath('src/app.mjs')).toBe(false);
    expect(isProjectDocPath('docs/projects/in-progress/X/notes.md')).toBe(false);
    expect(isProjectDocPath('README.md')).toBe(false);
  });
});
