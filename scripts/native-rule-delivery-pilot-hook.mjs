import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findRoot } from '../src/core/preflight-stamps.mjs';

const [scope, installed, harness, operation] = process.argv.slice(2);
let input = fs.readFileSync(0, 'utf8');
let call;
try { call = JSON.parse(input); } catch { call = {}; }
const cwd = call.cwd || process.cwd();
const selected = findRoot(cwd) === scope;
if (!selected && (operation === 'native-ack-post' || (['pi', 'grok'].includes(harness) && operation !== 'gate'))) process.exit(0);
// Older installed Grok adapters call the built-in terminal tool Bash.
if (selected && harness === 'grok' && operation === 'gate' && call.toolName === 'run_terminal_command') {
  input = JSON.stringify({ ...call, toolName: 'Bash', tool_name: 'Bash' });
}

const cli = selected ? fileURLToPath(new URL('../bin/total-recall.mjs', import.meta.url)) : installed;
const args = ['preflight', operation, '--harness', harness];
if (selected) args.push('--native-delivery', '--rewrite-native-ack');
const result = spawnSync(process.execPath, [cli, ...args], { input, cwd, encoding: 'utf8', timeout: 8000 });
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
if (result.status === null && operation === 'gate') {
  console.error('Total Recall preflight hook could not run.');
  process.exitCode = 2;
} else process.exitCode = result.status || 0;
