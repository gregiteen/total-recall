import { useState, useRef, useEffect } from "react"
import {
  meshLogin,
  sendGatewayLink,
  registerGatewayUsername,
  verifyGatewayCode,
  claimGatewaySession,
  getAuthStatus,
  setupPassword,
  login,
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

type GatewayView = "greet" | "waiting" | "switch" | "register"

function isMeshHostname(): boolean {
  try {
    const host = window.location?.hostname || ""
    return host.includes(".mesh.") || host.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(host)
  } catch {
    return false
  }
}

function readUsernameCookie(): string {
  try {
    const match = document.cookie.match(/(?:^|;\s*)tr_username=([^;]+)/)
    return match ? decodeURIComponent(match[1]).trim() : ""
  } catch {
    return ""
  }
}

export default function LoginPage({ onAuthenticated, onCancel }: Props) {
  const [providers, setProviders] = useState<AuthProvidersResponse | null>(null)
  const [isFirstTime, setIsFirstTime] = useState(false)
  const [statusLoading, setStatusLoading] = useState(true)
  const [view, setView] = useState<GatewayView>("greet")

  const [username, setUsername] = useState(() => readUsernameCookie())
  const [displayName, setDisplayName] = useState("")
  const [regUsername, setRegUsername] = useState("")
  const [regDisplayName, setRegDisplayName] = useState("")
  const [regPhone, setRegPhone] = useState("")
  const [regTelegram, setRegTelegram] = useState("")

  const [challengeId, setChallengeId] = useState<string | undefined>(undefined)
  const [activeChannel, setActiveChannel] = useState<"sms" | "telegram" | "email">("sms")
  const [maskedDestination, setMaskedDestination] = useState<string | null>(null)
  const [passcode, setPasscode] = useState("")
  const [localSetupSecret, setLocalSetupSecret] = useState("")

  const [loading, setLoading] = useState(false)
  const [passkeyLoading, setPasskeyLoading] = useState(false)
  const [meshLoading, setMeshLoading] = useState(false)
  const [error, setError] = useState("")
  const [statusMessage, setStatusMessage] = useState("")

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
          const prov = await getAuthProviders(readUsernameCookie() || undefined)
          if (prov) {
            setProviders(prov)
            if (prov.gateway?.known_user) {
              setUsername(prov.gateway.known_user.username)
              setDisplayName(prov.gateway.known_user.display_name)
            }
          }
        }
      } catch {
        // ignore provider check error
      } finally {
        setStatusLoading(false)
      }
    }
    void checkConfig()
  }, [])

  // Poll for mobile magic-link tap approval while waiting
  useEffect(() => {
    if (view !== "waiting") return
    let active = true
    const poll = async () => {
      if (!active || typeof claimGatewaySession !== "function") return
      const res = await claimGatewaySession()
      if (active && res.status === "approved") {
        onAuthenticated()
      }
    }
    const timer = window.setInterval(() => {
      void poll()
    }, 2000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [view, onAuthenticated])

  useEffect(() => {
    inputRef.current?.focus()
  }, [view, isFirstTime])

  const gateway = providers?.gateway
  const gatewayEnabled = Boolean(gateway?.enabled || providers?.passwordless?.enabled)
  const knownUser = gateway?.known_user
  const effectiveName = displayName || knownUser?.display_name || (username ? username.charAt(0).toUpperCase() + username.slice(1) : "")
  const hasMeshLogin = Boolean(providers?.mesh?.eligible)
  const isMeshOrigin = hasMeshLogin || isMeshHostname()
  const anyBusy = loading || passkeyLoading || meshLoading

  function currentNextPath(): string {
    try {
      const p = (window.location?.pathname || "/") + (window.location?.search || "")
      return p.startsWith("/") ? p : "/"
    } catch {
      return "/"
    }
  }

  async function handleTextLink(e?: React.FormEvent, explicitUser?: string) {
    e?.preventDefault()
    if (anyBusy) return
    const targetUser = (explicitUser ?? username).trim()
    setLoading(true)
    setError("")
    setStatusMessage("")
    try {
      const res = await sendGatewayLink({
        username: targetUser || undefined,
        channel: "auto",
        nextPath: currentNextPath(),
        appName: "Present",
      })
      if (res.ok) {
        setChallengeId(res.challengeId)
        if (res.username) setUsername(res.username)
        if (res.displayName) setDisplayName(res.displayName)
        const ch = (res.channel as "sms" | "telegram" | "email") || "sms"
        setActiveChannel(ch)
        setMaskedDestination(res.maskedDestination ?? null)
        setPasscode("")
        setView("waiting")
        const via = ch === "telegram"
          ? (res.fallbackFrom === "sms" ? "Telegram (SMS fallback)" : "Telegram")
          : ch === "sms"
            ? "SMS"
            : "Email"
        const dest = res.maskedDestination ? ` to ${res.maskedDestination}` : ""
        setStatusMessage(`Link & passcode sent via ${via}${dest}. Tap the link on your phone to unlock here and open Present.`)
      } else {
        setError(res.error || "Unable to send sign-in link")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    if (!regUsername.trim()) {
      setError("Choose a username to continue")
      return
    }
    if (!regPhone.trim() && !regTelegram.trim()) {
      setError("Enter a mobile number for SMS or a Telegram chat ID")
      return
    }
    setLoading(true)
    setError("")
    setStatusMessage("")
    try {
      const res = await registerGatewayUsername({
        username: regUsername.trim(),
        displayName: regDisplayName.trim() || undefined,
        phone: regPhone.trim() || undefined,
        telegramChatId: regTelegram.trim() || undefined,
        nextPath: currentNextPath(),
        appName: "Present",
      })
      if (res.ok) {
        setChallengeId(res.challengeId)
        setUsername(regUsername.trim().toLowerCase())
        setDisplayName(regDisplayName.trim() || regUsername.trim())
        setActiveChannel((res.channel as "sms" | "telegram" | "email") || "sms")
        setMaskedDestination(res.maskedDestination ?? null)
        setPasscode("")
        setView("waiting")
        setStatusMessage(`Verification link & passcode sent${res.maskedDestination ? ` to ${res.maskedDestination}` : ""}. Tap or enter the code to activate @${regUsername.trim().toLowerCase()}.`)
      } else {
        setError(res.error || "Unable to register username")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  async function handleVerifyPasscode(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    const clean = passcode.trim()
    if (!/^\d{6}$/.test(clean)) {
      setError("Enter the 6-digit passcode")
      return
    }
    setLoading(true)
    setError("")
    try {
      const res = await verifyGatewayCode({ challengeId, code: clean })
      if (res.ok) {
        onAuthenticated()
      } else {
        setError(res.error || "Invalid or expired passcode")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  async function handleMeshLogin() {
    if (anyBusy) return
    setMeshLoading(true)
    setError("")
    try {
      const res = await meshLogin()
      if (res.ok) onAuthenticated()
      else setError(res.error || "Mesh sign-in failed")
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setMeshLoading(false)
    }
  }

  async function handlePasskeyLogin() {
    if (anyBusy) return
    setPasskeyLoading(true)
    setError("")
    try {
      if (!browserSupportsWebAuthn()) {
        setError("Your browser does not support WebAuthn passkeys.")
        return
      }
      const options = await passkeyLoginOptions()
      const authResp = await startAuthentication(options)
      const verifyRes = await passkeyLoginVerify(authResp)
      if (verifyRes.ok) onAuthenticated()
      else setError(verifyRes.error || "Passkey verification failed")
    } catch (err: any) {
      if (err?.name === "NotAllowedError") setError("Passkey request was dismissed.")
      else setError(err?.message || "Failed to authenticate with passkey.")
    } finally {
      setPasskeyLoading(false)
    }
  }

  async function handleLocalFirstTimeSetup(e: React.FormEvent) {
    e.preventDefault()
    if (anyBusy) return
    if (localSetupSecret.length < 8) {
      setError("Recovery key must be at least 8 characters")
      return
    }
    setLoading(true)
    setError("")
    try {
      const res = await setupPassword(localSetupSecret)
      if (res.ok) {
        const loginRes = await login(localSetupSecret)
        if (loginRes.ok) onAuthenticated()
        else setIsFirstTime(false)
      } else {
        setError(res.error || "Failed to initialize local brain")
      }
    } catch {
      setError("Network error — is the server running?")
    } finally {
      setLoading(false)
    }
  }

  if (statusLoading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--bg-primary)" }}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2.5" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite" }}>
          <path d="M21 12a9 9 0 1 1-6.219-8.56"/>
        </svg>
        <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      </div>
    )
  }

  const inputStyle = (hasErr: boolean) => ({
    background: "rgba(7, 11, 20, 0.72)",
    border: `1px solid ${hasErr ? "rgba(248,113,113,0.55)" : "var(--border)"}`,
    borderRadius: 12,
    padding: "12px 16px",
    color: "var(--text-primary)",
    fontSize: 14,
    outline: "none",
    width: "100%",
    boxSizing: "border-box" as const,
  })

  if (isFirstTime && !gatewayEnabled) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <div style={{ textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 14 }}>
            <BrandMark variant="lockup" height={52} plate alt="Present" />
            <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: 0 }}>Initialize Local Brain</h1>
            <p style={{ fontSize: 13.5, color: "var(--text-secondary)", margin: 0 }}>Claim this local host before enrolling SMS &amp; Telegram Trusted Gateway.</p>
          </div>
          <form onSubmit={handleLocalFirstTimeSetup} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <label htmlFor="local-claim-key" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
              Host Recovery Key
            </label>
            <input
              id="local-claim-key"
              ref={inputRef}
              type="password"
              value={localSetupSecret}
              onChange={e => { setLocalSetupSecret(e.target.value); setError("") }}
              placeholder="Minimum 8 characters"
              style={inputStyle(Boolean(error))}
            />
            {error && <div role="alert" style={{ color: "#fca5a5", fontSize: 13 }}>{error}</div>}
            <button type="submit" className="btn btn-primary" disabled={anyBusy || !localSetupSecret} style={{ width: "100%", justifyContent: "center", padding: "12px 0", borderRadius: 12 }}>
              {loading ? "Claiming…" : "Claim Brain & Continue"}
            </button>
          </form>
        </div>
      </div>
    )
  }

  const heading = view === "register"
    ? "Register Username"
    : view === "switch"
      ? "Sign in with Username"
      : view === "waiting"
        ? "Check your phone"
        : effectiveName
          ? `Welcome back, ${effectiveName}`
          : "Welcome back"

  const subtitle = view === "register"
    ? "Create a passwordless username backed by SMS or Telegram."
    : view === "switch"
      ? "Enter your username to text a one-tap sign-in link."
      : view === "waiting"
        ? "Tapping the link approves this screen and opens Present on your phone."
        : effectiveName
          ? `Signed-in handle @${username || knownUser?.username} · one tap to text your sign-in link.`
          : "Trusted Gateway · passwordless SMS & Telegram magic link"

  return (
    <div className="login-shell">
      <div className="login-card">
        <div style={{ textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 16 }}>
          <BrandMark variant="lockup" height={56} plate alt="Present" />
          <div>
            <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--text-primary)", margin: 0, letterSpacing: "-0.03em" }}>
              {heading}
            </h1>
            <p style={{ fontSize: 13.5, color: "var(--text-secondary)", margin: "8px 0 0", lineHeight: 1.5 }}>
              {subtitle}
            </p>
          </div>
        </div>

        {view === "greet" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {!effectiveName && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label htmlFor="gateway-username" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                  Username
                </label>
                <input
                  id="gateway-username"
                  ref={inputRef}
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={e => { setUsername(e.target.value); setError("") }}
                  placeholder="Enter your username"
                  disabled={anyBusy}
                  style={inputStyle(Boolean(error))}
                />
              </div>
            )}

            <button
              type="button"
              id="btn-text-magic-link"
              onClick={() => void handleTextLink()}
              disabled={anyBusy}
              className="btn btn-primary"
              style={{
                width: "100%",
                minHeight: 48,
                justifyContent: "center",
                fontSize: 14.5,
                fontWeight: 600,
                borderRadius: 12,
                display: "flex",
                alignItems: "center",
                gap: 8,
                background: "linear-gradient(135deg, #10b981, #0284c7)",
                border: "none",
                color: "#ffffff",
                cursor: anyBusy ? "not-allowed" : "pointer",
                boxShadow: "0 10px 26px rgba(16, 185, 129, 0.25)",
              }}
            >
              {loading ? "Sending sign-in link…" : `Text sign-in link${gateway?.masked_phone ? ` (${gateway.masked_phone})` : ""}`}
            </button>

            {hasMeshLogin && (
              <button
                type="button"
                id="btn-mesh-login"
                onClick={() => void handleMeshLogin()}
                disabled={anyBusy}
                className="btn btn-secondary"
                style={{
                  width: "100%",
                  minHeight: 44,
                  justifyContent: "center",
                  fontSize: 13.5,
                  borderRadius: 12,
                  background: "rgba(14, 165, 233, 0.14)",
                  border: "1px solid rgba(56, 189, 248, 0.38)",
                  color: "#bae6fd",
                  cursor: anyBusy ? "not-allowed" : "pointer",
                }}
              >
                {meshLoading ? "Signing in via Mesh…" : "Instant WireGuard Mesh Sign-In"}
              </button>
            )}

            {(window.isSecureContext !== false && providers?.passkey?.has_passkeys) && (
              <button
                type="button"
                id="btn-passkey-login"
                onClick={() => void handlePasskeyLogin()}
                disabled={anyBusy}
                className="btn btn-secondary"
                style={{
                  width: "100%",
                  minHeight: 44,
                  justifyContent: "center",
                  fontSize: 13.5,
                  borderRadius: 12,
                  background: "rgba(99, 102, 241, 0.12)",
                  border: "1px solid rgba(99, 102, 241, 0.35)",
                  color: "#c7d2fe",
                  cursor: anyBusy ? "not-allowed" : "pointer",
                }}
              >
                {passkeyLoading ? "Verifying Passkey…" : "Sign in with Passkey"}
              </button>
            )}

            {error && (
              <div role="alert" style={{ background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.3)", borderRadius: 12, padding: "11px 14px", fontSize: 13, color: "#fca5a5" }}>
                {error}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 12.5, padding: "6px 10px" }}
                onClick={() => { setError(""); setView("switch") }}
              >
                {effectiveName ? `Not ${effectiveName}? Switch username` : "Use another username"}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                style={{ fontSize: 12.5, padding: "6px 10px", color: "#6ee7b7" }}
                onClick={() => { setError(""); setView("register") }}
              >
                Register new username
              </button>
            </div>
            {onCancel && <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel plugin sign-in</button>}
          </div>
        )}

        {view === "switch" && (
          <form onSubmit={e => void handleTextLink(e, username)} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label htmlFor="switch-username" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Username
              </label>
              <input
                id="switch-username"
                ref={inputRef}
                type="text"
                autoComplete="username"
                value={username}
                onChange={e => { setUsername(e.target.value); setDisplayName(""); setError("") }}
                placeholder="e.g. greg"
                disabled={anyBusy}
                style={inputStyle(Boolean(error))}
              />
            </div>
            {error && <div role="alert" style={{ color: "#fca5a5", fontSize: 13 }}>{error}</div>}
            <button type="submit" className="btn btn-primary" disabled={anyBusy || !username.trim()} style={{ width: "100%", justifyContent: "center", padding: "12px 0", borderRadius: 12 }}>
              {loading ? "Sending…" : "Text Sign-In Link"}
            </button>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="btn btn-ghost" onClick={() => { setError(""); setView("greet") }}>Back</button>
              <button type="button" className="btn btn-ghost" onClick={() => { setError(""); setView("register") }}>Register new username</button>
            </div>
          </form>
        )}

        {view === "register" && (
          <form onSubmit={handleRegister} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div>
              <label htmlFor="reg-username" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                New Username
              </label>
              <input
                id="reg-username"
                ref={inputRef}
                type="text"
                value={regUsername}
                onChange={e => { setRegUsername(e.target.value); setError("") }}
                placeholder="choose_a_username"
                disabled={anyBusy}
                style={{ ...inputStyle(Boolean(error)), marginTop: 6 }}
              />
            </div>
            <div>
              <label htmlFor="reg-display-name" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                First / Display Name
              </label>
              <input
                id="reg-display-name"
                type="text"
                value={regDisplayName}
                onChange={e => { setRegDisplayName(e.target.value); setError("") }}
                placeholder="How we should greet you"
                disabled={anyBusy}
                style={{ ...inputStyle(false), marginTop: 6 }}
              />
            </div>
            <div>
              <label htmlFor="reg-phone" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Mobile Phone (SMS Magic Link)
              </label>
              <input
                id="reg-phone"
                type="tel"
                value={regPhone}
                onChange={e => { setRegPhone(e.target.value); setError("") }}
                placeholder="+1 (303) 555-0199"
                disabled={anyBusy}
                style={{ ...inputStyle(false), marginTop: 6 }}
              />
            </div>
            <div>
              <label htmlFor="reg-telegram" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Telegram Chat ID (Optional Fallback)
              </label>
              <input
                id="reg-telegram"
                type="text"
                value={regTelegram}
                onChange={e => { setRegTelegram(e.target.value); setError("") }}
                placeholder="Optional Telegram ID when SMS is out"
                disabled={anyBusy}
                style={{ ...inputStyle(false), marginTop: 6 }}
              />
            </div>
            {error && <div role="alert" style={{ color: "#fca5a5", fontSize: 13 }}>{error}</div>}
            <button type="submit" className="btn btn-primary" disabled={anyBusy} style={{ width: "100%", justifyContent: "center", padding: "12px 0", borderRadius: 12 }}>
              {loading ? "Sending verification…" : "Register & Text Magic Link"}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => { setError(""); setView("greet") }}>
              Back to sign-in
            </button>
          </form>
        )}

        {view === "waiting" && (
          <form onSubmit={handleVerifyPasscode} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div
              role="status"
              style={{
                background: "rgba(16, 185, 129, 0.12)",
                border: "1px solid rgba(16, 185, 129, 0.35)",
                borderRadius: 12,
                padding: "12px 14px",
                fontSize: 13,
                color: "#a7f3d0",
                lineHeight: 1.5,
              }}
            >
              {statusMessage || `Waiting for approval via ${activeChannel.toUpperCase()}${maskedDestination ? ` (${maskedDestination})` : ""}…`}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label htmlFor="gateway-passcode" style={{ fontSize: 11, fontWeight: 600, color: "var(--text-tertiary)", textTransform: "uppercase", letterSpacing: "0.08em" }}>
                Or Enter 6-Digit Passcode
              </label>
              <input
                id="gateway-passcode"
                ref={inputRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={passcode}
                onChange={e => { setPasscode(e.target.value.replace(/\D/g, "").slice(0, 6)); setError("") }}
                placeholder="000000"
                disabled={anyBusy}
                style={{ ...inputStyle(Boolean(error)), letterSpacing: "0.24em", textAlign: "center", fontSize: 18, fontWeight: 600 }}
              />
            </div>

            {error && <div role="alert" style={{ color: "#fca5a5", fontSize: 13 }}>{error}</div>}

            <button
              id="btn-verify-passcode"
              type="submit"
              disabled={anyBusy || passcode.trim().length < 6}
              className="btn btn-primary"
              style={{ width: "100%", justifyContent: "center", padding: "12px 0", borderRadius: 12 }}
            >
              {loading ? "Verifying…" : "Verify Passcode & Continue"}
            </button>

            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <button type="button" className="btn btn-ghost" onClick={() => void handleTextLink()}>
                Resend link
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => { setError(""); setView("greet") }}>
                Back
              </button>
            </div>
          </form>
        )}

        {window.isSecureContext === false && isMeshOrigin && (
          <p role="status" style={{ fontSize: 12, color: "var(--text-secondary)", margin: 0, textAlign: "center", lineHeight: 1.45 }}>
            Encrypted WireGuard Mesh active · use HTTPS port 3900 or 443 for Passkeys &amp; PWA install.
          </p>
        )}

        <p style={{ textAlign: "center", fontSize: 11, color: "var(--text-tertiary)", margin: 0, lineHeight: 1.5 }}>
          Trusted Gateway · zero passwords · SMS &amp; Telegram fallback
        </p>
      </div>

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  )
}
