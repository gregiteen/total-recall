const pluginId = /^[a-z][a-z0-9-]{1,63}$/;

function problem(status, error) {
  return { status, body: { success: false, error } };
}

export function createStoreAcquisition({
  isInstalled,
  install,
  fetchImpl = fetch,
  storeUrl = process.env.TR_STORE_URL || 'http://127.0.0.1:3000',
}) {
  const base = storeUrl.replace(/\/+$/, '');
  const pending = new Map();

  async function lookup(id) {
    if (!pluginId.test(id)) return problem(400, 'Invalid Store plugin ID.');
    let entries;
    try {
      const response = await fetchImpl(base + '/api/store/plugins?q=' + encodeURIComponent(id), {
        redirect: 'error', signal: AbortSignal.timeout(8000),
      });
      if (response.ok) entries = (await response.json())?.plugins;
    } catch {}
    if (!Array.isArray(entries)) return problem(503, 'The configured Plugin Store is unavailable.');
    const entry = entries.find((item) => item?.id === id);
    if (!entry) return problem(404, 'This plugin is not listed in the configured Store.');
    const paid = Boolean(entry.monetization?.model && entry.monetization.model !== 'free');
    const state = isInstalled(id) ? 'added' : paid ? 'paid' : 'available';
    return { status: 200, body: { success: true, state, plugin: {
      id, name: typeof entry.name === 'string' ? entry.name : id,
      description: typeof entry.description === 'string' ? entry.description : '',
    } } };
  }

  async function performAdd(id) {
    const result = await lookup(id);
    if (result.status !== 200 || result.body.state === 'added') return result;
    if (result.body.state === 'paid') return { status: 402, body: { ...result.body,
      success: false, error: 'This plugin requires a separate Store license. No checkout is available here.' } };
    try {
      const installed = await install('store:' + id, { requireFree: true });
      if (!isInstalled(id)) return problem(409, 'The host did not confirm a valid plugin install.');
      return { status: 200, body: { ...result.body, state: 'added', ...(installed.compilation?.ok === false ? {
        warning: 'The plugin was added, but the host could not rebuild its surfaces.',
      } : {}) } };
    } catch (error) {
      if (error?.code === 'store-license-required') {
        return { status: 402, body: { ...result.body, state: 'paid', success: false,
          error: 'This listing now requires a separate Store license.' } };
      }
      if (isInstalled(id)) return { status: 200, body: { ...result.body, state: 'added' } };
      return problem(409, 'The Store plugin could not be added to this host.');
    }
  }

  function add(id) {
    if (!pluginId.test(id)) return Promise.resolve(problem(400, 'Invalid Store plugin ID.'));
    if (pending.has(id)) return pending.get(id);
    const request = performAdd(id).finally(() => pending.delete(id));
    pending.set(id, request);
    return request;
  }

  return { lookup, add };
}
