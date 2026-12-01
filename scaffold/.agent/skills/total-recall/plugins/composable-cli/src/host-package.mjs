import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const packageName = 'total-recall-brain';

function readPackageName(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
}

function runningHostRoot() {
  if (!process.argv[1]) return undefined;
  let dir;
  try { dir = path.dirname(fs.realpathSync(process.argv[1])); }
  catch { return undefined; }
  // Core loads directory providers in its own process, outside the plugin runner.
  for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    try { return readPackageName(dir) === packageName ? dir : undefined; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return undefined;
}

const configuredRoot = process.env.TR_PACKAGE_ROOT;
const hostRoot = configuredRoot ? path.resolve(configuredRoot) : runningHostRoot();
if (configuredRoot && readPackageName(hostRoot) !== packageName) {
  throw new Error('Invalid native Total Recall host');
}

export function resolveHostModule(file) {
  return hostRoot ? path.join(hostRoot, 'src', file) : require.resolve(`${packageName}/src/${file}`);
}
