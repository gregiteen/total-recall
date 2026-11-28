import { describe, expect, it, vi } from 'vitest';
import { createStoreAcquisition } from './plugin-store-acquisition.mjs';

function fixture() {
  const installed = new Set();
  const state = {
    plugins: [
      { id: 'free-demo', name: 'Free demo', monetization: { model: 'free' } },
      { id: 'paid-demo', name: 'Paid demo', monetization: { model: 'one-time' } },
    ],
  };
  const fetchImpl = vi.fn(async () => Response.json(state));
  const install = vi.fn(async source => { installed.add(source.slice(6)); return { compilation: { ok: true } }; });
  return { ...createStoreAcquisition({ isInstalled: id => installed.has(id), install, fetchImpl, storeUrl: 'http://store.fixture' }),
    installed, install, fetchImpl };
}

describe('Dashboard Store acquisition', () => {
  it('retains the selected ID, requires explicit Add, and confirms host inventory', async () => {
    const f = fixture();
    expect((await f.lookup('free-demo')).body).toMatchObject({ plugin: { id: 'free-demo' }, state: 'available' });
    expect(f.install).not.toHaveBeenCalled();
    const results = await Promise.all([f.add('free-demo'), f.add('free-demo')]);
    expect(results.map(r => r.body.state)).toEqual(['added', 'added']);
    expect((await f.add('free-demo')).body.state).toBe('added');
    expect(f.install).toHaveBeenCalledExactlyOnceWith('store:free-demo', { requireFree: true });
  });

  it('blocks paid and missing listings before the host installer', async () => {
    const f = fixture();
    expect((await f.lookup('paid-demo')).body.state).toBe('paid');
    expect((await f.add('paid-demo')).status).toBe(402);
    expect((await f.add('absent-demo')).status).toBe(404);
    expect((await f.add('../paid-demo')).status).toBe(400);
    expect(f.install).not.toHaveBeenCalled();
    f.installed.add('paid-demo');
    expect((await f.add('paid-demo')).body.state).toBe('added');
    expect(f.install).not.toHaveBeenCalled();
  });

  it('reports paid if the resolver sees the listing change before fetching the bundle', async () => {
    const f = fixture();
    f.install.mockRejectedValueOnce(Object.assign(new Error('new price'), { code: 'store-license-required' }));
    expect(await f.add('free-demo')).toMatchObject({ status: 402, body: { state: 'paid' } });
  });

  it('reports unavailable catalog and refuses a claimed install absent from valid inventory', async () => {
    const f = fixture();
    f.fetchImpl.mockRejectedValueOnce(new Error('disconnected'));
    expect((await f.lookup('free-demo')).status).toBe(503);
    f.install.mockResolvedValueOnce({});
    expect((await f.add('free-demo')).status).toBe(409);
  });
});
