import fs from 'node:fs';
import { atomicWrite } from './vault-files.mjs';

const hooks = [
  ['SessionStart', 'startup|resume|fork', 'total-recall preflight session-start --harness codex --codex-delivery'],
  ['PostToolUse', 'Bash', 'total-recall preflight codex-ack-post --harness codex'],
];
const pilotCallbacks = { PreToolUse: 'gate', SessionStart: 'session-start', PostToolUse: 'codex-ack-post' };

function isPilotCallback(hook, operation) {
  return hook?.type === 'command' && typeof hook.command === 'string' &&
    /(?:^|[/'"\s])codex-rule-delivery-hook\.mjs['"]?\s/.test(hook.command) &&
    (hook.command.endsWith(` '${operation}'`) || hook.command.endsWith(` "${operation}"`) ||
      hook.command.endsWith(` ${operation}`));
}

/** Add the Core callbacks without replacing the existing trusted Codex gate. */
export function installCodexDeliveryHooks(settings, { dryRun = false, remove = false } = {}) {
  if (!settings || !fs.existsSync(settings)) return [];
  const config = JSON.parse(fs.readFileSync(settings, 'utf8'));
  const entries = config.hooks || {};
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
  if (!remove && entries.PreToolUse?.some(group => group.hooks?.some(hook =>
    hook.type === 'command' && hook.command === 'total-recall preflight gate --harness codex'))) {
    for (const [event, operation] of Object.entries(pilotCallbacks)) {
      const groups = entries[event] || [];
      if (!groups.some(group => group.hooks?.some(hook => isPilotCallback(hook, operation)))) continue;
      entries[event] = groups.flatMap(group => {
        const kept = group.hooks?.filter(hook => !isPilotCallback(hook, operation));
        return kept?.length === 0 ? [] : [{ ...group, hooks: kept }];
      });
      changes.push(`Migrated scoped Codex ${event} delivery hook to Core`);
    }
  }
  if (changes.length && !dryRun) atomicWrite(settings, JSON.stringify({ ...config, hooks: entries }, null, 2) + '\n');
  return changes;
}
