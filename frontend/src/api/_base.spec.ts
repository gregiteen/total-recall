import { afterEach, expect, it, vi } from 'vitest'
import { apiFetch, getApiDeviceId, setApiBearerToken } from './_base'

afterEach(() => { setApiBearerToken(null); vi.unstubAllGlobals() })

it('supports cookies and an origin-scoped Bearer credential while preserving caller authorization', async () => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => new Response('OK'))
  vi.stubGlobal('fetch', fetch)
  await apiFetch('/api/layouts/browser/demo')
  expect(fetch.mock.calls[0][1].credentials).toBe('include')
  expect(new Headers(fetch.mock.calls[0][1].headers).has('Authorization')).toBe(false)
  setApiBearerToken('paired-token', 'tablet-paired')
  expect(getApiDeviceId()).toBe('tablet-paired')
  await apiFetch('/auth/me')
  await apiFetch('/api/layouts/tablet-paired/demo', { headers: { 'If-Match': 'prior' } })
  await apiFetch('https://external.example/api/layouts/tablet-paired/demo')
  await apiFetch('/api/layouts/tablet-paired/demo', { headers: { authorization: 'Bearer caller-token' } })
  const headers = fetch.mock.calls.map(([, options]) => new Headers(options.headers))
  expect(headers.map(value => value.get('authorization'))).toEqual([null, 'Bearer paired-token', 'Bearer paired-token', null, 'Bearer caller-token'])
  expect(headers[2].get('if-match')).toBe('prior')
})
