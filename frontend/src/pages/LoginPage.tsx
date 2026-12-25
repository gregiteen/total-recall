import { useState, useRef, useEffect } from "react"
import {
  login,
  meshLogin,
  sendRecoveryCode,
  verifyRecoveryCode,
  changePassword,
  getAuthStatus,
  setupPassword,
  getAuthProviders,
  passkeyLoginOptions,
  passkeyLoginVerify,
  type AuthProvidersResponse,
} from "../api"
import { startAuthentication, browserSupportsWebAuthn } from "@simplewebauthn/browser"
import BrandMark from "../components/brand/BrandMark"

interface Props {
  onAuthenticated: () => void
  onCancel?: () => void
}

type AuthMode = "password" | "code" | "reset"
type RecoveryStep = "request" | "verify"

function isMeshHostname(): boolean {
  try {
    const host = window.location?.hostname || ""
    return host.includes(".mesh.") || host.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(host)
  } catch {
    return false
  }
}

export default function LoginPage({ onAuthenticated, onCancel }: Props) {
  const [password, setPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [error, setError] = useState("")
  const [statusMessage, setStatusMessage] = useState("")
  const [loading, setLoading] = useState(false)
  const [passkeyLoading, setPasskeyLoading] = useState(false)
  const [meshLoading, setMeshLoading] = useState(false)
  const [providers, setProviders] = useState<AuthProvidersResponse | null>(null)
  const [needsReset, setNeedsReset] = useState(false)
  const [isFirstTime, setIsFirstTime] = useState(false)
  const [statusLoading, setStatusLoading] = useState(true)

  const [authMode, setAuthMode] = useState<AuthMode>("password")
  const [recoveryStep, setRecoveryStep] = useState<RecoveryStep>("request")
  const [recoveryChannel, setRecoveryChannel] = useState<"email" | "sms">("email")
  const [recoveryDestination, setRecoveryDestination] = useState("")
  const [recoveryChallengeId, setRecoveryChallengeId] = useState<string | undefined>(undefined)
  const [recoveryMaskedDestination, setRecoveryMaskedDestination] = useState<string | null>(null)
  const [recoveryCode, setRecoveryCode] = useState("")
  const [recoveryNewPassword, setRecoveryNewPassword] = useState("")

  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    async function checkConfig() {
      try {
        const res = await getAuthStatus()
        if (res && !res.configured) {
          setIsFirstTime(true)
        }
      } catch {
        // ignore network error
      }

      try {
        if (typeof getAuthProviders === "function") {
          const prov = await getAuthProviders()
          if (prov) {
            setProviders(prov)
            if (prov.passwordless?.email) {
              setRecoveryChannel("email")
            } else if (prov.passwordless?.sms) {
              setRecoveryChannel("sms")
            }
          }
        }
      } catch {
        // ignore provider check error
      } finally {
        setStatusLoading(false)
      }
    }
    checkConfig()
  }, [])

  useEffect(() => {
    inputRef.current?.focus()
  }, [needsReset, isFirstTime, authMode, recoveryStep])

  const passwordless = providers?.passwordless
  const hasPasswordless = Boolean(passwordless?.enabled && (passwordless.email || passwordless.sms))
  const hasMeshLogin = Boolean(providers?.mesh?.eligible)
  const isMeshOrigin = hasMeshLogin || isMeshHostname()
  const anyBusy = loading || passkeyLoading || meshLoading

  function enterRecoveryMode(mode: "code" | "reset") {
    setAuthMode(mode)
    setRecoveryStep("request")
    setRecoveryCode("")
    setRecoveryNewPassword("")
    setRecoveryChallengeId(undefined)
    setRecoveryMaskedDestination(null)
    setError("")
    setStatusMessage("")
    if (passwordless?.email) setRecoveryChannel("email")
    else if (passwordless?.sms) setRecoveryChannel("sms")
  }

  function returnToPasswordMode() {
    setAuthMode("password")
    setRecoveryStep("request")
    setError("")
    setStatusMessage("")
  }

  async function handleMeshLogin() {
    if (anyBusy) return
    setMeshLoading(true)
    setError("")
    setStatusMessage("")
    try {
      const res = await meshLogin()
      if (res.ok) {
        onAuthenticated()
      } else {
        setError(res.error || "Mesh sign-in failed")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setMeshLoading(false)
    }
  }

  async function handlePasskeyLogin() {
    if (anyBusy) return
    if (providers?.passkey && !providers.passkey.has_passkeys) {
      setError("No passkeys enrolled yet. Log in with password and configure biometric passkeys in the Auth Plugin.")
      return
    }
    setPasskeyLoading(true)
    setError("")
    setStatusMessage("")
    try {
      if (!browserSupportsWebAuthn()) {
        setError("Your browser does not support WebAuthn passkeys.")
        setPasskeyLoading(false)
        return
      }
      const options = await passkeyLoginOptions()
      const authResp = await startAuthentication(options)
      const verifyRes = await passkeyLoginVerify(authResp)
      if (verifyRes.ok) {
        onAuthenticated()
      } else {
        setError(verifyRes.error || "Passkey verification failed")
      }
    } catch (err: any) {
      if (err?.name === "NotAllowedError") {
        setError("Passkey request was dismissed.")
      } else {
        setError(err.message || "Failed to authenticate with passkey.")
      }
    } finally {
      setPasskeyLoading(false)
    }
  }

  async function handleSendRecovery(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    setLoading(true)
    setError("")
    setStatusMessage("")
    try {
      const res = await sendRecoveryCode({
        channel: recoveryChannel,
        destination: recoveryDestination.trim() || undefined,
        nextPath: window.location?.pathname || "/",
      })
      if (res.ok) {
        setRecoveryChallengeId(res.challengeId)
        setRecoveryMaskedDestination(res.maskedDestination ?? null)
        setRecoveryStep("verify")
        const destLabel = res.maskedDestination || (recoveryChannel === "email" ? "your email" : "your phone")
        setStatusMessage(
          authMode === "reset"
            ? `6-digit reset code sent to ${destLabel}.`
            : `6-digit code and magic link sent to ${destLabel}.`
        )
      } else {
        setError(res.error || "Unable to send verification code")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  async function handleVerifyRecovery(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    const trimmedCode = recoveryCode.trim()
    if (!/^\d{6}$/.test(trimmedCode)) {
      setError("Enter the 6-digit verification code")
      return
    }
    if (authMode === "reset" && recoveryNewPassword.length < 8) {
      setError("New password must be at least 8 characters")
      return
    }
    setLoading(true)
    setError("")
    try {
      const res = await verifyRecoveryCode({
        challengeId: recoveryChallengeId,
        code: trimmedCode,
        ...(authMode === "reset" ? { newPassword: recoveryNewPassword } : {}),
      })
      if (res.ok) {
        onAuthenticated()
      } else {
        setError(res.error || "Invalid or expired verification code")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    setLoading(true)
    setError("")
    try {
      if (isFirstTime) {
        if (newPassword.length < 8) {
          setError("New password must be at least 8 characters")
          setLoading(false)
          return
        }
        const res = await setupPassword(newPassword)
        if (res.ok) {
          const loginRes = await login(newPassword)
          if (loginRes.ok) {
            onAuthenticated()
          } else {
            setError(loginRes.error || "Password was set, but automatic sign in failed.")
            setIsFirstTime(false)
          }
        } else {
          setError(res.error || "Failed to setup password")
        }
      } else if (needsReset) {
        if (newPassword.length < 8) {
          setError("New password must be at least 8 characters")
          setLoading(false)
          return
        }
        const res = await changePassword(newPassword)
        if (res.ok) {
          onAuthenticated()
        } else {
          setError(res.error || "Failed to change password")
        }
      } else {
        const res = await login(password)
        if (res.ok) {
          if (res.requiresPasswordReset) {
            setNeedsReset(true)
            setPassword("")
          } else {
            onAuthenticated()
          }
        } else {
          setError(res.error || "Invalid password")
        }
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  const passwordDisabled = anyBusy || ((isFirstTime || needsReset) ? !newPassword : !password)
  const verifyDisabled = anyBusy || recoveryCode.trim().length < 6 || (authMode === "reset" && recoveryNewPassword.length < 8)

  if (statusLoading) {
    return (
      <div style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "var(--bg-primary)",
      }}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite" }}>
          <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
        </svg>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    )
  }

  const inputStyle = (hasErr: boolean) => ({
    background: "rgba(7, 11, 20, 0.65)",
    border: `1px solid ${hasErr ? "rgba(248,113,113,0.55)" : "var(--border)"}`,
    borderRadius: 12,
    padding: "12px 16px",
    color: "var(--text-primary)",
    fontSize: 14,
    outline: "none",
    transition: "border-color 0.15s, box-shadow 0.15s",
    boxShadow: hasErr ? "0 0 0 3px rgba(248,113,113,0.12)" : "inset 0 1px 2px rgba(0,0,0,0.25)",
  })

  const heading = needsReset
    ? "Action Required"
    : isFirstTime
      ? "Setup Admin Password"
      : authMode === "reset"
        ? "Reset Password"
        : authMode === "code"
          ? "Code & Magic Link"
          : "Welcome back"

  const subtitle = needsReset
    ? "You must change your temporary password to continue."
    : isFirstTime
      ? "Choose a strong password to secure your local memory dashboard."
      : authMode === "reset"
        ? "Verify a 6-digit email or SMS code to set a new password."
        : authMode === "code"
          ? "Receive a 6-digit code and one-click magic link via email or SMS."
          : "Portable personal memory · any IDE"

  return (
    <div className="login-shell">
      <div className="login-card">
        <div style={{ textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 16 }}>
          {(needsReset || isFirstTime) ? (
            <div
              style={{
                width: 56,
                height: 56,
                borderRadius: 16,
                background: "linear-gradient(135deg, #f59e0b, #d97706)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                boxShadow: "0 12px 32px rgba(245, 158, 11, 0.35)",
              }}
            >
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
              </svg>
            </div>
          ) : (
            <BrandMark variant="lockup" height={56} plate alt="Total Recall" />
          )}
          <div>
            <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: 0, letterSpacing: "-0.03em" }}>
              {heading}
            </h1>
            <p style={{ fontSize: 13.5, color: "var(--text-secondary)", margin: "8px 0 0", lineHeight: 1.5 }}>
              {subtitle}
            </p>
          </div>
        </div>

        {(!needsReset && !isFirstTime && hasMeshLogin && authMode === "password") && (
          <button
            type="button"
            id="btn-mesh-login"
            onClick={handleMeshLogin}
            disabled={anyBusy}
            className="btn btn-primary"
            style={{
              width: "100%",
              minHeight: 44,
              justifyContent: "center",
              fontSize: 14,
              borderRadius: 12,
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: "linear-gradient(135deg, #0ea5e9, #2563eb)",
              border: "none",
              color: "#ffffff",
              cursor: anyBusy ? "not-allowed" : "pointer",
            }}
          >
            {meshLoading ? "Signing in via Mesh…" : "Continue with WireGuard Mesh"}
          </button>
        )}

        {(isFirstTime || needsReset || authMode === "password") ? (
          <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <input type="text" name="username" autoComplete="username" style={{ display: "none" }} />
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <label
                  htmlFor="login-password"
                  style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}
                >
                  {(needsReset || isFirstTime) ? "New Password" : "Password"}
                </label>
                {(!needsReset && !isFirstTime && hasPasswordless) && (
                  <button
                    type="button"
                    id="btn-forgot-password"
                    onClick={() => enterRecoveryMode("reset")}
                    disabled={anyBusy}
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      fontSize: 12,
                      color: "#7dd3fc",
                      cursor: "pointer",
                    }}
                  >
                    Forgot password?
                  </button>
                )}
              </div>
              <input
                id="login-password"
                ref={inputRef}
                type="password"
                value={(isFirstTime || needsReset) ? newPassword : password}
                onChange={e => {
                  if (isFirstTime || needsReset) setNewPassword(e.target.value)
                  else setPassword(e.target.value)
                  setError("")
                }}
                placeholder={(isFirstTime || needsReset) ? "Minimum 8 characters" : "Enter admin password"}
                autoComplete={(isFirstTime || needsReset) ? "new-password" : "current-password"}
                disabled={anyBusy}
                style={inputStyle(Boolean(error))}
                onFocus={e => {
                  if (!error) {
                    e.currentTarget.style.borderColor = "var(--border-accent)"
                    e.currentTarget.style.boxShadow = "0 0 0 3px var(--accent-glow)"
                  }
                }}
                onBlur={e => {
                  e.currentTarget.style.borderColor = error ? "rgba(248,113,113,0.55)" : "var(--border)"
                  e.currentTarget.style.boxShadow = error ? "0 0 0 3px rgba(248,113,113,0.12)" : "inset 0 1px 2px rgba(0,0,0,0.25)"
                }}
              />
            </div>

            {error && (
              <div
                role="alert"
                style={{
                  background: "rgba(248,113,113,0.1)",
                  border: "1px solid rgba(248,113,113,0.3)",
                  borderRadius: 12,
                  padding: "11px 14px",
                  fontSize: 13,
                  color: "#fca5a5",
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>
                </svg>
                {error}
              </div>
            )}

            <button
              id="login-submit"
              type="submit"
              disabled={passwordDisabled}
              className={passwordDisabled ? undefined : "btn btn-primary"}
              style={{
                width: "100%",
                justifyContent: "center",
                padding: "12px 0",
                fontSize: 14,
                borderRadius: 12,
                border: "none",
                cursor: passwordDisabled ? "not-allowed" : "pointer",
                background: passwordDisabled ? "var(--bg-tertiary)" : undefined,
                color: passwordDisabled ? "var(--text-tertiary)" : undefined,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              {loading ? (
                <>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite" }}>
                    <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
                  </svg>
                  {(isFirstTime || needsReset) ? "Saving…" : "Authenticating…"}
                </>
              ) : isFirstTime ? "Create Password & Continue" : needsReset ? "Save & Continue" : "Sign In"}
            </button>
            {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel plugin sign-in</button>}
          </form>
        ) : recoveryStep === "request" ? (
          <form onSubmit={handleSendRecovery} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", gap: 8 }}>
              {passwordless?.email && (
                <button
                  type="button"
                  id="btn-channel-email"
                  onClick={() => { setRecoveryChannel("email"); setError("") }}
                  style={{
                    flex: 1,
                    padding: "10px 12px",
                    borderRadius: 10,
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                    background: recoveryChannel === "email" ? "rgba(56, 189, 248, 0.16)" : "rgba(15, 23, 42, 0.55)",
                    border: `1px solid ${recoveryChannel === "email" ? "rgba(56, 189, 248, 0.55)" : "var(--border)"}`,
                    color: recoveryChannel === "email" ? "#e0f2fe" : "var(--text-secondary)",
                  }}
                >
                  Email{passwordless.masked_email ? ` (${passwordless.masked_email})` : ""}
                </button>
              )}
              {passwordless?.sms && (
                <button
                  type="button"
                  id="btn-channel-sms"
                  onClick={() => { setRecoveryChannel("sms"); setError("") }}
                  style={{
                    flex: 1,
                    padding: "10px 12px",
                    borderRadius: 10,
                    fontSize: 13,
                    fontWeight: 600,
                    cursor: "pointer",
                    background: recoveryChannel === "sms" ? "rgba(56, 189, 248, 0.16)" : "rgba(15, 23, 42, 0.55)",
                    border: `1px solid ${recoveryChannel === "sms" ? "rgba(56, 189, 248, 0.55)" : "var(--border)"}`,
                    color: recoveryChannel === "sms" ? "#e0f2fe" : "var(--text-secondary)",
                  }}
                >
                  SMS{passwordless.masked_phone ? ` (${passwordless.masked_phone})` : ""}
                </button>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label
                htmlFor="recovery-destination"
                style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}
              >
                {recoveryChannel === "email" ? "Email Address (optional override)" : "Phone Number (optional override)"}
              </label>
              <input
                id="recovery-destination"
                ref={inputRef}
                type={recoveryChannel === "email" ? "email" : "tel"}
                value={recoveryDestination}
                onChange={e => { setRecoveryDestination(e.target.value); setError("") }}
                placeholder={
                  recoveryChannel === "email"
                    ? (passwordless?.masked_email || "Use configured operator email")
                    : (passwordless?.masked_phone || "Use configured operator phone")
                }
                disabled={anyBusy}
                style={inputStyle(Boolean(error))}
              />
            </div>

            {error && (
              <div role="alert" style={{ background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.3)", borderRadius: 12, padding: "11px 14px", fontSize: 13, color: "#fca5a5" }}>
                {error}
              </div>
            )}

            <button
              id="btn-send-recovery"
              type="submit"
              disabled={anyBusy}
              className="btn btn-primary"
              style={{ width: "100%", justifyContent: "center", padding: "12px 0", fontSize: 14, borderRadius: 12, border: "none", cursor: anyBusy ? "not-allowed" : "pointer" }}
            >
              {loading ? "Sending…" : authMode === "reset" ? "Send Reset Code" : "Send Code & Magic Link"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={returnToPasswordMode}>
              Back to password
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyRecovery} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {statusMessage && (
              <div role="status" style={{ background: "rgba(56,189,248,0.1)", border: "1px solid rgba(56,189,248,0.3)", borderRadius: 12, padding: "11px 14px", fontSize: 13, color: "#bae6fd" }}>
                {statusMessage}
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label
                htmlFor="recovery-code"
                style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}
              >
                6-Digit Verification Code
              </label>
              <input
                id="recovery-code"
                ref={inputRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={recoveryCode}
                onChange={e => { setRecoveryCode(e.target.value.replace(/\D/g, "").slice(0, 6)); setError("") }}
                placeholder="000000"
                disabled={anyBusy}
                style={{ ...inputStyle(Boolean(error)), letterSpacing: "0.24em", textAlign: "center", fontSize: 18, fontWeight: 600 }}
              />
            </div>

            {authMode === "reset" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <label
                  htmlFor="recovery-new-password"
                  style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}
                >
                  New Password
                </label>
                <input
                  id="recovery-new-password"
                  type="password"
                  autoComplete="new-password"
                  value={recoveryNewPassword}
                  onChange={e => { setRecoveryNewPassword(e.target.value); setError("") }}
                  placeholder="Minimum 8 characters"
                  disabled={anyBusy}
                  style={inputStyle(Boolean(error))}
                />
              </div>
            )}

            {error && (
              <div role="alert" style={{ background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.3)", borderRadius: 12, padding: "11px 14px", fontSize: 13, color: "#fca5a5" }}>
                {error}
              </div>
            )}

            <button
              id="btn-verify-recovery"
              type="submit"
              disabled={verifyDisabled}
              className={verifyDisabled ? undefined : "btn btn-primary"}
              style={{
                width: "100%",
                justifyContent: "center",
                padding: "12px 0",
                fontSize: 14,
                borderRadius: 12,
                border: "none",
                cursor: verifyDisabled ? "not-allowed" : "pointer",
                background: verifyDisabled ? "var(--bg-tertiary)" : undefined,
                color: verifyDisabled ? "var(--text-tertiary)" : undefined,
              }}
            >
              {loading ? "Verifying…" : authMode === "reset" ? "Reset Password & Continue" : "Verify Code & Continue"}
            </button>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="btn btn-ghost" onClick={() => setRecoveryStep("request")}>
                Resend code
              </button>
              <button type="button" className="btn btn-ghost" onClick={returnToPasswordMode}>
                Back to password
              </button>
            </div>
            {recoveryMaskedDestination && (
              <p style={{ textAlign: "center", fontSize: 11.5, color: "var(--text-tertiary)", margin: 0 }}>
                Check {recoveryMaskedDestination} for your code or one-click magic link.
              </p>
            )}
          </form>
        )}

        {window.isSecureContext === false && (
          <p role="status" style={{ fontSize: 12, color: "var(--text-secondary)", margin: 0, textAlign: "center", lineHeight: 1.45 }}>
            {isMeshOrigin
              ? "Connected over encrypted WireGuard Mesh. Use Mesh sign-in, password, or Email/SMS code (passkeys require HTTPS)."
              : "Installation and passkeys require an HTTPS connection."}
          </p>
        )}

        {(!needsReset && !isFirstTime && authMode === "password" && (hasPasswordless || (window.isSecureContext !== false && providers?.passkey?.has_passkeys))) && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: -4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, margin: "6px 0" }}>
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
              <span style={{ fontSize: 11, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                OR
              </span>
              <div style={{ flex: 1, height: 1, background: "var(--border)" }} />
            </div>

            {hasPasswordless && (
              <button
                type="button"
                id="btn-passwordless-mode"
                onClick={() => enterRecoveryMode("code")}
                disabled={anyBusy}
                className="btn btn-secondary"
                style={{
                  width: "100%",
                  minHeight: 44,
                  justifyContent: "center",
                  fontSize: 13.5,
                  borderRadius: 12,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  background: "rgba(56, 189, 248, 0.1)",
                  borderColor: "rgba(56, 189, 248, 0.32)",
                  color: "#bae6fd",
                  cursor: anyBusy ? "not-allowed" : "pointer",
                }}
              >
                Email or SMS Code / Magic Link
              </button>
            )}

            {(window.isSecureContext !== false && providers?.passkey?.has_passkeys) && (
              <button
                type="button"
                id="btn-passkey-login"
                onClick={handlePasskeyLogin}
                disabled={anyBusy}
                className="btn btn-secondary"
                style={{
                  width: "100%",
                  minHeight: 44,
                  justifyContent: "center",
                  fontSize: 13.5,
                  borderRadius: 12,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  background: "rgba(99, 102, 241, 0.12)",
                  borderColor: "rgba(99, 102, 241, 0.35)",
                  color: "#c7d2fe",
                  cursor: anyBusy ? "not-allowed" : "pointer",
                }}
              >
                {passkeyLoading ? (
                  <>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite" }}>
                      <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
                    </svg>
                    Verifying Passkey…
                  </>
                ) : (
                  <>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M7 12a5 5 0 0 1 9.9-1" />
                      <path d="M8.5 16.5a8 8 0 0 1 10.5-3.5" />
                      <path d="M5 12a7 7 0 0 1 14 0" />
                    </svg>
                    Sign in with Passkey
                  </>
                )}
              </button>
            )}
          </div>
        )}

        {(!needsReset && !isFirstTime) && (
          <p style={{ textAlign: "center", fontSize: 11, color: "var(--text-tertiary)", margin: 0, lineHeight: 1.5 }}>
            Local-first memory · secure sign-in
          </p>
        )}
      </div>

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  )
}
