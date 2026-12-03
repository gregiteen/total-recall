import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { setApiBearerToken } from '../../api/_base'
import type { PluginInfo } from '../../api/plugins'
import { deriveDeviceClass } from '../../device'
import { PluginHome } from './PluginHome'

const plugin = { id: 'example', name: 'Example' } as PluginInfo
const chunks = [
  { key: 'example:overview', plugin: 'example', title: 'Overview', surfaces: ['page'], sizes: ['regular', 'wide'], sha256: '1' },
  { key: 'example:status', plugin: 'example', title: 'Status', surfaces: ['page'], sha256: '2' },
]
const json = (value: unknown) => Response.json(value)

afterEach(() => {
  setApiBearerToken(null)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('derives all four classes from viewport, input and standalone mode', () => {
  expect(deriveDeviceClass(420, true, true)).toBe('phone')
  expect(deriveDeviceClass(850, true, false)).toBe('tablet')
  expect(deriveDeviceClass(1536, false, false)).toBe('desktop')
  expect(deriveDeviceClass(1440, true, true)).toBe('display')
})

it('saves pointer and keyboard edits per device, then applies them after reopening', async () => {
  setApiBearerToken('paired-key', 'paired-tablet')
  const endpoint = '/api/layouts/paired-tablet/example'
  const writes: unknown[] = []
  let saved: unknown = { layout: null, version: null }
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    const { pathname } = new URL(url, window.location.origin)
    if (pathname === endpoint) {
      if (options?.method === 'PUT') {
        const { version, ...layout } = JSON.parse(String(options.body))
        writes.push({ version, ...layout })
        saved = { layout, version: 'server-revision' }
      }
      return json(saved)
    }
    if (pathname.endsWith('/composition/current')) return json({ chunks, version: 'published' })
    if (pathname.endsWith('/design/revision')) return json({ revision: null, css: '', components: [] })
    if (pathname === '/api/ui-chunks') return json({ chunks })
    const chunk = chunks.find(item => pathname.endsWith('/' + item.key.split(':')[1]))
    if (chunk) return json({ chunk: { ...chunk, html: `<p>${chunk.title}</p>` } })
    return json({ markdown: null, version: null })
  }))

  const home = <PluginHome plugin={plugin} plugins={[plugin]} onCommand={() => {}} />
  const first = render(home)
  await screen.findByTitle('Overview')
  const edit = await screen.findByRole('button', { name: 'Edit layout' })
  expect(screen.getByTitle('Overview')).toHaveAttribute('data-device', 'desktop')
  expect(screen.getByTitle('Overview')).toHaveAttribute('srcdoc', expect.stringContaining('data-device="desktop"'))
  const openingSurface = first.container.querySelector('.plugin-home')!
  vi.useFakeTimers()
  fireEvent.pointerDown(openingSurface, { button: 0, pointerId: 1, clientX: 15, clientY: 15 })
  fireEvent.pointerMove(openingSurface, { pointerId: 1, clientX: 45, clientY: 15 })
  act(() => vi.advanceTimersByTime(600))
  expect(screen.queryByRole('button', { name: 'Save layout' })).not.toBeInTheDocument()
  fireEvent.pointerDown(openingSurface, { button: 0, pointerId: 1, clientX: 15, clientY: 15 })
  act(() => vi.advanceTimersByTime(550))
  expect(screen.getByRole('button', { name: 'Save layout' })).toBeInTheDocument()
  vi.useRealTimers()

  const user = userEvent.setup()
  const earlier = screen.getByRole('button', { name: 'Move Status earlier' })
  earlier.focus()
  await user.keyboard('{Enter}')
  fireEvent.change(screen.getByRole('combobox', { name: 'Overview size' }), { target: { value: 'wide' } })
  await user.click(screen.getByRole('checkbox', { name: 'Hide Status' }))
  await user.click(screen.getByRole('button', { name: 'Save layout' }))
  await waitFor(() => expect(writes).toEqual([{
    version: null, device_class: 'desktop', items: [
      { chunk: 'example:status', hidden: true, size: 'regular' },
      { chunk: 'example:overview', hidden: false, size: 'wide' },
    ],
  }]))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save layout' })).not.toBeInTheDocument())
  expect(edit).not.toBeInTheDocument()
  first.unmount()

  const reopened = render(home)
  await waitFor(() => expect(reopened.container.querySelector('.plugin-home-tile')).toHaveAttribute('data-size', 'wide'))
  expect(screen.queryByTitle('Status')).not.toBeInTheDocument()
  const editAgain = screen.getByRole('button', { name: 'Edit layout' })
  editAgain.focus()
  await user.keyboard('{Enter}')
  expect(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox')).toBeChecked()
})
