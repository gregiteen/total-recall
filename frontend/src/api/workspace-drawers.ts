import { apiFetch, getApiBase } from './_base'
import type { DeviceClass } from '../device'

export type DrawerSide = 'right' | 'bottom'
export interface PanelRef { plugin: string; element: string }
export interface DrawerConfig {
  html: string
  chunks: string[]
  panels: PanelRef[]
  shortcuts: { label: string; href: string }[]
}
export interface DrawerRevision { config: DrawerConfig; version: string | null }
export interface DrawerHistory { version: string | null; history: { version: string; savedAt: string; config: DrawerConfig }[] }
export interface PluginDesignChoice { markdown: string | null; version: string | null }
export interface PluginDesign { revision: string | null; css: string; components: string[] }
export type ChunkSize = 'glance' | 'compact' | 'regular' | 'wide'
export interface HomeLayoutItem { chunk: string; size: ChunkSize; hidden: boolean }
export interface HomeLayout { device_class: DeviceClass; items: HomeLayoutItem[] }
export interface HomeLayoutRevision { layout: HomeLayout | null; version: string | null }
export interface WorkspaceChunk {
  key: string
  plugin: string
  id: string
  title: string
  description: string
  surfaces: string[]
  sizes?: ChunkSize[]
  panel?: string
  operations?: string[]
  data?: string[]
  sha256: string
}

export interface SavedPageSummary { id: string; title: string; version: string }
export interface SavedPage extends SavedPageSummary { chunks: WorkspaceChunk[] }

export function listSavedPages(brainId: string, signal: AbortSignal) {
  return request<{ pages: SavedPageSummary[] }>(
    `/api/workspace/pages?brain=${encodeURIComponent(brainId)}`, { signal },
  )
}

export function readSavedPage(id: string, brainId: string, signal: AbortSignal) {
  return request<SavedPage>(
    `/api/workspace/pages/${encodeURIComponent(id)}?brain=${encodeURIComponent(brainId)}`, { signal },
  )
}

export function readWorkspaceComposition(plugin: string, signal: AbortSignal, brainId?: string) {
  const scope = brainId ? `?brain=${encodeURIComponent(brainId)}` : ''
  return request<{ chunks: WorkspaceChunk[]; version: string | null }>(
    `/api/ui-chunks/${encodeURIComponent(plugin)}/composition/current${scope}`, { signal },
  )
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await apiFetch(getApiBase() + path, { cache: 'no-store', ...options })
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('The workspace request did not return JSON.')
  }
  const data = await response.json()
  if (!response.ok) throw Object.assign(new Error(data.error?.message || data.error || 'Could not load the workspace layout.'), { status: response.status })
  return data as T
}

function homeLayoutPath(device: string, plugin: string, brainId?: string) {
  const query = brainId ? `?brain=${encodeURIComponent(brainId)}` : ''
  return `/api/layouts/${encodeURIComponent(device)}/${encodeURIComponent(plugin)}${query}`
}

export function readHomeLayout(device: string, plugin: string, brainId: string | undefined, signal: AbortSignal) {
  return request<HomeLayoutRevision>(homeLayoutPath(device, plugin, brainId), { signal })
}

export function saveHomeLayout(device: string, plugin: string, brainId: string | undefined, layout: HomeLayout, version: string | null) {
  return request<HomeLayoutRevision>(homeLayoutPath(device, plugin, brainId), {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...layout, version }),
  })
}

// Drawer layouts are private per brain; every call names one brain explicitly.
export function readDrawer(side: DrawerSide, signal: AbortSignal | undefined, brainId: string) {
  return request<DrawerRevision>(`/api/dashboard/drawers/${side}?brain=${encodeURIComponent(brainId)}`, { signal })
}

export function saveDrawer(side: DrawerSide, revision: DrawerRevision, brainId: string) {
  return request<DrawerRevision>(`/api/dashboard/drawers/${side}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...revision, brainId }),
  })
}

export function readDrawerHistory(side: DrawerSide, signal: AbortSignal | undefined, brainId: string) {
  return request<DrawerHistory>(`/api/dashboard/drawers/${side}/history?brain=${encodeURIComponent(brainId)}`, { signal })
}

export function restoreDrawer(side: DrawerSide, revision: string, version: string | null, brainId: string) {
  return request<DrawerRevision>(`/api/dashboard/drawers/${side}/restore`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, version, brainId }),
  })
}

export function readPluginDesignChoice(plugin: string, brainId: string, signal?: AbortSignal) {
  return request<PluginDesignChoice>(`/api/ui-chunks/${encodeURIComponent(plugin)}/design/choice?brain=${encodeURIComponent(brainId)}`, { signal })
}

export function savePluginDesignChoice(plugin: string, brainId: string, choice: PluginDesignChoice) {
  return request<PluginDesignChoice>(`/api/ui-chunks/${encodeURIComponent(plugin)}/design/choice`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...choice, brainId }),
  })
}

export function findWorkspaceChunks(
  surface: DrawerSide | 'page', query: string, signal?: AbortSignal, plugin?: string,
  brainId?: string, page?: { limit: number; offset: number },
) {
  const params = new URLSearchParams({ surface, q: query, limit: String(page?.limit ?? 24) })
  if (page) params.set('offset', String(page.offset))
  if (plugin) params.set('plugin', plugin)
  if (brainId) params.set('brain', brainId)
  return request<{ chunks: WorkspaceChunk[]; total: number }>(`/api/ui-chunks?${params}`, { signal })
}

export function readPluginDesign(plugin: string, revision: string | null, signal: AbortSignal, brainId?: string) {
  const params = new URLSearchParams()
  if (revision) params.set('revision', revision)
  if (brainId) params.set('brain', brainId)
  const query = params.size ? `?${params}` : ''
  return request<PluginDesign | { unchanged: true }>(
    `/api/ui-chunks/${encodeURIComponent(plugin)}/design/revision${query}`, { signal },
  )
}

export async function readWorkspaceChunk(key: string, surface: DrawerSide | 'page', signal?: AbortSignal, brainId?: string) {
  const [plugin, id] = key.split(':')
  const params = new URLSearchParams({ surface })
  if (brainId) params.set('brain', brainId)
  const data = await request<{ chunk: WorkspaceChunk & { html: string } }>(
    `/api/ui-chunks/${encodeURIComponent(plugin)}/${encodeURIComponent(id)}?${params}`, { signal },
  )
  return data.chunk
}
