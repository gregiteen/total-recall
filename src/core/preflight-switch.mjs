/**
 * Operator switch for the preflight gate, for testing and iteration.
 *
 * The gate stays installed in every harness, but the operator can pause it while the
 * system is being fixed: `total-recall preflight disable` makes the gate allow every
 * call in every harness until `total-recall preflight enable`. This is not an
 * uninstall — the hooks remain, and removing them is still `total-recall uninstall` —
 * and it is never silent: the state is recorded with who/when/why and every gate call
 * prints a one-line notice while disabled.
 *
 * Default is enabled (the gate enforces). A missing or unreadable file means enabled.
 */
import fs from 'node:fs';
import path from 'node:path';
import { globalBrainDirFor } from './brain-registry.mjs';

export function preflightSwitchFile(brainDir = globalBrainDirFor()) {
  return path.join(brainDir, 'config', 'preflight.json');
}

/** Read the operator switch. Missing/unreadable/invalid => enabled (the gate enforces). */
export function readPreflightSwitch(brainDir = globalBrainDirFor()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(preflightSwitchFile(brainDir), 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { disabled: false };
    if (parsed.disabled !== true) return { disabled: false };
    return {
      disabled: true,
      reason: typeof parsed.reason === 'string' ? parsed.reason : null,
      at: typeof parsed.at === 'string' ? parsed.at : null,
    };
  } catch {
    return { disabled: false };
  }
}

/** Operator control: true disables the gate for every harness; false enables it again. */
export function setPreflightSwitch(disabled, { reason = null, brainDir = globalBrainDirFor(), now = Date.now() } = {}) {
  const file = preflightSwitchFile(brainDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = disabled
    ? { disabled: true, reason: reason || null, at: new Date(now).toISOString() }
    : { disabled: false, at: new Date(now).toISOString() };
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  return next;
}

/** The one-line notice every gate call prints while the operator switch is on. */
export function disabledNotice(state) {
  return `TR-PREFLIGHT gate is disabled by the operator${state?.reason ? ` (${state.reason})` : ''}; allowing this call. Re-enable with: total-recall preflight enable`;
}
