import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPreflightSwitch, setPreflightSwitch, preflightSwitchFile, disabledNotice } from './preflight-switch.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tr-preflight-switch-'));

test('default is enabled: no file means the gate enforces', () => {
  assert.deepEqual(readPreflightSwitch(tmp()), { disabled: false });
});

test('setPreflightSwitch(true) disables; false enables again', () => {
  const brain = tmp();
  const on = setPreflightSwitch(true, { brainDir: brain, reason: 'fixing', now: 1000 });
  assert.equal(on.disabled, true);
  assert.equal(on.reason, 'fixing');
  assert.deepEqual(readPreflightSwitch(brain), { disabled: true, reason: 'fixing', at: new Date(1000).toISOString() });
  setPreflightSwitch(false, { brainDir: brain });
  assert.deepEqual(readPreflightSwitch(brain), { disabled: false });
});

test('an unreadable or malformed switch file leaves the gate enabled', () => {
  const brain = tmp();
  fs.mkdirSync(path.dirname(preflightSwitchFile(brain)), { recursive: true });
  fs.writeFileSync(preflightSwitchFile(brain), '{not json');
  assert.deepEqual(readPreflightSwitch(brain), { disabled: false });
  fs.writeFileSync(preflightSwitchFile(brain), JSON.stringify({ disabled: 'yes' }));
  assert.deepEqual(readPreflightSwitch(brain), { disabled: false });
});

test('the disabled notice names the reason and the re-enable command', () => {
  assert.match(disabledNotice({ disabled: true, reason: 'x' }), /disabled by the operator \(x\)/);
  assert.match(disabledNotice({ disabled: true, reason: 'x' }), /preflight enable/);
});
