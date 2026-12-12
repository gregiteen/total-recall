import { apiFetch, API_BASE } from './_base'

// Host-account preferences are intentionally outside the selected project brain.
// Only the dedicated Remote Home panel can call this bridge. The server owns
// identity, revision validation, scope checks and layout schema validation.
export async function runHomeProfile(action: unknown, input: unknown, signal: AbortSignal) {
  const path = API_BASE + '/api/layout-profiles/vibebrain-remote'
  if (action !== 'read' && action !== 'create' && action !== 'select' && action !== 'save') {
    throw new Error('Invalid Home profile operation.')
  }
  let options: RequestInit = { cache: 'no-store', signal }
  if (action !== 'read') {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid Home profile fields.')
    const fields = input as Record<string, unknown>
    const allowed = action === 'create' ? ['version', 'label'] : action === 'select' ? ['version', 'profileId'] : ['version', 'profileId', 'layout']
    if (Object.keys(fields).some(key => !allowed.includes(key)) || !Object.hasOwn(fields, 'version')) throw new Error('Invalid Home profile fields.')
    const body = JSON.stringify({ ...fields, action })
    if (new TextEncoder().encode(body).length > 100000) throw new Error('Home profile request is too large.')
    options = { ...options, method: 'PUT', headers: { 'Content-Type': 'application/json' }, body }
  }
  const response = await apiFetch(path, options, 'host')
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(typeof result?.error === 'string' ? result.error : `Home profiles returned HTTP ${response.status}.`)
  }
  return response.json()
}
