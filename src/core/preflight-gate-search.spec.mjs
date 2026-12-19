import os from 'node:os';
import { ENTRY_BLOCK } from './surface.mjs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { decide, isBlockedGrep, searchEquivalent, shellCommands } from './preflight-gate.mjs';

// The gate refused `grep`, `rg` and `ag`, but matched them after blanking every
// quoted string, so a search written as a quoted program went straight
// through. On 2026-11-29 an agent did exactly that right after `grep` was
// refused: the first four cases below are the commands it ran.
const tmp = (name) => path.join(os.tmpdir(), name);
const trackedSearch = "total-recall git -c grep.fallbackToNoIndex=false grep --no-color --no-textconv --no-recurse-submodules -n -i -I -F -e 'Mixed Case' -- docs";

describe('tracked text search through the Git owner', () => {
  it('publishes the same standalone rule for both owners', () => {
    expect(ENTRY_BLOCK).toContain('Do not pipe, chain or redirect');
    expect(ENTRY_BLOCK).toContain('also standalone');
    expect(ENTRY_BLOCK).toContain('preflight status');
    expect(ENTRY_BLOCK).not.toContain('display filter');
    expect(decide(shell(trackedSearch + ' | head -3'), consulted).decision).toBe('deny');
  });
  const fresh = { check: () => ({ ok: true, problems: [] }) };
  const consulted = { ...fresh, recentConsult: () => true };
  const shell = (command) => ({ tool: 'shell', command });

  it('requires a receipt and a recent consultation before allowing the search', () => {
    expect(decide(shell(trackedSearch), { check: () => ({ ok: false, problems: [] }) }).rule).toBe('receipt');
    expect(decide(shell(trackedSearch), fresh).rule).toBe('sweep');
    expect(decide(shell(trackedSearch), consulted).decision).toBe('allow');
    expect(decide(shell(trackedSearch.replace('Mixed Case', 'literal $(text); extra')), consulted).decision).toBe('allow');
  });

  it.each([
    trackedSearch.replace('total-recall git', 'git'),
    trackedSearch.replace(' -c grep.fallbackToNoIndex=false', ''),
    trackedSearch.replace('-n -i', '--no-index -n -i'),
    trackedSearch.replace("'Mixed Case'", '"$(grep needle docs/file)"'),
    trackedSearch.replace("'Mixed Case'", '"$@"'),
    trackedSearch.replace('Mixed Case', 'Mixed\nCase'),
    trackedSearch.replace(' -- docs', ' HEAD -- docs'),
    `${trackedSearch} | grep needle`,
    `${trackedSearch} > matches.txt`,
    `total-recall mesh exec build-box '${trackedSearch.replaceAll("'", '"')}'`,
  ])('refuses an unrestricted or composed invocation: %s', (command) => {
    expect(decide(shell(command), consulted)).toMatchObject({ decision: 'deny', rule: 'grep' });
  });

  it('admits the documented usage form exactly as the denial prints it', () => {
    expect(decide(shell(trackedSearch), consulted).decision).toBe('allow');
    // The handoff 2026-12-19 bug: the printed form was refused. It must pass.
    const printed = "total-recall git -c grep.fallbackToNoIndex=false grep --no-color --no-textconv --no-recurse-submodules -n -i -I -F -e '<text>' -- [paths]";
    expect(decide(shell(printed), consulted).decision).toBe('allow');
    expect(decide(shell(`${trackedSearch.replace("'Mixed Case'", "'one' -e 'two'")}`), consulted).decision).toBe('allow');
  });

  it('admits the owning fs grep form, and refuses all composition', () => {
    expect(decide(shell('total-recall fs grep needle src'), consulted).decision).toBe('allow');
    expect(decide(shell('total-recall fs grep "a b" src docs'), consulted).decision).toBe('allow');
    for (const piped of [
      'total-recall fs grep x | head -3',
      'total-recall fs grep x | wc -l',
      'total-recall fs grep x | sort',
      'total-recall fs grep x | uniq -c',
      'total-recall fs grep x | tail -5',
      'cd /repo && total-recall fs grep x | head -3',
    ]) expect(decide(shell(piped), consulted).decision, piped).toBe('deny');
    // Chaining, redirects and non-filter pipes are still refused.
    expect(decide(shell('total-recall fs grep x; ls'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep x && ls'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep x > out.txt'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep x | sh'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep x | head -3 | cat'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep x | xargs rm'), consulted).decision).toBe('deny');
    expect(decide(shell('total-recall fs grep needle src'), fresh).rule).toBe('sweep');
  });

  it('admits the owning fs grep form under the standard cd and env -C repository prefixes', () => {
    // Agents pick the repository with `cd <dir> && total-recall ...` (the same prefix
    // isPlainTotalRecall allows). The gate denied that shape on 2026-12-19 because the
    // owner-search guard demanded the command start with `total-recall`.
    expect(decide(shell('cd /repo/example.test && total-recall fs grep needle src'), consulted).decision).toBe('allow');
    expect(decide(shell('cd "/repo with space" && total-recall fs grep "a b" src docs'), consulted).decision).toBe('allow');
    expect(decide(shell("cd '/repo' && total-recall fs grep needle src"), consulted).decision).toBe('allow');
    expect(decide(shell('env -C /repo/example.test total-recall fs grep needle src'), consulted).decision).toBe('allow');
    expect(decide(shell('cd /repo/example.test && total-recall fs grep -n needle src'), consulted).decision).toBe('allow');
    // Nothing else may be chained before or after the prefix.
    expect(decide(shell('cd /repo && total-recall fs grep x | head -3'), consulted).decision).toBe('deny');
    expect(decide(shell('cd /repo && total-recall fs grep x; ls'), consulted).decision).toBe('deny');
    expect(decide(shell('cd /repo && total-recall fs grep x && ls'), consulted).decision).toBe('deny');
    expect(decide(shell('cd /repo && total-recall fs grep $(cat x) src'), consulted).decision).toBe('deny');
    expect(decide(shell('cd /repo && total-recall fs grep needle src'), fresh).rule).toBe('sweep');
  });

  it('teaches the standalone form when an owner search is refused for being composed', () => {
    // Greg's question 2026-12-19: "HOW IS ANOTHER AGENT GOING TO KNOW NOT TO PIPE IT FIRST" —
    // the denial recommended `total-recall fs grep "<text>" [paths]` and said nothing about the
    // pipe being the reason, so an agent read the recommendation as satisfied by its piped line.
    for (const command of [
      'total-recall fs grep x | head -3',
      'total-recall fs grep x | sh',
      'cd /repo && total-recall fs grep x | head -3 | cat',
      'total-recall fs grep x; ls',
      'cd /repo && total-recall fs grep needle src && ls',
      'total-recall fs grep needle src > out.txt',
    ]) {
      const answer = decide(shell(command), consulted);
      expect(answer.decision, command).toBe('deny');
      expect(answer.rule, command).toBe('grep');
      expect(answer.reason, command).toContain('on its own line');
      expect(answer.reason, command).toContain('no `|`, `;`, `&&` or redirect');
    }
    // A plain raw grep keeps the short recommendation: there is no composed owner call to explain.
    expect(decide(shell('grep -n needle src'), consulted).reason).not.toContain('on its own line');
  });

  it('names the admitted command in raw search denials', () => {
    expect(decide(shell('grep -in needle docs/file'), consulted).reason)
      .toContain(trackedSearch.replace("'Mixed Case' -- docs", "'<text>' -- [paths]"));
  });

  it('every denial prints a fix that the gate itself allows', () => {
    // A denial whose fix is refused is a retry loop (1,251 grep->grep pairs in the log).
    // `decide` returns `fix` for each branch; run it back through the same gate state.
    const cases = [
      ['grep -in needle docs/file', consulted],
      ['ls src', consulted],
      ['cat package.json', consulted],
      ['find . -name "*.mjs"', consulted],
      ['npx vitest run', consulted],
      ['ssh host ls', consulted],
    ];
    for (const [command, deps] of cases) {
      const answer = decide(shell(command), deps);
      expect(answer.decision, command).toBe('deny');
      expect(answer.fix, command).toBeTruthy();
      // The fix may be a placeholder (`<path>`); with concrete placeholders replaced, the gate
      // must not deny the fix as `grep` or `cli-first`. Receipt-only fixes are verified elsewhere.
      const fix = String(answer.fix).replace(/<[^>]+>/g, 'x').replace(/\[paths\]/g, 'src');
      const again = decide(shell(fix), deps);
      expect(again.decision, `${command} -> ${fix}`).toBe('allow');
    }
  });
});

describe('shellCommands', () => {
  it('reads each command with its literal words and heredoc body', () => {
    expect(shellCommands(`cd /repo && awk '/x/{print}' f | head -3; echo "a b"`).map((c) => c.words)).toEqual([
      ['cd', '/repo'], ['awk', '/x/{print}', 'f'], ['head', '-3'], ['echo', 'a b'],
    ]);
    const [command] = shellCommands("python3 - <<'EOF'\nprint(1)\nEOF\n");
    expect(command).toEqual({ words: ['python3', '-'], heredoc: 'print(1)\n' });
  });
});

describe('searchEquivalent: refused', () => {
  it.each([
    ["node -e \"const s=require('fs').readFileSync('src/x.mjs','utf8').split('\\n');s.forEach((l,i)=>{if(/function writeRecord/.test(l))console.log(i+1, l)})\""],
    ["awk '/validator/{print FILENAME\":\"FNR\": \"$0}' scripts/record.mjs"],
    ["sed -n '/^ℹ tests/,/^ℹ fail/p' baseline.log"],
    ['total-recall git -C /repo log -S "ensureRequiredPlugins(" --name-only'],
    ['ls src/core | sed -n \'/preflight/p\''],
    ["git log -G'pattern' --oneline"],
    ['git diff --pickaxe-regex -S"x"'],
    ["perl -ne 'print if /needle/' file.txt"],
    ["python3 -c \"import re,sys; [print(l) for l in open('f') if re.search('x', l)]\""],
    ["python3 - <<'EOF'\nfor line in open('f'):\n    if 'needle' in line: print(line)\nEOF\n"],
    ["sh -c 'awk \"/x/\" file'"],
    ["bash -c \"grep -rn needle .\""],
    ["find . -name '*.mjs' -exec sed -n '/needle/p' {} +"],
    ["find src -type f | xargs awk '/needle/'"],
    ['ack needle src'],
    ['zgrep needle logs.gz'],
    ['ugrep -r needle .'],
    ["env LC_ALL=C awk '$0 ~ /x/' f"],
    ["cat f | node -e \"process.stdin.on('data',d=>{for(const l of String(d).split('\\n'))if(l.includes('x'))console.log(l)})\""],
    ["sed -n 's/^version: //p' SKILL.md"],
    // WA-05: a search sent to a node, including this host, is still a search.
    ["total-recall mesh exec build-box 'grep -rn TODO /repo'"],
    ["total-recall mesh exec web-1 --timeout 90 'ls; sed -n \"/app-dashboard/p\" /etc/x'"],
    ["total-recall mesh exec web-1 --json -- awk '/needle/' /opt/f"],
    ["total-recall mesh ssh web-1 'awk \"/x/\" f'"],
    ["ssh root@host 'grep -r x /opt'"],
    ["ssh -i ~/.ssh/k -o BatchMode=yes -p 2222 root@host \"node -e \\\"const s=require('fs').readFileSync('f','utf8');console.log(s.indexOf('x'))\\\"\""],
  ])('%s', (command) => {
    expect(searchEquivalent(command)).not.toBeNull();
    expect(isBlockedGrep(command)).toBe(true);
  });

  it('reads a script written to a temporary directory before running it', () => {
    const file = tmp('tr-search-fixture.mjs');
    const readFile = (target) => (target === file
      ? "import fs from 'node:fs'; for (const l of fs.readFileSync(process.argv[2],'utf8').split('\\n')) if (l.includes(process.argv[3])) console.log(l);"
      : null);
    expect(searchEquivalent(`node ${file} src/a.mjs needle`, { readFile })).toContain('temporary');
  });
});

describe('searchEquivalent: allowed', () => {
  it.each([
    ["awk '{print $2}' file"],
    ["awk -F, 'NR==5' data.csv"],
    ['sed -n \'1,40p\' notes.md'],
    ["sed 's/old/new/' file > out"],
    ["sed -i '' 's/^- \\[ \\] NR-1:/- [x] NR-1:/' tracker.md"],
    ['git log --oneline -12'],
    ['git commit -S -m "signed"'],
    ['git log --graph --stat'],
    ['node --check src/cli/mesh.mjs'],
    ['node scripts/check-audit.mjs docs/projects'],
    ["node -e \"console.log(require('./package.json').version)\""],
    ["cat package.json | node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).version))\""],
    ["python3 - \"$F\" <<'EOF'\nimport sys\np = sys.argv[1]\ns = open(p).read()\nassert 'anchor' in s\nopen(p, 'w').write(s.replace('a', 'b'))\nEOF\n"],
    ["perl -pi -e 's/a/b/' file"],
    // One value out of structured output is not a search (refused by 3.52.4).
    ["total-recall mesh job box 1-a --json | node -e \"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const t=JSON.parse(s).log_tail;console.log(JSON.parse(t.slice(t.indexOf('{'))).failed)})\""],
    ["node -e \"const p=require('./package.json');console.log(p.name.startsWith('@')?p.name.split('/')[1]:p.name)\""],
    ["perl -0pi -e 's/(\\| WA-04 \\|[^\\n]*\\n)/$1run on <node>\\n/' doc.md"],
    ["perl -i -0pe 's/a/b/' file"],
    ["total-recall mesh exec web-1 'ls -la /opt; df -h'"],
    ["total-recall mesh exec web-1 --timeout 60 'systemctl status nginx --no-pager'"],
    ["ssh root@host 'uptime'"],
    ["git commit -m 'stop using grep -r in docs'"],
    ['tail -5 build.log'],
    ['npm test'],
    ["echo 'grep is only a word here'"],
  ])('%s', (command) => {
    expect(searchEquivalent(command)).toBeNull();
  });

  it('never inspects a script outside a temporary directory', () => {
    const readFile = () => "for (const l of require('fs').readFileSync('x','utf8').split('\\n')) if (l.includes('y')) console.log(l)";
    const script = path.join(path.parse(os.tmpdir()).root, 'workspace', 'scripts', 'report.mjs');
    expect(searchEquivalent(`node ${script}`, { readFile })).toBeNull();
  });
});

describe('decide: search equivalents', () => {
  const fresh = { check: () => ({ ok: true, problems: [] }) };

  it('denies an equivalent and names what it does', () => {
    const answer = decide({ tool: 'shell', command: "awk '/needle/' src/a.mjs", cwd: '/repo' }, fresh);
    expect(answer).toMatchObject({ decision: 'deny', rule: 'grep' });
    expect(answer.reason).toContain('searches text the way `grep` does');
    expect(answer.reason).toContain('`awk` matches a pattern');
  });

  it('keeps the original message for grep itself', () => {
    const answer = decide({ tool: 'shell', command: 'grep -rn needle .', cwd: '/repo' }, fresh);
    expect(answer.reason).toContain('`grep`/`rg`/`ag` is blocked');
  });

  it('allows ordinary work', () => {
    expect(decide({ tool: 'shell', command: 'node --check src/cli/mesh.mjs', cwd: '/repo' }, fresh).decision).toBe('allow');
  });
});
