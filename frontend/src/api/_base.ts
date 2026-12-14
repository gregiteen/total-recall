// ─── Shared API base — imported by all domain modules ────────────────────────

import type { HealthData, MemoryNode, SandboxResult, Conflict, UsageData, ConfigJson } from '../types'
export type { HealthData, MemoryNode, SandboxResult, Conflict, UsageData, ConfigJson }

export let API_BASE = localStorage.getItem('TOTAL_RECALL_API_BASE') || ''

export function getApiBase() { return API_BASE }
export function setApiBase(url: string) {
  API_BASE = url
  localStorage.setItem('TOTAL_RECALL_API_BASE', url)
  window.location.reload()
}

// ─── Global 401 handler ────────────────────────────────────────────────────────
// A plugin may require additional authorization without ending the dashboard
// session. Notify the shell only after the host confirms both a required-login
// policy and an expired session.
type UnauthedCallback = () => void
let onUnauthed: UnauthedCallback | null = null
export function registerUnauthedCallback(cb: UnauthedCallback) { onUnauthed = cb }
export function clearUnauthedCallback() { onUnauthed = null }

let bearer: { token: string; origin: string; deviceId?: string } | undefined
let checkingSession: Promise<void> | undefined

function notifyExpiredSession(headers: Headers) {
  if (checkingSession) return checkingSession
  checkingSession = (async () => {
    try {
      const policy = await fetch(API_BASE + '/auth/status', { credentials: 'include', cache: 'no-store' })
      if (!policy.ok || (await policy.json()).login_required !== true) return
      const sessionHeaders = new Headers()
      const authorization = headers.get('authorization')
      if (authorization) sessionHeaders.set('authorization', authorization)
      const session = await fetch(API_BASE + '/auth/me', {
        credentials: 'include', cache: 'no-store', headers: sessionHeaders,
      })
      if (session.status === 401) onUnauthed?.()
    } catch {
      // A network or policy lookup failure is an operation error, not proof of logout.
    }
  })().finally(() => { checkingSession = undefined })
  return checkingSession
}

/** Use the credential supplied by the caller's authenticated device flow for this API origin. */
export function setApiBearerToken(token: string | null, deviceId?: string) {
  bearer = token ? { token, deviceId, origin: new URL(API_BASE || window.location.origin, window.location.href).origin } : undefined
}

export function getApiDeviceId() { return bearer?.deviceId }

export async function apiFetch(url: string, options: RequestInit = {}, scope: 'brain' | 'host' = 'brain'): Promise<Response> {
  const activeBrain = localStorage.getItem('total-recall-active-brain');
  const headers = new Headers(options.headers || {});
  if (scope === 'host') {
    headers.delete('x-total-recall-brain');
  } else if (activeBrain) {
    headers.set('x-total-recall-brain', activeBrain);
  }
  if (bearer && !headers.has('Authorization')) {
    const target = new URL(url, window.location.href)
    if (target.origin === bearer.origin && /^\/(?:api\/|v1\/|auth\/me$)/.test(target.pathname)) {
      headers.set('Authorization', `Bearer ${bearer.token}`)
    }
  }

  const res = await fetch(url, { credentials: 'include', ...options, headers })
  if (res.status === 401) {
    const target = new URL(url, window.location.href)
    if (target.origin === new URL(API_BASE || window.location.origin, window.location.href).origin) {
      await notifyExpiredSession(headers)
    }
  }
  return res
}

export async function get<T = unknown>(path: string): Promise<T> {
  const res = await apiFetch(API_BASE + path);
  if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`);
  return res.json();
}

export async function post<T = unknown>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(API_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`POST ${path} failed: ${res.status}`);
  return res.json();
}

export async function patch<T = unknown>(path: string, body: unknown): Promise<T> {
  const res = await apiFetch(API_BASE + path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`PATCH ${path} failed: ${res.status}`);
  return res.json();
}

export async function del<T = unknown>(path: string): Promise<T> {
  const res = await apiFetch(API_BASE + path, {
    method: 'DELETE'
  });
  if (!res.ok) throw new Error(`DELETE ${path} failed: ${res.status}`);
  return res.json();
}
