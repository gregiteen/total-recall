import { useEffect, useRef, useState } from 'react'
import { findWorkspaceChunks, readHomeLayout, readWorkspaceComposition, saveHomeLayout,
  type ChunkSize, type HomeLayoutItem, type HomeLayoutRevision, type WorkspaceChunk } from '../../api/workspace-drawers'
import type { PluginInfo } from '../../api/plugins'
import { getApiDeviceId } from '../../api/_base'
import { browserDeviceId, useDeviceClass } from '../../device'
import { PublishedChunk } from './DrawerLayout'
import { drawerPanels } from './drawer-panels'
import { PluginPanel } from '../plugins/PluginPanel'
import { scopedPluginOperations } from '../plugins/scoped-plugin-operations'
import { usePluginDesign } from './usePluginDesign'
import { PluginDesignChoice } from './PluginDesignChoice'

type Tile = { key: string; title: string; sizes: ChunkSize[]; chunk?: WorkspaceChunk }
const sizeLabels: Record<ChunkSize, string> = { glance: 'Glance', compact: 'Compact', regular: 'Regular', wide: 'Wide' }

function tilesForLayout(defaults: Tile[], available: Map<string, Tile>, items: HomeLayoutItem[], plugin: string, preferred: ChunkSize) {
  const ordered = new Map<string, HomeLayoutItem>()
  const defaultSize = (tile: Tile) => tile.sizes.find(size => size === preferred) ??
    tile.sizes.find(size => size === 'regular') ?? tile.sizes[0]
  for (const item of items) {
    const key = item.chunk.includes(':') ? item.chunk : `${plugin}:${item.chunk}`
    const tile = available.get(key)
    if (tile) ordered.set(key, { ...item, chunk: key, size: tile.sizes.includes(item.size) ? item.size : defaultSize(tile) })
  }
  for (const tile of defaults) {
    if (!ordered.has(tile.key)) ordered.set(tile.key, { chunk: tile.key, size: defaultSize(tile), hidden: false })
  }
  return [...ordered.values()]
}

