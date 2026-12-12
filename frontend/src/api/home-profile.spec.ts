import { afterEach, describe, expect, it, vi } from 'vitest'
import { runHomeProfile } from './home-profile'
import { setApiBearerToken } from './_base'

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.removeItem('total-recall-active-brain')
  setApiBearerToken(null)
})

describe('account-scoped Home profile client', () => {
  it('uses a fixed host route, preserves auth, and omits the active project header', async () => {
    localStorage.setItem('total-recall-active-brain', 'project-fixture')
    setApiBearerToken('fixture-device-key')
    const fetch = vi.fn(async () => new Response(JSON.stringify({ activeProfile: 'default' }), { status: 200 }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await runHomeProfile('read', { version: null }, signal)
    await runHomeProfile('create', { version: null, label: 'Evening' }, signal)
    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url, options] of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect(url).toBe('/api/layout-profiles/vibebrain-remote')
      expect(options.credentials).toBe('include')
      expect(options.signal).toBe(signal)
      const headers = new Headers(options.headers)
      expect(headers.has('x-total-recall-brain')).toBe(false)
      expect(headers.get('Authorization')).toBe('Bearer fixture-device-key')
    }
    const [, write] = (fetch.mock.calls as unknown as [string, RequestInit][])[1]
    expect(write.method).toBe('PUT')
    expect(JSON.parse(String(write.body))).toEqual({ action: 'create', version: null, label: 'Evening' })
  })
  it('rejects arbitrary operations, paths, missing revisions and oversized payloads before fetching', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(runHomeProfile('delete', {}, signal)).rejects.toThrow('Invalid')
    await expect(runHomeProfile('create', { version: null, label: 'x', brain: 'other' }, signal)).rejects.toThrow('Invalid')
    await expect(runHomeProfile('save', { layout: {} }, signal)).rejects.toThrow('Invalid')
    await expect(runHomeProfile('create', { version: null, label: 'x'.repeat(100001) }, signal)).rejects.toThrow('too large')
    expect(fetch).not.toHaveBeenCalled()
  })
})
