import fs from 'node:fs';
import path from 'node:path';

/** Record or block synthetic alerts; null means the production caller may continue. */
export function recordTestAlert(alert, env = process.env) {
  const sink = env.TR_META_HARNESS_ALERT_TEST_SINK;
  if (!sink && env.TR_META_HARNESS_TEST_MODE !== '1') return null;
  if (!sink) return { ok: false, title: alert.title, blocked: true, delivered: false,
    error: 'Test alert sink is missing; outbound alert delivery is disabled.' };
  fs.mkdirSync(path.dirname(sink), { recursive: true, mode: 0o700 });
  fs.appendFileSync(sink, `${JSON.stringify({ timestamp: new Date().toISOString(), ...alert })}\n`, { mode: 0o600 });
  try { fs.chmodSync(sink, 0o600); } catch { /* an append permission error is surfaced above */ }
  return { ok: true, title: alert.title, recorded: true, testSink: true, delivered: false,
    receipts: [{ channel: 'test-sink', status: 'recorded' }] };
}