export function PluginHome({ plugin, plugins, brainId, onCommand }: {
  plugin: PluginInfo; plugins: PluginInfo[] | null; brainId?: string; onCommand: (name: string) => void
}) {
  const [catalog, setCatalog] = useState<WorkspaceChunk[]>([])
  const [published, setPublished] = useState<{ chunks: WorkspaceChunk[]; version: string | null }>()
  const [loading, setLoading] = useState(true)
  const [layout, setLayout] = useState<HomeLayoutRevision | null>(null)
  const [draft, setDraft] = useState<HomeLayoutItem[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [reload, setReload] = useState(0)
  const press = useRef<{ timer: number; x: number; y: number } | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const wasEditing = useRef(false)
  const device = useDeviceClass()
  const [deviceId] = useState(() => getApiDeviceId() || browserDeviceId())
  const liveDesign = usePluginDesign(plugin.id, brainId)
  const designCss = liveDesign?.design?.css ?? ''
  const panels = drawerPanels(plugin)
  const home = (plugin.manifest?.ui as { home?: string } | undefined)?.home || plugin.ui?.home
  const panel = panels.find(element => element.id === home) || panels[0]
  const operations = scopedPluginOperations(plugin)
  const ownerDefault = catalog.find(chunk => panel && chunk.panel === panel.id)
  const toTile = (chunk: WorkspaceChunk): Tile => ({ key: chunk.key, title: chunk.title, sizes: chunk.sizes ?? ['regular'], chunk })
  const panelTile: Tile | undefined = panel && { key: `${plugin.id}:${panel.id}`, title: panel.description || plugin.name, sizes: ['regular'] }
  const publishedTiles = published?.chunks.map(toTile) ?? []
  const defaults = publishedTiles.length ? publishedTiles : ownerDefault ? [toTile(ownerDefault)] :
    panelTile ? [panelTile] : catalog.slice(0, 1).map(toTile)
  const available = new Map([...catalog.map(toTile), ...publishedTiles, ...defaults].map(tile => [tile.key, tile]))
  const savedItems = layout?.layout?.items ?? []
  const preferred = device === 'phone' ? 'compact' : device === 'display' ? 'wide' : 'regular'
  const items = draft ?? tilesForLayout(defaults, available, savedItems, plugin.id, preferred)
  const editing = draft !== null

  function cancelPress() {
    if (press.current) window.clearTimeout(press.current.timer)
    press.current = null
  }

  function startEditing() {
    if (!layout || loading || !items.length || editing) return
    setConflict(false)
    setError('')
    setDraft(items)
  }

  function stopEditing() {
    setDraft(null)
    setError('')
    if (conflict) setReload(count => count + 1)
    setConflict(false)
  }

  function changeItem(index: number, changes: Partial<HomeLayoutItem>) {
    setDraft(current => current?.map((item, position) => position === index ? { ...item, ...changes } : item) ?? null)
  }

  function move(index: number, offset: number) {
    setDraft(current => {
      if (!current || !current[index + offset]) return current
      const next = [...current]
      const [selected] = next.splice(index, 1)
      next.splice(index + offset, 0, selected)
      return next
    })
  }

  async function save() {
    if (!draft || !layout || saving || conflict) return
    setSaving(true)
    setError('')
    const included = new Set([...available.keys(), ...draft.map(item => item.chunk)])
    const unavailable = savedItems.filter(item => !included.has(item.chunk.includes(':') ? item.chunk : `${plugin.id}:${item.chunk}`))
    try {
      const next = await saveHomeLayout(deviceId, plugin.id, brainId, { device_class: device, items: [...draft, ...unavailable] }, layout.version)
      setLayout(next)
      stopEditing()
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Could not save the Home layout.'
      setConflict((failure as { status?: number }).status === 409)
      setError(message)
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    if (wasEditing.current && !editing) editButton.current?.focus()
    wasEditing.current = editing
  }, [editing])

  useEffect(() => {
    const controller = new AbortController()
    void readHomeLayout(deviceId, plugin.id, brainId, controller.signal).then(next => {
      if (!controller.signal.aborted) setLayout(next)
    }).catch(() => {})
    return () => controller.abort()
  }, [deviceId, plugin.id, brainId, reload])

  useEffect(() => () => {
    if (press.current) window.clearTimeout(press.current.timer)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void findWorkspaceChunks('page', '', controller.signal, plugin.id, brainId, { limit: 200, offset: 0 }).then(({ chunks }) => {
      if (!controller.signal.aborted) setCatalog(chunks)
    }).catch(() => {}).finally(() => {
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => controller.abort()
  }, [plugin.id, panel?.id, brainId])

  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const next = await readWorkspaceComposition(plugin.id, controller.signal, brainId)
        if (!controller.signal.aborted) {
          setPublished(current => current?.version === next.version &&
            current.chunks.map(chunk => chunk.sha256).join() === next.chunks.map(chunk => chunk.sha256).join() ? current : next)
        }
      } catch { /* The owner default remains available on an older or unreachable server. */ }
      finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, 2500)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [plugin.id, brainId])

  const additions = [...available.values()].filter(tile => !items.some(item => item.chunk === tile.key))
  return <div className="plugin-home" data-device={device}
    onPointerDown={event => {
      if (event.button !== 0 || editing || !layout || !items.length ||
        (event.target as HTMLElement).closest('button, a, input, select, textarea, label')) return
      cancelPress()
      press.current = { x: event.clientX, y: event.clientY, timer: window.setTimeout(() => {
        press.current = null
        startEditing()
      }, 550) }
    }}
    onPointerMove={event => {
      if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 10) cancelPress()
    }}
    onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress}
    onContextMenu={event => { if (press.current || editing) event.preventDefault() }}
    onKeyDown={event => { if (event.key === 'Escape' && editing && !saving) stopEditing() }}>
    {!loading && items.length > 0 && <div className="plugin-home-toolbar">
      {!editing && layout && <button ref={editButton} type="button" className="btn btn-ghost btn-sm" onClick={startEditing}>Edit layout</button>}
      {editing && <>
        <button type="button" className="btn btn-primary btn-sm" disabled={saving || conflict} onClick={() => void save()}>Save layout</button>
        <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={stopEditing}>{conflict ? 'Reload layout' : 'Cancel'}</button>
        {additions.length > 0 && <label>Add block <select value="" disabled={saving} onChange={event => {
          const tile = available.get(event.target.value)
          if (tile) setDraft([...items, ...tilesForLayout([tile], available, [], plugin.id, preferred)])
        }}>
          <option value="">Choose a block</option>
          {additions.map(tile => <option key={tile.key} value={tile.key}>{tile.title}</option>)}
        </select></label>}
      </>}
    </div>}
    <PluginDesignChoice pluginId={plugin.id} brainId={brainId} />
    {loading && <p role="status">Loading published blocks…</p>}
    {liveDesign?.issue && <p role="status">{liveDesign.issue}</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && <div className="plugin-home-grid">
      {items.map(({ chunk: key, size, hidden }, index) => {
        const tile = available.get(key)
        if (!tile || (hidden && !editing)) return null
        const chunk = tile.chunk
        return <div key={key} className="plugin-home-tile" data-size={size} data-hidden={hidden}>
          {editing && <fieldset className="plugin-home-tile-controls" disabled={saving}>
            <legend>{tile.title}</legend>
            <button type="button" className="btn btn-ghost btn-sm" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Move ${tile.title} earlier`}>Earlier</button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={index === items.length - 1} onClick={() => move(index, 1)} aria-label={`Move ${tile.title} later`}>Later</button>
            <label>Size <select value={size} aria-label={`${tile.title} size`} disabled={tile.sizes.length < 2}
              onChange={event => changeItem(index, { size: event.target.value as ChunkSize })}>
              {tile.sizes.map(option => <option key={option} value={option}>{sizeLabels[option]}</option>)}
            </select></label>
            <label><input type="checkbox" checked={hidden} aria-label={`Hide ${tile.title}`}
              onChange={event => changeItem(index, { hidden: event.target.checked })} /> Hide</label>
          </fieldset>}
          {!hidden && <div inert={editing}>
            {chunk ? <PublishedChunk key={chunk.sha256} name={chunk.key} side="page" plugins={plugins} brainId={brainId}
              design={chunk.plugin === plugin.id ? liveDesign?.design : undefined} designOwner={chunk.plugin === plugin.id ? undefined : chunk.plugin} /> :
              <PluginPanel plugin={plugin} elementId={panel?.id} designCss={designCss} brainId={brainId} />}
          </div>}
        </div>
      })}
    </div>}
    {!editing && items.length > 0 && items.every(item => item.hidden) && <p className="plugin-muted">All blocks are hidden on this device.</p>}
    {!loading && !items.length && operations.length > 0 && <section aria-label="Plugin operations">
      <h2>Quick actions</h2>
      <ul className="plugin-home-operations">
        {operations.slice(0, 6).map(command => <li key={command.name}>
          <button type="button" className="btn btn-ghost" onClick={() => onCommand(command.name)}>{command.name}</button>
          {command.description && <span>{command.description}</span>}
        </li>)}
      </ul>
    </section>}
    {!loading && !items.length && <p className="plugin-muted">This plugin has yet to publish a dedicated Home interface.</p>}
  </div>
}
