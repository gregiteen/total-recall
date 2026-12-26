// ─── Auth domain ──────────────────────────────────────────────────────────────

import { API_BASE, apiFetch, setApiBearerToken } from './_base'

export async function checkSession(): Promise<boolean> {
  try {
    const res = await apiFetch(API_BASE + '/auth/me', { cache: 'no-store' })
    return res.ok
  } catch {
    return false
  }
}

export async function login(password: string): Promise<{ ok: boolean; requiresPasswordReset?: boolean; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ password }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true, requiresPasswordReset: data.requiresPasswordReset }
    return { ok: false, error: data.error || 'Invalid password' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function meshLogin(): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/mesh-login', {
      method: 'POST',
      credentials: 'include',
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true }
    return { ok: false, error: data.error || 'Mesh sign-in requires a direct WireGuard mesh connection' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export interface GatewaySendResponse {
  ok: boolean
  challengeId?: string
  channel?: 'sms' | 'telegram' | 'email'
  fallbackFrom?: string
  username?: string
  displayName?: string
  maskedDestination?: string | null
  mobileTargetUrl?: string
  expiresInSeconds?: number
  error?: string
}

export async function sendGatewayLink(params: {
  username?: string
  channel?: 'auto' | 'sms' | 'telegram' | 'email'
  destination?: string
  nextPath?: string
  mobileTargetUrl?: string
  appName?: string
}): Promise<GatewaySendResponse> {
  try {
    const res = await fetch(API_BASE + '/auth/gateway/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true, ...data }
    return { ok: false, error: data.error || 'Unable to send sign-in link' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function registerGatewayUsername(params: {
  username: string
  displayName?: string
  phone?: string
  telegramChatId?: string
  email?: string
  presentUser?: boolean
  nextPath?: string
  mobileTargetUrl?: string
  appName?: string
}): Promise<GatewaySendResponse> {
  try {
    const res = await fetch(API_BASE + '/auth/gateway/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true, ...data }
    return { ok: false, error: data.error || 'Unable to register username' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function verifyGatewayCode(params: {
  challengeId?: string
  code: string
}): Promise<{ ok: boolean; user?: string; displayName?: string; nextPath?: string; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/gateway/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true, ...data }
    return { ok: false, error: data.error || 'Invalid or expired passcode' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function claimGatewaySession(): Promise<{
  ok: boolean
  status: 'waiting' | 'approved'
  user?: string
  displayName?: string
  nextPath?: string
}> {
  try {
    const res = await fetch(API_BASE + '/auth/gateway/claim', {
      method: 'POST',
      credentials: 'include',
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok && data.status === 'approved') {
      return { ok: true, status: 'approved', user: data.user, displayName: data.displayName, nextPath: data.nextPath }
    }
    return { ok: true, status: 'waiting' }
  } catch {
    return { ok: false, status: 'waiting' }
  }
}

export interface RecoverySendResponse {
  ok: boolean
  challengeId?: string
  channel?: 'email' | 'sms' | 'telegram'
  maskedDestination?: string | null
  expiresInSeconds?: number
  error?: string
}

export async function sendRecoveryCode(params: {
  channel: 'email' | 'sms' | 'telegram'
  destination?: string
  nextPath?: string
}): Promise<RecoverySendResponse> {
  try {
    const res = await fetch(API_BASE + '/auth/recovery/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      return {
        ok: true,
        challengeId: data.challengeId,
        channel: data.channel,
        maskedDestination: data.maskedDestination ?? null,
        expiresInSeconds: data.expiresInSeconds,
      }
    }
    return { ok: false, error: data.error || 'Unable to send verification code' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function verifyRecoveryCode(params: {
  challengeId?: string
  code: string
  newPassword?: string
}): Promise<{ ok: boolean; passwordUpdated?: boolean; nextPath?: string; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/recovery/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(params),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) {
      return {
        ok: true,
        passwordUpdated: Boolean(data.passwordUpdated),
        nextPath: data.nextPath,
      }
    }
    return { ok: false, error: data.error || 'Invalid or expired verification code' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function changePassword(newPassword: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ newPassword }),
    })
    if (res.ok) return { ok: true }
    const data = await res.json().catch(() => ({}))
    return { ok: false, error: data.error || 'Failed to change password' }
  } catch {
    return { ok: false, error: 'Network error' }
  }
}

export async function getAuthStatus(): Promise<{ configured: boolean }> {
  try {
    const res = await fetch(API_BASE + '/auth/status')
    if (res.ok) return await res.json()
    return { configured: true }
  } catch {
    return { configured: true }
  }
}

export async function setupPassword(newPassword: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true }
    return { ok: false, error: data.error || 'Failed to setup password' }
  } catch {
    return { ok: false, error: 'Network error — is the server running?' }
  }
}

export async function logout(): Promise<void> {
  setApiBearerToken(null)
  await fetch(API_BASE + '/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {})
}

export interface PasswordlessProviderInfo {
  enabled: boolean
  email: boolean
  sms: boolean
  masked_email: string | null
  masked_phone: string | null
}

export interface GatewayProviderInfo {
  enabled: boolean
  sms: boolean
  telegram: boolean
  email?: boolean
  allow_registration?: boolean
  present_home_path?: string
  masked_phone: string | null
  masked_telegram: string | null
  known_user: {
    username: string
    display_name: string
    present_user: boolean
  } | null
}

export interface MeshProviderInfo {
  eligible: boolean
  paused: boolean
}

export interface AuthProvidersResponse {
  password: { configured: boolean }
  passkey: { enabled: boolean; has_passkeys: boolean; count: number }
  google?: { configured: boolean; client_id: string | null }
  passwordless?: PasswordlessProviderInfo
  gateway?: GatewayProviderInfo
  mesh?: MeshProviderInfo
}

export async function getAuthProviders(username?: string): Promise<AuthProvidersResponse> {
  try {
    const qs = username ? `?username=${encodeURIComponent(username)}` : ''
    const res = await fetch(API_BASE + '/auth/providers' + qs, { credentials: 'include' })
    if (res.ok) return await res.json()
    return {
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
    }
  } catch {
    return {
      password: { configured: true },
      passkey: { enabled: false, has_passkeys: false, count: 0 },
    }
  }
}

export async function passkeyLoginOptions(): Promise<any> {
  const res = await fetch(API_BASE + '/auth/passkey/options', {
    method: 'POST',
    credentials: 'include',
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new Error(data.error || 'Failed to start passkey login')
  }
  return res.json()
}

export async function passkeyLoginVerify(response: any): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(API_BASE + '/auth/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ response }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { ok: true }
    return { ok: false, error: data.error || 'Passkey verification failed' }
  } catch {
    return { ok: false, error: 'Network error during passkey verification' }
  }
}
