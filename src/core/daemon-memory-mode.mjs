// Explicit restricted runtime mode. It is selected before any normal daemon
// boot services start, not by filtering arbitrary task envelopes.
export function daemonMode(value = process.env.TR_DAEMON_MODE) {
  if (value === undefined || value === '' || value === 'full') return 'full';
  if (value === 'memory-only') return value;
  throw new Error('Invalid TR_DAEMON_MODE; refusing to start daemon');
}

export async function memoryMaintenancePass({ ingest, sync, compile, paths, running = () => true }) {
  const result = {};
  // No scheduler, model selection, lesson review, cron, plugin service,
  // updater or provider usage refresh can be reached through this path.
  if (!running()) return result;
  result.ingest = await ingest(paths.sessionsDir);
  if (!running()) return result;
  result.sync = await sync();
  if (!running()) return result;
  result.compile = await compile({
    vaultDir: paths.vaultDir,
    skillsDir: paths.skillsDir,
    derivedDir: paths.derivedDir,
    instructionsFile: paths.instructionsFile,
    semantic: false,
  });
  return result;
}

export async function runMemoryMaintenanceLoop({
  pass, running, assertOwner, report, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  intervalMs = 60_000,
}) {
  while (running()) {
    if (assertOwner() !== 'owner') return 'duplicate';
    try {
      const result = await pass();
      await report({ ok: true, result });
    } catch (error) {
      await report({ ok: false, error: String(error.message || error) });
    }
    if (running()) await sleep(intervalMs);
  }
  return 'stopped';
}
