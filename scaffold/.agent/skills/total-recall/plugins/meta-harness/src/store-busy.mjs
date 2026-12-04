/** Waiting out the host's busy state guard. No host import here, so admission can use it without a store. */

/** The host gave up waiting for its mutation guard. Nothing was written, so the same call can be made again. */
export const storeBusy = error => /Plugin state mutation is busy/i.test(String(error?.message || error || ''));

const BUSY_WAITS_MS = [250, 500, 1000, 2000, 4000, 8000];
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const jitter = ms => Math.round(ms * (0.5 + Math.random()));

/** Make a store call again while the host reports its guard busy. Any other error is thrown at once. */
export function retryStoreBusy(call, { waits = BUSY_WAITS_MS, sleep = pause } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return call(); }
    catch (error) {
      if (!storeBusy(error) || attempt >= waits.length) throw error;
      sleep(jitter(waits[attempt]));
    }
  }
}

export async function retryStoreBusyAsync(call, { waits = BUSY_WAITS_MS, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await call(); }
    catch (error) {
      if (!storeBusy(error) || attempt >= waits.length) throw error;
      await sleep(jitter(waits[attempt]));
    }
  }
}
