/**
 * Reusable Harness Plugin Kit for per-harness Total Recall plugins (`tr-plugin-<harness>`).
 *
 * Provides:
 * - Atomic, schema-validated per-harness preferences storage
 * - Named reusable workflows storage (prompts, models, flags, steps, tags)
 * - Standard structured JSON CLI handler (`status`, `setup`, `verify`, `preferences`, `workflows`)
 *
 * Pure Node built-ins so any `tr-plugin-<harness>` can vendor or import it with zero extra dependencies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function harnessStateDir(harnessId, env = process.env) {
  if (env.TR_HARNESS_STATE_DIR) return path.resolve(env.TR_HARNESS_STATE_DIR, harnessId);
  const agentDir = env.AGENT_DIR || path.join(os.homedir(), '.agent');
  return path.join(agentDir, 'skills', 'total-recall', 'config', 'harness-plugins', harnessId);
}

/** Per-harness plugin status store (enabled/disabled, plan, last observed quota). */
export function createHarnessStatusStore(harnessId, { stateDir } = {}) {
  const dir = stateDir || harnessStateDir(harnessId);
  const filePath = path.join(dir, 'status.json');
  function read() {
    const saved = readJsonSafe(filePath, {});
    return {
      harness: harnessId,
      enabled: saved.enabled !== false,
      plan: saved.plan ?? null,
      quota: saved.quota ?? null,
      updatedAt: saved.updatedAt ?? null,
      path: filePath,
    };
  }
  function write(patch = {}) {
    const current = readJsonSafe(filePath, {});
    const next = {
      harness: harnessId,
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled !== false,
      plan: patch.plan !== undefined ? patch.plan : (current.plan ?? null),
      quota: patch.quota !== undefined ? patch.quota : (current.quota ?? null),
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(filePath, next);
    return { ...next, path: filePath };
  }
  return { filePath, read, write };
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function coercePreferenceValue(field, rawValue) {
  if (rawValue === undefined || rawValue === null) return undefined;
  if (field.type === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue;
    if (rawValue === 'true' || rawValue === '1') return true;
    if (rawValue === 'false' || rawValue === '0') return false;
    throw new Error(`Preference "${field.name}" must be a boolean`);
  }
  if (field.type === 'number') {
    const n = Number(rawValue);
    if (!Number.isFinite(n)) throw new Error(`Preference "${field.name}" must be a finite number`);
    return n;
  }
  if (field.type === 'string[]') {
    if (Array.isArray(rawValue)) return rawValue.map(String);
    return String(rawValue).split(',').map(s => s.trim()).filter(Boolean);
  }
  const str = String(rawValue);
  if (Array.isArray(field.enum) && field.enum.length && !field.enum.includes(str)) {
    throw new Error(`Preference "${field.name}" must be one of: ${field.enum.join(', ')}`);
  }
  return str;
}

export function createPreferencesStore(harnessId, schema = [], { stateDir } = {}) {
  const dir = stateDir || harnessStateDir(harnessId);
  const filePath = path.join(dir, 'preferences.json');
  const fields = new Map((schema || []).map(f => [f.name, f]));

  function defaults() {
    const out = {};
    for (const f of schema || []) {
      if (f.default !== undefined) out[f.name] = f.default;
    }
    return out;
  }

  function read() {
    const saved = readJsonSafe(filePath, { values: {}, updatedAt: null });
    return {
      harness: harnessId,
      path: filePath,
      values: { ...defaults(), ...(saved.values || {}) },
      overrides: saved.values || {},
      updatedAt: saved.updatedAt || null,
      schema: schema || [],
    };
  }

  function set(key, rawValue) {
    const field = fields.get(key);
    if (!field) {
      throw new Error(`Unknown preference "${key}" for ${harnessId}. Allowed: ${[...fields.keys()].join(', ') || '(none)'}`);
    }
    const value = coercePreferenceValue(field, rawValue);
    const saved = readJsonSafe(filePath, { values: {}, updatedAt: null });
    const next = {
      harness: harnessId,
      values: { ...(saved.values || {}), [key]: value },
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(filePath, next);
    return read();
  }

  function reset(key) {
    const saved = readJsonSafe(filePath, { values: {}, updatedAt: null });
    const nextValues = { ...(saved.values || {}) };
    if (key) {
      delete nextValues[key];
    } else {
      for (const k of Object.keys(nextValues)) delete nextValues[k];
    }
    writeJsonAtomic(filePath, { harness: harnessId, values: nextValues, updatedAt: new Date().toISOString() });
    return read();
  }

  return { filePath, read, set, reset };
}

export function createWorkflowsStore(harnessId, { stateDir } = {}) {
  const dir = stateDir || harnessStateDir(harnessId);
  const filePath = path.join(dir, 'workflows.json');

  function loadAll() {
    const saved = readJsonSafe(filePath, { workflows: {} });
    return saved && typeof saved.workflows === 'object' ? saved.workflows : {};
  }

  function list() {
    const all = loadAll();
    return Object.values(all).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  function get(id) {
    if (!id || !SLUG_RE.test(String(id))) throw new Error(`Invalid workflow id: ${id}`);
    return loadAll()[String(id)] || null;
  }

  function save({ id, name, description = '', prompt = '', model = null, flags = [], steps = [], tags = [] }) {
    if (!id || !SLUG_RE.test(String(id))) throw new Error(`Invalid workflow id: ${id}`);
    if (!prompt && (!Array.isArray(steps) || !steps.length)) {
      throw new Error('Workflow requires either a non-empty prompt or at least one step');
    }
    const all = loadAll();
    const now = new Date().toISOString();
    const existing = all[id];
    const record = {
      id: String(id),
      harness: harnessId,
      name: String(name || id),
      description: String(description || ''),
      prompt: String(prompt || ''),
      model: model ? String(model) : null,
      flags: Array.isArray(flags) ? flags.map(String) : [],
      steps: Array.isArray(steps) ? steps.map(String) : [],
      tags: Array.isArray(tags) ? tags.map(String) : [],
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    all[id] = record;
    writeJsonAtomic(filePath, { harness: harnessId, workflows: all, updatedAt: now });
    return record;
  }

  function remove(id) {
    if (!id || !SLUG_RE.test(String(id))) throw new Error(`Invalid workflow id: ${id}`);
    const all = loadAll();
    const existed = Object.prototype.hasOwnProperty.call(all, id);
    if (existed) {
      delete all[id];
      writeJsonAtomic(filePath, { harness: harnessId, workflows: all, updatedAt: new Date().toISOString() });
    }
    return { id: String(id), deleted: existed };
  }

  return { filePath, list, get, save, remove };
}

export function probeBinary(binary, env = process.env) {
  if (!binary) return { installed: false, path: null, version: null };
  let resolved = null;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      resolved = candidate;
      break;
    } catch { /* continue */ }
  }
  if (!resolved) return { installed: false, path: null, version: null };
  let version = null;
  try {
    const out = execFileSync(resolved, ['--version'], { env, encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
    version = String(out || '').trim().split('\n')[0] || null;
  } catch { /* version probe optional */ }
  return { installed: true, path: resolved, version };
}

function flagValue(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

/**
 * Standard CLI runner for a per-harness Total Recall plugin.
 */
export async function runHarnessCli(argv, { provider, extraCommands = {}, stateDir, env = process.env } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] || 'status';
  const asJson = args.includes('--json');
  const prefs = createPreferencesStore(provider.id, provider.preferencesSchema || [], { stateDir });
  const workflows = createWorkflowsStore(provider.id, { stateDir });

  const emit = (payload, ok = true) => {
    if (asJson) {
      console.log(JSON.stringify(payload, null, 2));
    } else if (typeof payload === 'string') {
      console.log(payload);
    } else {
      console.log(JSON.stringify(payload, null, 2));
    }
    if (!ok) process.exitCode = 1;
    return payload;
  };

  if (sub === '--help' || sub === '-h' || sub === 'help') {
    const lines = [
      `total-recall ${provider.id} — ${provider.name} integration plugin`,
      '',
      'Commands:',
      '  status [--json]                                  Inspect binary, hook gate, connect surface, preferences and workflows',
      '  setup [--dry-run] [--json]                       Install lifecycle hooks and connect Total Recall surfaces',
      '  verify [--json]                                  Verify hook installation and synthetic deny behavior',
      '  preferences [list|get <k>|set <k> <v>|reset [k]] Manage saved preferences for this harness',
      '  workflows [list|get <id>|save <id> ...|delete <id>] Manage saved reusable workflows for this harness',
      ...Object.keys(extraCommands).map(name => `  ${name}`),
    ];
    console.log(lines.join('\n'));
    return;
  }

  if (Object.prototype.hasOwnProperty.call(extraCommands, sub)) {
    return extraCommands[sub](args.slice(1), { provider, prefs, workflows, emit, asJson, env });
  }

  if (sub === 'status') {
    const bin = probeBinary(provider.executionAdapter?.binary, env);
    const gate = provider.gateAdapter?.verify ? provider.gateAdapter.verify({ env }) : { installed: false, level: 'none' };
    const prefState = prefs.read();
    const wfList = workflows.list();
    return emit({
      ok: true,
      id: provider.id,
      name: provider.name,
      binary: bin,
      gate,
      connect: provider.connectSurface ? { mode: provider.connectSurface.mode, target: provider.connectSurface.target || provider.connectSurface.localTarget || null, enforcement: provider.connectSurface.enforcement || null } : null,
      preferencesCount: Object.keys(prefState.overrides).length,
      workflowsCount: wfList.length,
    });
  }

  if (sub === 'setup') {
    const dryRun = args.includes('--dry-run');
    const gateResult = provider.gateAdapter?.install ? provider.gateAdapter.install({ dryRun, env }) : { unsupported: 'No gate adapter declared' };
    const ok = !gateResult?.unsupported;
    return emit({ ok, id: provider.id, dryRun, gate: gateResult }, ok);
  }

  if (sub === 'verify') {
    const gate = provider.gateAdapter?.verify ? provider.gateAdapter.verify({ env }) : { installed: false, exercised: false, level: 'none' };
    const ok = Boolean(gate.installed && gate.exercised);
    return emit({ ok, id: provider.id, gate }, ok);
  }

  if (sub === 'preferences') {
    const action = args[1] || 'list';
    if (action === 'list') return emit({ ok: true, ...prefs.read() });
    if (action === 'get') {
      const key = args[2];
      const state = prefs.read();
      const found = Object.prototype.hasOwnProperty.call(state.values, key);
      return emit({ ok: found, key, value: found ? state.values[key] : null }, found);
    }
    if (action === 'set') {
      const key = args[2];
      const value = args[3];
      const updated = prefs.set(key, value);
      return emit({ ok: true, ...updated });
    }
    if (action === 'reset') {
      const updated = prefs.reset(args[2]);
      return emit({ ok: true, ...updated });
    }
    throw new Error(`Unknown preferences action: ${action}`);
  }

  if (sub === 'workflows') {
    const action = args[1] || 'list';
    if (action === 'list') return emit({ ok: true, harness: provider.id, workflows: workflows.list() });
    if (action === 'get') {
      const record = workflows.get(args[2]);
      return emit({ ok: Boolean(record), workflow: record }, Boolean(record));
    }
    if (action === 'save') {
      const id = args[2];
      const record = workflows.save({
        id,
        name: flagValue(args, '--name') || id,
        description: flagValue(args, '--description') || '',
        prompt: flagValue(args, '--prompt') || '',
        model: flagValue(args, '--model') || null,
        flags: (flagValue(args, '--flags') || '').split(',').map(s => s.trim()).filter(Boolean),
        steps: (flagValue(args, '--steps') || '').split('|').map(s => s.trim()).filter(Boolean),
        tags: (flagValue(args, '--tags') || '').split(',').map(s => s.trim()).filter(Boolean),
      });
      return emit({ ok: true, workflow: record });
    }
    if (action === 'delete') {
      const res = workflows.remove(args[2]);
      return emit({ ok: res.deleted, ...res }, res.deleted);
    }
    throw new Error(`Unknown workflows action: ${action}`);
  }

  throw new Error(`Unknown subcommand "${sub}" for ${provider.id}`);
}
