import { useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { connectClient, createMemory, readMemory } from '../api'
import BrandMark, { BRAND } from '../components/brand/BrandMark'
import './OnboardingPage.css'

const STORAGE_KEY = 'tr-onboarding-v2'
const IDENTITY_KEY = 'tr-assistant-identity'
const STEPS = ['Welcome', 'Your memory', 'Connect your tools', 'Ready']
const CLIENTS = [
  { id: 'claude-code', name: 'Claude Code', logo: 'claude-code', detail: 'Carry your preferences into Claude sessions.' },
  { id: 'codex', name: 'Codex', logo: 'openai', detail: 'Give Codex your project instructions.' },
  { id: 'cursor', name: 'Cursor', logo: 'cursor', detail: 'Keep your workspace rules close to your code.' },
  { id: 'gemini', name: 'Gemini CLI', logo: 'gemini', detail: 'Use the same memory in Gemini sessions.' },
]

export function toCliAlias(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return /^[a-z][a-z0-9-]{0,31}$/.test(clean) ? clean : 'present'
}

interface Progress {
  step?: number
  assistantName?: string
  identitySaved?: boolean
  fact?: string
  memorySlug?: string
  saved?: boolean
  connected?: string[]
}

function loadProgress(): Progress {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') } catch { return {} }
}

export default function OnboardingPage() {
  const navigate = useNavigate()
  const [requested] = useSearchParams()
  const [initial] = useState(loadProgress)
  const [step, setStep] = useState(Math.min(3, Math.max(0, Number(initial.step) || 0)))
  const [assistantName, setAssistantName] = useState(initial.assistantName || BRAND.wordmark || 'present')
  const [identitySaved, setIdentitySaved] = useState(initial.identitySaved === true)
  const [fact, setFact] = useState(initial.fact || '')
  const [memorySlug, setMemorySlug] = useState(initial.memorySlug || '')
  const [saved, setSaved] = useState(initial.saved === true)
  const [connected, setConnected] = useState<string[]>(initial.connected || [])
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const brainChoices = (localStorage.getItem('total-recall-active-brain') || 'global').split(',').filter(Boolean)
  const [brain, setBrain] = useState(brainChoices[0] || 'global')

  const cliAlias = toCliAlias(assistantName)
  const displayAssistant = assistantName.trim() || BRAND.displayName

  function persist(values: Progress = {}) {
    const next = { step, assistantName, identitySaved, fact, memorySlug, saved, connected, ...values }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
    localStorage.setItem(IDENTITY_KEY, JSON.stringify({ name: next.assistantName || 'present', cli: toCliAlias(next.assistantName || 'present') }))
  }

  function move(next: number) { persist({ step: next }); setStep(next); setNotice(''); setError('') }

  async function saveIdentityAndAdvance() {
    const trimmed = assistantName.trim() || 'present'
    const alias = toCliAlias(trimmed)
    const isCustom = trimmed.toLowerCase() !== (BRAND.wordmark || 'present').toLowerCase()
    if (isCustom && !identitySaved) {
      setBusy('identity'); setError(''); setNotice('')
      try {
        await createMemory({
          slug: 'assistant-identity',
          category: 'preferences',
          title: 'Assistant and CLI identity',
          content: `Call my assistant "${trimmed}" and use "${alias}" as my preferred CLI command alias (alongside total-recall).`,
          tags: ['onboarding', 'identity'],
          importance: 4,
        }, brain)
        setIdentitySaved(true)
        persist({ step: 1, assistantName: trimmed, identitySaved: true })
        setStep(1)
        return
      } catch {
        // Keep local preference and advance even if unauthenticated during initial preview
      } finally {
        setBusy(null)
      }
    }
    move(1)
  }

  function finish() {
    persist({ step: 3 }); localStorage.setItem('tr-onboarding-complete', '1')
    const selection = new URLSearchParams()
    if (requested.get('plugin')) {
      selection.set('plugin', requested.get('plugin')!)
      if (requested.get('brain')) selection.set('brain', requested.get('brain')!)
    }
    navigate({ pathname: '/memory', search: selection.toString() ? '?' + selection.toString() : '' }, { replace: true })
  }

  async function save() {
    if (!fact.trim()) { setError('Write a fact or preference first.'); return }
    const slug = memorySlug || `onboarding-${crypto.randomUUID()}`
    setMemorySlug(slug); persist({ memorySlug: slug })
    setBusy('memory'); setError(''); setNotice('')
    let writeError: unknown
    try {
      let node = memorySlug ? await readMemory(slug, brain) : null
      if (!node) {
        try {
          await createMemory({ slug, category: 'preferences', title: 'My preference',
            content: fact.trim(), tags: ['onboarding'], importance: 4 }, brain)
        } catch (e) { writeError = e }
        node = await readMemory(slug, brain)
      }
      if (!node || node.content?.trim() !== fact.trim()) {
        throw writeError || new Error('The memory could not be confirmed. Your draft is still here; please retry.')
      }
      setSaved(true); persist({ memorySlug: slug, saved: true })
      setNotice(writeError ? 'Your memory is saved and verified. Updating tool instructions needs another attempt.' : 'Saved and verified. Your memory is ready.')
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not save your memory. Please retry.') }
    finally { setBusy(null) }
  }

  async function connect(client: string, name: string) {
    setBusy(client); setNotice(''); setError('')
    try {
      const result = await connectClient(client, window.location.origin)
      if (!result.success) throw new Error(result.message || `Could not connect ${name}.`)
      const next = [...new Set([...connected, client])]
      setConnected(next); persist({ connected: next }); setNotice(result.message || `${name} connected.`)
    } catch (e) { setError(e instanceof Error ? e.message : `Could not connect ${name}. Please retry.`) }
    finally { setBusy(null) }
  }

  return <section className="onboarding-shell quickstart" aria-label={`Set up ${displayAssistant}`}>
    <div className="quickstart-brand"><BrandMark variant="lockup" height={48} alt={displayAssistant} />
      <button className="btn btn-ghost" type="button" onClick={finish}>Set up later</button></div>
    <nav className="quickstart-steps" aria-label="Setup progress">{STEPS.map((name, i) =>
      <span key={name} aria-current={i === step ? 'step' : undefined}><b>{i + 1}</b>{name}</span>)}</nav>
    {step === 0 && <>
      <p className="quickstart-eyebrow">Your context, wherever you work</p><h1>Tell your tools once.</h1>
      <p className="quickstart-intro">Save the preferences and project knowledge you want your tools to remember. Name your own assistant and CLI command, connect an editor or coding harness, and keep the same context across sessions.</p>
      <div className="quickstart-identity">
        <label className="quickstart-label" htmlFor="assistant-name">Name your assistant &amp; CLI command</label>
        <input
          id="assistant-name"
          className="quickstart-input"
          type="text"
          value={assistantName}
          disabled={!!busy}
          placeholder="present"
          onChange={e => { setAssistantName(e.target.value); setIdentitySaved(false); persist({ assistantName: e.target.value, identitySaved: false }) }}
        />
        <small className="quickstart-cli-hint">
          Terminal command: <code>{cliAlias}</code> (for example <code>{cliAlias} present</code> or <code>{cliAlias} recall</code>; <code>total-recall</code> remains active for existing scripts).
        </small>
      </div>
      <div className="quickstart-preview"><span>Start with something useful</span><p>“Explain the tradeoffs before changing an API.”</p><p>“Use the existing project conventions.”</p></div>
      <p className="quickstart-note">Your memory stays in your own workspace. You can review and edit it anytime, or rename later with <code>{cliAlias} brand-sync set --name &lt;name&gt; --cli &lt;cmd&gt;</code>.</p>
    </>}
    {step === 1 && <>
      <p className="quickstart-eyebrow">A small first step</p><h1>What should {displayAssistant} remember?</h1>
      <p className="quickstart-intro">Write one preference, project fact, or working convention in your own words.</p>
      <label className="quickstart-label" htmlFor="first-memory">Your first memory</label>
      <textarea id="first-memory" value={fact} disabled={!!busy || saved} rows={5}
        placeholder="For example: Explain the tradeoffs before changing an API."
        onChange={e => { setFact(e.target.value); persist({ fact: e.target.value }) }} />
      <label className="quickstart-target">Save in <select aria-label="Memory workspace" value={brain} disabled={!!busy || saved} onChange={e => { setBrain(e.target.value); setMemorySlug('') }}>{brainChoices.map(id => <option key={id} value={id}>{id === 'global' ? 'Shared memory' : id.replace(/^project:/, '')}</option>)}</select></label>
      <button className="btn btn-primary" type="button" disabled={!!busy || saved} onClick={save}>{busy === 'memory' ? 'Saving and checking…' : saved ? 'Memory saved' : 'Save memory'}</button>
    </>}
    {step === 2 && <>
      <p className="quickstart-eyebrow">Bring your context along</p><h1>Connect your tools.</h1>
      <p className="quickstart-intro">Choose a tool on this machine. {displayAssistant} will configure its supported memory connection and report the result.</p>
      <div className="quickstart-clients">{CLIENTS.map(client => <button type="button" key={client.id} disabled={!!busy || connected.includes(client.id)}
        onClick={() => connect(client.id, client.name)} className="quickstart-client">
        <img src={`/brand/clients/${client.logo}.svg`} width="34" height="34" alt={`${client.name} logo`} />
        <span><strong>{client.name}</strong><small>{client.detail}</small></span>
        <em>{busy === client.id ? 'Connecting…' : connected.includes(client.id) ? 'Connected' : 'Connect'}</em>
      </button>)}</div>
      <p className="quickstart-note">Connect more tools later from <Link to="/integrations">Integrations</Link>. Manage provider accounts and keys in <Link to="/secrets">Auth</Link>.</p>
    </>}
    {step === 3 && <>
      <p className="quickstart-eyebrow">Keep building</p><h1>{displayAssistant} is ready.</h1>
      <div className="quickstart-summary">
        <p>Assistant &amp; CLI command: <strong>{displayAssistant}</strong> (<code>{cliAlias}</code>)</p>
        <p>{saved ? 'Your first memory was saved and verified.' : 'You can add a memory whenever you need one.'}</p>
        <p>{connected.length ? `${connected.length} tool connection${connected.length === 1 ? '' : 's'} completed in this setup.` : 'You can connect a tool later.'}</p>
      </div>
      <p className="quickstart-intro">Review your memory, open a plugin, or return to your projects. Setup stays available from Settings.</p>
    </>}
    {notice && <p role="status" className="quickstart-success">{notice}</p>}
    {error && <p role="alert" className="quickstart-error">{error}</p>}
    <footer className="quickstart-footer">
      <button className="btn btn-ghost" type="button" disabled={step === 0 || !!busy} onClick={() => move(step - 1)}>Back</button>
      {step === 3 ? <button className="btn btn-primary" type="button" onClick={finish}>Open my workspace</button> : <div>
        {step === 1 && !saved && <button className="btn btn-ghost" type="button" disabled={!!busy} onClick={() => move(2)}>Skip for now</button>}
        {step === 0 && <button className="btn btn-primary" type="button" disabled={!!busy} onClick={saveIdentityAndAdvance}>{busy === 'identity' ? 'Saving…' : 'Get started'}</button>}
        {step > 0 && (step !== 1 || saved) && <button className="btn btn-primary" type="button" disabled={!!busy} onClick={() => move(step + 1)}>Continue</button>}
      </div>}
    </footer>
  </section>
}
