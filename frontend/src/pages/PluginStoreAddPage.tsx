import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { getApiBase, apiFetch } from '../api/_base'

type StoreView = {
  success: boolean
  state?: 'available' | 'added' | 'paid'
  plugin?: { id: string; name: string; description: string }
  error?: string
  warning?: string
}

function PluginReview({ id }: { id: string }) {
  const endpoint = getApiBase() + '/api/plugins/store/' + encodeURIComponent(id)
  const [view, setView] = useState<StoreView | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const request = new AbortController()
    apiFetch(endpoint, { signal: request.signal, cache: 'no-store' })
      .then(response => response.json())
      .then(data => { if (!request.signal.aborted) setView(data) })
      .catch(() => { if (!request.signal.aborted) setView({ success: false, error: 'The Plugin Store could not be reached.' }) })
    return () => request.abort()
  }, [endpoint])

  async function add() {
    setBusy(true)
    try {
      const response = await apiFetch(endpoint + '/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      const result: StoreView = await response.json()
      setView(previous => ({ ...previous, error: undefined, warning: undefined, ...result }))
    } catch {
      setView(previous => ({ ...previous, success: false, error: 'The host did not confirm an install.' }))
    } finally {
      setBusy(false)
    }
  }

  return <section className="content-panel" style={{ maxWidth: '42rem', margin: '2rem auto', padding: '1.5rem' }}>
    <h1>{view?.plugin?.name || 'Review Store plugin'}</h1>
    {view === null && <p role="status">Loading listing…</p>}
    {view?.plugin?.description && <p>{view.plugin.description}</p>}
    {view?.error && <p role="alert">{view.error}</p>}
    {view?.warning && <p role="status">{view.warning}</p>}
    {view?.state === 'paid' && !view.error && <p role="status">This plugin needs a separate Store license. No checkout is available here.</p>}
    {view?.state === 'added' && <p role="status">Added to this host.</p>}
    {view?.state === 'available' && <p>Add this Store plugin to the shared install on this host.</p>}
    {view?.state === 'available' &&
      <button type="button" className="btn btn-primary" disabled={busy} onClick={add}>{busy ? 'Adding…' : 'Add plugin'}</button>}
    {' '}<Link to="/">Done</Link>
  </section>
}

export default function PluginStoreAddPage() {
  const { id = '' } = useParams()
  return <PluginReview key={id} id={id} />
}
