import { it, expect } from 'vitest';
import { loadGateAdapters } from './harness-hooks.mjs';
import { decide } from './preflight-gate.mjs';

// Optional inventory replay against the local plugin set. No native host, install or model calls.
function payload(id, command) {
  switch (id) {
    case 'agy': return { toolCall: { name: 'run_command', args: { CommandLine: command } } };
    case 'codex': return { tool_name: 'exec_command', tool_input: { cmd: command } };
    case 'openclaw': return { toolName: 'exec', params: { command } };
    case 'pi': return { toolName: 'bash', input: { command } };
    case 'cline': return { toolName: 'execute_command', input: { command } };
    case 'cursor': return { hook_event_name: 'beforeShellExecution', command };
    default: return { tool_name: 'Bash', tool_input: { command } };
  }
}

it.runIf(process.env.TR_REPLAY_GATE_ADAPTERS === '1')('replays owner, denial and repair through installed adapters', async () => {
  const root = process.env.TR_REPLAY_PLUGIN_ROOT;
  const { adapters, failures } = await loadGateAdapters(process.cwd(), { pluginDirs: root ? [root] : undefined });
  expect(adapters, failures.join(', ')).toBeTruthy();
  const ids = adapters.list().map(a => a.id);
  expect(ids.length).toBeGreaterThan(0);
  const expectedIds = process.env.TR_EXPECT_GATE_IDS?.split(',').sort();
  if (expectedIds) expect([...ids].sort()).toEqual(expectedIds);
  for (const id of ids) {
    for (const [command, fresh, expected] of [
      ['ls', true, 'deny'],
      ['total-recall fs list', true, 'allow'],
      ['total-recall preflight status', false, 'allow'],
      ['total-recall fs grep needle src | head', true, 'deny'],
      ['cd /repo && total-recall fs grep needle src', true, 'allow'],
    ]) {
      const label = id + ' ' + command;
      let answer;
      const out = await adapters.get(id).run({
        stdin: payload(id, command),
        decideWith(call) {
          expect(call, label).toMatchObject({ tool: 'shell', command });
          answer = decide(call, { check: () => ({ ok: fresh, problems: fresh ? [] : ['missing'] }), recentConsult: () => true });
          return answer;
        },
      });
      expect(answer?.decision, label).toBe(expected);
      const native = out.stdout ? JSON.parse(out.stdout) : {};
      const blocked = native.block || native.cancel || [native.decision, native.permission, native.action,
        native.hookSpecificOutput?.permissionDecision].some(value => ['block', 'deny'].includes(value));
      expect(Boolean(blocked), label).toBe(expected === 'deny');
      if (expected === 'allow') expect(out.exitCode, label).toBe(0);
      if (command === 'ls') expect(out.stdout, label).toContain('total-recall fs list');
    }
  }
}, 20000);
