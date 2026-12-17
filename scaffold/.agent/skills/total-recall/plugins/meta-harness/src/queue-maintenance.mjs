/** Offline queue reconciliation entry point. Never dispatches or enables the plugin. */
import { inspectHeldQueue, cancelManuallyCompletedJob } from './usage-queue.mjs';

const [action, ...args] = process.argv.slice(2);
try {
  if (!action || action === '--help' || action === '-h' || args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node src/queue-maintenance.mjs inspect [exact-id ...] | cancel <exact-id> <fingerprint> <completion-evidence>');
  } else if (action === 'inspect') {
    console.log(JSON.stringify({ ok: true, jobs: await inspectHeldQueue(args) }, null, 2));
  } else if (action === 'cancel' && args.length === 3) {
    const [id, fingerprint, evidence] = args;
    console.log(JSON.stringify({ ok: true, job: await cancelManuallyCompletedJob(id, { fingerprint, evidence }) }, null, 2));
  } else throw new Error('Invalid maintenance arguments; see --help.');
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
}
