/**
 * code-quality / core/load.mjs — how much of the host's load is NOT this run's.
 *
 * Why this module exists
 * ----------------------
 * The runner's monitor stops a gate that looks like it is overloading the host.
 * It used to compare `os.loadavg()` directly with `monitor.maxLoadPerCore`.
 * `os.loadavg()` is a host-wide, UNATTRIBUTED average: it counts every runnable
 * or uninterruptible task on the machine, including the gate's own children. A
 * full test suite raises host load by design, so the monitor stopped the very
 * gate it was measuring:
 *
 *   [code-quality] test: host load 3.20 per core stayed above 2 for 120s; stopping it as overloaded.
 *   OVERLOADED HOST (stopped by the monitor)
 *
 * A stopped gate is never a pass, so a run that was behaving correctly was
 * reported as a failure of the repository, and every dependent job failed with
 * it. The guard's real job is to stop a run when the HOST is overloaded by work
 * that is not this run's. That requires the one term the runner can know: how
 * much load the gate's own process tree is contributing.
 *
 * How the gate's own load is measured
 * -----------------------------------
 * Every gate is spawned `detached: true` (see check.mjs), so on POSIX it leads
 * its own process group and every descendant inherits that group. `ps` reports
 * the group id of every process, so the tree under test is exactly the set of
 * rows whose `pgid` equals the gate's pid. A load average counts tasks that are
 * RUNNABLE or in UNINTERRUPTIBLE sleep, so the tree's own contribution is the
 * number of its processes in state `R`, `D` or `U`. This instantaneous
 * process count is only an estimate of contribution to the kernel’s one-minute
 * average, which may include individual threads; it is not exact attribution.
 *
 * `ps -A -o pgid=,state=` is used deliberately instead of a group selector: on
 * macOS/BSD `ps -g` selects a process group, while on Linux/procps `-g` selects
 * an effective group and the process-group selector is `--pgroup`. Listing the
 * machine and filtering here behaves the same on both.
 *
 * The monitor then compares `foreignPerCore` — not `hostPerCore` — against
 * `monitor.maxLoadPerCore`. See the monitor in check.mjs for the stop conditions
 * that stay in force, including the gate-tree ceiling that still stops a gate
 * whose own tree is taking the host down.
 *
 * Failure mode: if `ps` is missing or unreadable, the tree's contribution is 0
 * and the monitor behaves exactly as it did before — strict. Losing attribution
 * must never quietly weaken the guard.
 */

import { execFileSync } from 'node:child_process';
import os from 'node:os';

/**
 * Diagnostic override for the sample the monitor judges. A live host's load
 * average cannot be set on demand, so the overload decision cannot otherwise be
 * reproduced or tested against known numbers. The value is a JSON object:
 *
 *   {"host": <loadavg 1-minute>, "own": <runnable tasks in the gate's tree>}
 *
 * Either field may be omitted, and that half is then measured as usual. Set it
 * to reproduce a reported overload; it is never set in a real run.
 */
export const LOAD_SAMPLE_ENV = 'TR_CODE_QUALITY_LOAD_SAMPLE';

/** Process states a load average counts: runnable, and uninterruptible sleep. */
const RUNNABLE_STATE = /^[RDU]/;

/** Usable CPU count, never zero (os.cpus() can be empty in a stripped container). */
export function cpuCount() {
  return Math.max(1, os.cpus().length);
}

/** The 1-minute host load average, in runnable/uninterruptible tasks. */
export function readLoadavg() {
  return os.loadavg()[0];
}

/**
 * Counts one process group inside `ps -A -o pgid=,state=` output.
 * Pure, so the counting rule is testable without spawning anything.
 */
export function parseTreeLoad(psOutput, pgid) {
  let processes = 0;
  let load = 0;
  for (const line of String(psOutput).split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)/.exec(line);
    if (!match) continue;
    if (Number(match[1]) !== pgid) continue;
    processes += 1;
    if (RUNNABLE_STATE.test(match[2])) load += 1;
  }
  return { load, processes };
}

/**
 * What the gate's own process tree is contributing to the load average, in the
 * same unit as `readLoadavg()`. `measured: false` means `ps` could not be read,
 * so the caller must treat the tree as contributing nothing rather than assume
 * it is innocent.
 */
export function readTreeLoad(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return { load: 0, processes: 0, measured: false };
  try {
    const output = execFileSync('ps', ['-A', '-o', 'pgid=,state='], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ...parseTreeLoad(output, pgid), measured: true };
  } catch {
    return { load: 0, processes: 0, measured: false };
  }
}

/** Parses `LOAD_SAMPLE_ENV`. Returns null when absent or unusable. */
export function parseSampleOverride(raw) {
  if (!raw) return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const number = (key) => {
    const candidate = value[key];
    return typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0 ? candidate : null;
  };
  const override = { host: number('host'), own: number('own') };
  return override.host === null && override.own === null ? null : override;
}

/** One host-load + gate-tree sample, honouring the diagnostic override. */
export function readSample(pgid, env = process.env) {
  const override = parseSampleOverride(env[LOAD_SAMPLE_ENV]);
  const tree = readTreeLoad(pgid);
  return {
    hostLoad: override?.host ?? readLoadavg(),
    ownLoad: override?.own ?? tree.load,
    ownProcesses: tree.processes,
    // The read is trustworthy when `ps` answered, or when the override supplied
    // the number outright.
    measured: override?.own != null || tree.measured,
    overridden: override !== null,
  };
}

/**
 * Splits a host load average into the part the gate's own tree is producing and
 * the part everything else is. `foreignLoad` is what the monitor is supposed to
 * police; `ownPerCore` is reported so an operator can see who was blamed.
 */
export function attributeLoad({ hostLoad, ownLoad, cpuCount: cpus = cpuCount() }) {
  const cores = Math.max(1, cpus);
  const foreignLoad = Math.max(0, hostLoad - ownLoad);
  return {
    hostLoad,
    ownLoad,
    hostPerCore: hostLoad / cores,
    ownPerCore: ownLoad / cores,
    foreignLoad,
    foreignPerCore: foreignLoad / cores,
  };
}
