import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findRoot } from '../src/core/preflight-stamps.mjs';

const [scope, installed, operation] = process.argv.slice(2);
const input = fs.readFileSync(0, 'utf8');
let call;
try { call = JSON.parse(input); } catch { call = {}; }
const cwd = call.cwd || process.cwd();
const selected = findRoot(cwd) === scope;
if (!selected && operation === 'codex-ack-post') process.exit(0);
const candidate = fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url));
const cli = selected ? candidate : installed;
const args = ['preflight', operation, '--harness', 'codex'];
if (selected) args.push('--codex-pilot-root', scope);
const result = spawnSync(process.execPath, [cli, ...args], { input, cwd, encoding: 'utf8', timeout: 8000 });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status === null && operation === 'gate') {
  console.error('Total Recall preflight hook could not run.');
  process.exitCode = 2;
} else process.exitCode = result.status || 0;
