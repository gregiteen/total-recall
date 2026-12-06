import fs from 'node:fs';
import { atomicWrite } from './vault-files.mjs';

const hooks = [
  ['SessionStart', 'startup|resume|fork', 'total-recall preflight session-start --harness codex --codex-delivery'],
  ['PostToolUse', 'Bash', 'total-recall preflight codex-ack-post --harness codex'],
];

/** Add the Core callbacks without replacing the existing trusted Codex gate. */
export function installCodexDeliveryHooks(settings, { dryRun = false, remove = false } = {}) {
  if (!settings || !fs.existsSync(settings)) return [];
  const config = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const entries = config.hooks || {};
  const gate = entries.PreToolUse || [];
  if (!remove && gate.some(group => group.hooks?.some(hook => hook.command?.includes('codex-rule-delivery-hook.mjs')))) {
    return [];
  }
  const changes = [];
  for (const [event, matcher, command] of hooks) {
    const groups = entries[event] || [];
    if (!Array.isArray(groups)) throw new Error(`Invalid Codex ${event} hooks in ${settings}`);
    const owned = hook => hook.type === 'command' && hook.command === command;
    const exists = groups.some(group => group.hooks?.some(owned));
    if (remove && exists) {
      entries[event] = groups.flatMap(group => {
        if (!group.hooks?.some(owned)) return [group];
        const kept = group.hooks.filter(hook => !owned(hook));
        return kept.length ? [{ ...group, hooks: kept }] : [];
      });
    } else if (!remove && !exists) {
      entries[event] = [...groups, { matcher, hooks: [{ type: 'command', command, timeout: 10 }] }];
    } else continue;
    changes.push(`Core Codex ${event} delivery hook`);
  }
  if (changes.length && !dryRun) atomicWrite(settings, JSON.stringify({ ...config, hooks: entries }, null, 2) + '\n');
  return changes;
}
