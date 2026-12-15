/** Run the repository's own quality gates through the code-quality plugin. No configured gate is not a pass. */
import { setTimeout as delay } from 'node:timers/promises';
import { cancellationResult, runProcess } from './worker.mjs';

const run = async (binary, args, { cwd, timeoutMs }) => {
  // Asynchronous, so a gate never stalls another agent in the same run, and stoppable with the run.
  const result = await runProcess(binary, args, { cwd, timeoutMs, env: process.env, maxBytes: 16 * 1024 * 1024 });
  return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr, error: result.reason ? new Error(result.reason) : undefined };
};

function isLockContention(status, report, output) {
  return (status === 3 || report?.exit_code === 3) && /already running|machine-wide lock/i.test(output);
}

export async function runQualityGate(directory, {
  tier = 'fast',
  runner = run,
  timeoutMs = tier === 'full' ? 0 : 600000,
  lockWaitMs = 900_000,
  lockPollMs = 10_000,
  sleep = delay,
} = {}) {
  const deadline = Date.now() + Math.max(0, lockWaitMs);
  for (;;) {
    const result = await runner(process.env.TOTAL_RECALL_BIN || 'total-recall', ['code-quality-check', '--tier', tier, '--json'], { cwd: directory, timeoutMs });
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    if (result.error || result.status === null) return { status: 'unavailable', passed: false, tier, summary: `The gate did not run: ${result.error?.message || 'terminated'}` };
    let report = null;
    try { report = JSON.parse(result.stdout); } catch { /* a text report */ }
    if (isLockContention(result.status, report, output)) {
      if (cancellationResult()) return { status: 'cancelled', passed: false, tier, summary: 'Gate cancelled while waiting for code-quality lock.', report };
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await sleep(Math.min(lockPollMs, remaining));
        continue;
      }
      return { status: 'locked', passed: false, tier, summary: output.slice(-2000), report };
    }
    if (/No code-quality state|No checks at tier/.test(output)) return { status: 'unconfigured', passed: false, tier, summary: String(report?.error || output).slice(0, 500) };
    return { status: result.status === 0 ? 'passed' : 'failed', passed: result.status === 0, tier, summary: output.slice(-2000), report };
  }
}
