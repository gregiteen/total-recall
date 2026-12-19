/** Every persistent path resolves here, at call time, so an isolated environment reaches no live store. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolve the scratch directory for admission checks and worktrees.
 * On Linux hosts where /tmp is a RAM-backed tmpfs smaller than the disk floor (e.g. 3.9 GB on an 8 GB host),
 * fall back to disk-backed /var/tmp when writable and large enough to hold the configured floor.
 */
export function resolveScratchDir({
  minDiskFreeBytes = 5 * 1024 ** 3,
  env = process.env,
  platform = process.platform,
  tmpdir = os.tmpdir(),
  statfsSync = fs.statfsSync,
  accessSync = fs.accessSync,
} = {}) {
  if (env.TR_SCRATCH_DIR && path.isAbsolute(env.TR_SCRATCH_DIR)) return env.TR_SCRATCH_DIR;
  if (platform !== 'linux' || env.TMPDIR || tmpdir !== '/tmp') return tmpdir;
  try {
    const tmpStat = statfsSync('/tmp');
    const tmpTotal = Number(tmpStat.blocks) * Number(tmpStat.bsize);
    if (!Number.isFinite(tmpTotal) || tmpTotal >= minDiskFreeBytes) return tmpdir;
    accessSync('/var/tmp', fs.constants.W_OK);
    const varStat = statfsSync('/var/tmp');
    const varTotal = Number(varStat.blocks) * Number(varStat.bsize);
    if (Number.isFinite(varTotal) && varTotal >= minDiskFreeBytes) return '/var/tmp';
  } catch { /* fall back to default tmpdir */ }
  return tmpdir;
}

export function brainDir(env = process.env) {
  const dir = env.TR_SECRETS_BRAIN || path.join(env.AGENT_DIR || path.join(env.HOME || os.homedir(), '.agent'), 'skills/total-recall');
  // The node test runner marks its children. A run without test/isolate.mjs must fail, not write fake runs into the live ledger.
  // Compare canonical paths: on macOS os.tmpdir() is /var/folders/... while a realpath'd test root is
  // /private/var/folders/..., and a plain string prefix would reject the legitimate isolated store.
  if (env.NODE_TEST_CONTEXT && !isWithinTmp(dir)) {
    throw new Error(`Refusing to reach the live store ${dir} from a test: run the suite with npm test.`);
  }
  return dir;
}

function isWithinTmp(dir) {
  const resolved = path.resolve(dir);
  const tmp = path.resolve(os.tmpdir());
  if (resolved.startsWith(tmp + path.sep) || resolved === tmp) return true;
  try {
    const canonical = fs.realpathSync(resolved);
    const canonicalTmp = fs.realpathSync(tmp);
    return canonical.startsWith(canonicalTmp + path.sep) || canonical === canonicalTmp;
  } catch {
    return false;
  }
}
export const configDir = (env = process.env) => path.join(brainDir(env), 'config', 'meta-harness');
export const derivedDir = (env = process.env) => path.join(brainDir(env), 'memory-derived', 'meta-harness');
export const threadsFile = (env = process.env) => path.join(brainDir(env), 'config', 'meta-harness-threads.json');
export const receiptsFile = (env = process.env) => path.join(configDir(env), 'runs.jsonl');

const managedCodexHomeName = 'metaharness-jobs';
export function codexHomes(codexHome, home = os.homedir(), cwd = process.cwd()) {
  const selected = path.resolve(cwd, codexHome || path.join(home, '.codex'));
  const interactive = path.basename(selected) === managedCodexHomeName ? path.dirname(selected) : selected;
  return { interactive, managed: path.join(interactive, managedCodexHomeName) };
}
